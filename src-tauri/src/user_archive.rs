//! Password-protected user archive (`.quser`) for machine migration.
//!
//! A backup carries data; this container also carries the identity private key, so
//! contacts and groups keep recognising the same fingerprint on a new machine.
//! Format: magic | version | PBKDF2 iterations | salt | nonce | AES-256-GCM(json).
//! The magic is distinct from the backup magics, so neither file can ever be
//! mistaken for the other: the AAD binds it, and the header is checked first.
//!
//! The plaintext is a JSON envelope with the manifest, the verified v1 backup
//! payload (which is where the snapshot checksum lives), the private key DER, the
//! attachments and the personalization files.
use std::{fs, io::Write, path::Path, time::{SystemTime, UNIX_EPOCH}};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::backup::{self, AttachEntry};
use crate::identity::Identity;
use crate::storage::Store;

/// `QBIRD-USERARCH-1`, sixteen bytes, deliberately unlike `QBIRD-BACKUP-*`.
const MAGIC: &[u8; 16] = b"QBIRD-USERARCH-1";
const FORMAT_VERSION: u8 = 1;
/// Personalization files are small; the cap only exists so a crafted archive cannot
/// make the app allocate without bound.
const MAX_EXTRAS_TOTAL: u64 = 64 * 1024 * 1024;
/// Base64 inflates by a third and the JSON envelope adds another pass of it.
const MAX_ARCHIVE: u64 = (backup::MAX_BACKUP + backup::MAX_ATTACH_TOTAL + MAX_EXTRAS_TOTAL) * 2 + 16 * 1024 * 1024;
const WORKSPACE_FILE: &str = "workspace.json";

fn invalid(message: &str) -> String { message.to_owned() }

fn unix_now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_secs() as i64).unwrap_or(0)
}

fn validate_path(path: &Path) -> Result<(), String> {
    let text = path.to_string_lossy();
    if text.is_empty() || text.len() > 4096 || text.contains('\0') { return Err("用户归档路径无效".into()); }
    Ok(())
}

/// What the user sees before confirming an import: enough to tell two archives
/// apart without revealing the key.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserArchiveManifest {
    pub format: u8,
    pub exported_at: i64,
    pub fingerprint: String,
    pub qbird_id: String,
    pub nickname: String,
    pub username: String,
    #[serde(default)]
    pub message_count: u64,
    #[serde(default)]
    pub conversation_count: u64,
    #[serde(default)]
    pub contact_count: u64,
    #[serde(default)]
    pub group_count: u64,
    #[serde(default)]
    pub attachment_count: u64,
    #[serde(default)]
    pub sticker_count: u64,
    pub include_chat: bool,
}

#[derive(Serialize, Deserialize)]
struct UserArchiveBundle {
    manifest: UserArchiveManifest,
    /// The verified v1 backup payload, so both containers share one integrity check.
    snapshot_b64: String,
    /// PKCS#8 DER of the identity key. It only ever exists inside this container.
    identity_der_b64: String,
    #[serde(default)]
    files: Vec<AttachEntry>,
    #[serde(default)]
    extras: Vec<AttachEntry>,
}

/// A fully validated archive, still entirely in memory.
struct ParsedArchive {
    manifest: UserArchiveManifest,
    snapshot: Vec<u8>,
    identity_der: Zeroizing<Vec<u8>>,
    files: Vec<AttachEntry>,
    extras: Vec<AttachEntry>,
}

#[derive(Debug, Serialize)]
pub struct ImportReport {
    pub manifest: UserArchiveManifest,
    /// Snapshot of the replaced database; `None` when it held no user data.
    pub snapshot_path: Option<String>,
    pub restored_files: u64,
    pub restored_extras: u64,
}

/// Writes a `.quser` file. Refuses to overwrite an existing file, matching the
/// backup export so a mis-click never destroys an earlier archive.
pub fn export(
    password: &str, store: &Store, identity: &Identity, destination: &Path, include_chat: bool,
) -> Result<UserArchiveManifest, String> {
    backup::validate_password(password)?;
    validate_path(destination)?;
    if destination.exists() { return Err("目标文件已存在，请换一个文件名".into()); }
    let temp = temp_path(store, "user-archive-src");
    let result = (|| -> Result<UserArchiveManifest, String> {
        store.snapshot_to(&temp, include_chat).map_err(|_| invalid("无法生成数据库快照"))?;
        let snapshot = fs::read(&temp).map_err(|_| invalid("无法读取数据库快照"))?;
        if snapshot.is_empty() || snapshot.len() as u64 > backup::MAX_BACKUP {
            return Err("数据库超过用户归档大小限制".into());
        }
        let message_count = if include_chat { backup::count_messages(&temp)? } else { 0 };
        let exported_at = unix_now();
        let (_, payload) = backup::build_payload(&snapshot, include_chat, message_count, exported_at);
        let fingerprint = identity.fingerprint();
        let (_, conversation_count) = store.archive_counts(&fingerprint).map_err(|_| invalid("无法统计数据量"))?;
        let contact_count = store.list_contacts().map_err(|_| invalid("无法统计好友"))?.len() as u64;
        let group_count = store.list_groups(&fingerprint).map_err(|_| invalid("无法统计群组"))?.len() as u64;
        let profile = store.get_profile().map_err(|_| invalid("无法读取个人资料"))?;
        let files = if include_chat { backup::collect_attachments(store)? } else { Vec::new() };
        let extras = collect_extras(store.data_dir())?;
        let sticker_count = extras.iter().filter(|entry| entry.path.starts_with("stickers/")).count() as u64;
        let manifest = UserArchiveManifest {
            format: FORMAT_VERSION,
            exported_at,
            qbird_id: crate::app_state::qbird_id(&fingerprint),
            fingerprint: fingerprint.clone(),
            nickname: profile.nickname,
            username: profile.username,
            message_count,
            conversation_count,
            contact_count,
            group_count,
            attachment_count: files.len() as u64,
            sticker_count,
            include_chat,
        };
        let bundle = UserArchiveBundle {
            manifest: manifest.clone(),
            snapshot_b64: crate::base64::encode(&payload),
            identity_der_b64: crate::base64::encode(&identity.private_key_der()),
            files,
            extras,
        };
        let json = serde_json::to_vec(&bundle).map_err(|_| invalid("无法生成用户归档内容"))?;
        let encrypted = backup::encrypt_with(MAGIC, password, &json)?;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(destination)
            .map_err(|_| invalid("无法创建用户归档文件"))?;
        file.write_all(&encrypted).and_then(|_| file.sync_all()).map_err(|_| invalid("写入用户归档文件失败"))?;
        Ok(manifest)
    })();
    let _ = fs::remove_file(&temp);
    result
}

/// Decrypts and validates an archive without writing anything. Used both for the
/// onboarding preview and as the first step of an import.
pub fn inspect(password: &str, path: &Path) -> Result<UserArchiveManifest, String> {
    parse(password, path).map(|parsed| parsed.manifest)
}

/// Replaces the identity and the whole database with the archive's. Every check
/// runs before the first write, so a wrong password, a tampered file or a
/// fingerprint mismatch leaves the installation untouched.
pub fn import(
    password: &str, path: &Path, store: &mut Store, now: i64,
) -> Result<ImportReport, String> {
    let parsed = parse(password, path)?;
    // The identity cross-check needs a readable SQLite file, so the snapshot goes to
    // the temp dir first and is removed again below. Nothing in the data directory
    // changes until that check has passed.
    let temp = std::env::temp_dir().join(format!(
        "qbird-user-archive-{}-{}.db", std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0),
    ));
    fs::write(&temp, &parsed.snapshot).map_err(|_| invalid("无法写入临时导入文件"))?;
    let check = check_archive_identity(&temp, &parsed.manifest.fingerprint);
    if let Err(error) = check {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    let result = (|| -> Result<ImportReport, String> {
        let report = store.replace_all_from(&temp, now).map_err(|error| format!("导入用户数据失败：{error}"))?;
        // The identity is swapped last: a failed database replace must not leave a new
        // key in front of the old data.
        crate::identity::replace_from_der(&store.data_dir().join("identity.bin"), &parsed.identity_der)
            .map_err(|error| format!("写入身份失败：{error}"))?;
        let restored_files = backup::write_files(&store.attachments_dir(), &parsed.files)?;
        let restored_extras = backup::write_files_overwriting(store.data_dir(), &parsed.extras)?;
        // The archive is untrusted input: pending sends must not stream local
        // files the container did not carry (see backup::neutralize_external_sources).
        let detached = backup::neutralize_external_sources(store, &temp)?;
        if detached > 0 { crate::log_info!("用户归档导入分离外部发送源 {detached} 条"); }
        Ok(ImportReport { manifest: parsed.manifest, snapshot_path: report.snapshot_path, restored_files, restored_extras })
    })();
    let _ = fs::remove_file(&temp);
    result
}

fn parse(password: &str, path: &Path) -> Result<ParsedArchive, String> {
    backup::validate_password(password)?;
    validate_path(path)?;
    let metadata = fs::metadata(path).map_err(|_| invalid("无法读取用户归档文件"))?;
    if metadata.len() > MAX_ARCHIVE { return Err("用户归档文件超出大小限制".into()); }
    let data = fs::read(path).map_err(|_| invalid("无法读取用户归档文件"))?;
    // The plaintext holds the private key, so it is wiped as soon as it is parsed.
    let plaintext = Zeroizing::new(backup::decrypt_with(MAGIC, password, &data, MAX_ARCHIVE)?);
    let bundle: UserArchiveBundle = serde_json::from_slice(&plaintext).map_err(|_| invalid("用户归档内容损坏"))?;
    if bundle.manifest.format != FORMAT_VERSION { return Err("不支持的用户归档格式版本".into()); }
    let payload = crate::base64::decode(&bundle.snapshot_b64).ok_or_else(|| invalid("用户归档内容损坏"))?;
    let (_, snapshot) = backup::parse_plaintext_payload(&payload)?;
    let identity_der = Zeroizing::new(crate::base64::decode(&bundle.identity_der_b64)
        .ok_or_else(|| invalid("用户归档内容损坏"))?);
    let fingerprint = crate::identity::fingerprint_of_der(&identity_der)
        .map_err(|_| invalid("用户归档中的身份私钥无效"))?;
    if fingerprint != bundle.manifest.fingerprint {
        return Err("用户归档的身份指纹与清单不一致，文件可能已被篡改".into());
    }
    let files = bundle.files;
    let extras = bundle.extras;
    if files.len() as u64 > 100_000 || extras.len() as u64 > 10_000 {
        return Err("用户归档文件数量异常".into());
    }
    Ok(ParsedArchive { manifest: bundle.manifest, snapshot, identity_der, files, extras })
}

/// Compares the archive identity with the one its database already knows. A
/// database opened by this version records the fingerprint in `settings`; older
/// ones fall back to group membership, which is exactly what a mismatch destroys.
fn check_archive_identity(snapshot: &Path, fingerprint: &str) -> Result<(), String> {
    let connection = rusqlite::Connection::open_with_flags(
        snapshot, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    ).map_err(|_| invalid("用户归档中的数据库无法读取"))?;
    let recorded: Option<String> = connection
        .query_row("SELECT value FROM settings WHERE key = 'self_fingerprint'", [], |row| row.get(0))
        .optional().map_err(|_| invalid("用户归档中的数据库结构无效"))?;
    if let Some(recorded) = recorded {
        if recorded != fingerprint {
            return Err("该归档属于另一个身份（指纹不匹配），已拒绝导入".into());
        }
        return Ok(());
    }
    let groups: i64 = connection.query_row("SELECT count(*) FROM groups", [], |row| row.get(0))
        .map_err(|_| invalid("用户归档中的数据库结构无效"))?;
    if groups == 0 { return Ok(()); }
    let known: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM group_members WHERE member = ?1) OR EXISTS(SELECT 1 FROM groups WHERE owner = ?1)",
        [fingerprint], |row| row.get(0),
    ).map_err(|_| invalid("用户归档中的数据库结构无效"))?;
    if !known { return Err("该归档的群组不属于这个身份，已拒绝导入".into()); }
    Ok(())
}

fn temp_path(store: &Store, prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0);
    store.data_dir().join(format!("{prefix}-{nanos}.db"))
}

/// Avatar, team logo, sticker set and tab layout: the parts of "my Qbird" that a
/// backup never carried and that a fresh install would otherwise lose.
fn collect_extras(data_dir: &Path) -> Result<Vec<AttachEntry>, String> {
    let mut extras = Vec::new();
    let mut total = 0u64;
    let mut push = |rel: String, path: &Path| -> Result<(), String> {
        let data = fs::read(path).map_err(|_| invalid("无法读取个性化文件"))?;
        total += data.len() as u64;
        if total > MAX_EXTRAS_TOTAL { return Err("个性化文件超过用户归档大小限制（64 MB）".into()); }
        extras.push(AttachEntry { path: rel, data_b64: crate::base64::encode(&data) });
        Ok(())
    };
    for name in [crate::avatar::FILE_NAME, crate::app_state::TEAM_LOGO_FILE, WORKSPACE_FILE] {
        let path = data_dir.join(name);
        if path.is_file() { push(name.to_owned(), &path)?; }
    }
    let stickers = crate::stickers::stickers_dir(data_dir);
    if stickers.is_dir() {
        let mut names: Vec<String> = fs::read_dir(&stickers)
            .map_err(|_| invalid("无法读取表情目录"))?
            .flatten()
            .filter(|entry| entry.path().is_file())
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        names.sort();
        for name in names {
            let path = stickers.join(&name);
            push(format!("stickers/{name}"), &path)?;
        }
    }
    Ok(extras)
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn scratch_dir(label: &str) -> std::path::PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "qbird-user-archive-{label}-{}-{}-{}", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
            SEQ.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn scratch_file(label: &str, extension: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "qbird-user-archive-{label}-{}-{}.{extension}", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
        ))
    }

    /// A 64x64 PNG header is enough: the archive copies bytes and never decodes them.
    fn png_bytes(edge: u32) -> Vec<u8> {
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        bytes.extend_from_slice(&13u32.to_be_bytes());
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&edge.to_be_bytes());
        bytes.extend_from_slice(&edge.to_be_bytes());
        bytes.extend_from_slice(&[8, 6, 0, 0, 0]);
        bytes.extend_from_slice(&[0; 16]);
        bytes
    }

    /// Seals an archive by hand so the container format can be exercised on every
    /// platform: only the DPAPI re-protection of `import` is Windows-specific.
    fn sealed_archive(store: &Store, password: &str, path: &Path, extras: Vec<AttachEntry>) -> UserArchiveManifest {
        let snapshot_path = scratch_file("seal-src", "db");
        store.snapshot_to(&snapshot_path, true).unwrap();
        let snapshot = fs::read(&snapshot_path).unwrap();
        let _ = fs::remove_file(&snapshot_path);
        let (_, payload) = backup::build_payload(&snapshot, true, 0, 1);
        let key = rcgen::KeyPair::generate().unwrap();
        let der = key.serialize_der();
        let fingerprint = crate::identity::fingerprint_of_der(&der).unwrap();
        let (messages, conversations) = store.archive_counts(&fingerprint).unwrap();
        let manifest = UserArchiveManifest {
            format: FORMAT_VERSION, exported_at: 1, fingerprint: fingerprint.clone(),
            qbird_id: crate::app_state::qbird_id(&fingerprint), nickname: "Alex".into(), username: "alex_demo".into(),
            message_count: messages, conversation_count: conversations,
            contact_count: store.list_contacts().unwrap().len() as u64,
            group_count: store.list_groups(&fingerprint).unwrap().len() as u64,
            attachment_count: 0, sticker_count: 0, include_chat: true,
        };
        let bundle = UserArchiveBundle {
            manifest: manifest.clone(), snapshot_b64: crate::base64::encode(&payload),
            identity_der_b64: crate::base64::encode(&der), files: Vec::new(), extras,
        };
        let json = serde_json::to_vec(&bundle).unwrap();
        fs::write(path, backup::encrypt_with(MAGIC, password, &json).unwrap()).unwrap();
        manifest
    }

    #[test]
    fn container_rejects_wrong_password_tampering_and_backups() {
        let dir = scratch_dir("container");
        let store = Store::open(&dir.join("qbird.sqlite3")).unwrap();
        let path = scratch_file("container", "quser");
        let manifest = sealed_archive(&store, "correct horse", &path, Vec::new());
        assert_eq!(inspect("correct horse", &path).unwrap(), manifest);
        assert!(inspect("wrong password", &path).is_err());

        let mut tampered = fs::read(&path).unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        let tampered_path = scratch_file("tampered", "quser");
        fs::write(&tampered_path, &tampered).unwrap();
        assert!(inspect("correct horse", &tampered_path).is_err());

        // A backup and an archive never share a magic, in either direction.
        let backup_path = scratch_file("legacy", "qbird");
        backup::create("correct horse", &manifest.fingerprint, &store, &backup_path, true).unwrap();
        assert!(inspect("correct horse", &backup_path).is_err());
        assert!(backup::inspect("correct horse", &manifest.fingerprint, &path).is_err());

        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&tampered_path);
        let _ = fs::remove_file(&backup_path);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn identity_check_rejects_a_database_of_another_user() {
        let dir = scratch_dir("recorded");
        let store = Store::open(&dir.join("qbird.sqlite3")).unwrap();
        let me = "a".repeat(64);
        store.record_self_fingerprint_once(&me).unwrap();
        let snapshot = scratch_file("recorded", "db");
        store.snapshot_to(&snapshot, true).unwrap();
        assert!(check_archive_identity(&snapshot, &me).is_ok());
        assert!(check_archive_identity(&snapshot, &"d".repeat(64)).is_err());
        let _ = fs::remove_file(&snapshot);

        // Pre-feature databases carry no record; group membership is the fallback.
        let legacy_dir = scratch_dir("legacy");
        let legacy = Store::open(&legacy_dir.join("qbird.sqlite3")).unwrap();
        let peer = "b".repeat(64);
        legacy.add_candidate(&peer, "Bob").unwrap();
        legacy.confirm_candidate(&peer).unwrap();
        legacy.create_group(&me, "Team", &[peer], 12).unwrap();
        let snapshot = scratch_file("legacy", "db");
        legacy.snapshot_to(&snapshot, true).unwrap();
        let connection = rusqlite::Connection::open(&snapshot).unwrap();
        connection.execute("DELETE FROM settings WHERE key = 'self_fingerprint'", []).unwrap();
        drop(connection);
        assert!(check_archive_identity(&snapshot, &me).is_ok());
        assert!(check_archive_identity(&snapshot, &"e".repeat(64)).is_err());
        let _ = fs::remove_file(&snapshot);

        // An archive with nothing to bind accepts any identity.
        let empty_dir = scratch_dir("empty");
        let empty = Store::open(&empty_dir.join("qbird.sqlite3")).unwrap();
        let snapshot = scratch_file("empty", "db");
        empty.snapshot_to(&snapshot, true).unwrap();
        assert!(check_archive_identity(&snapshot, &"e".repeat(64)).is_ok());

        let _ = fs::remove_file(&snapshot);
        for dir in [dir, legacy_dir, empty_dir] { let _ = fs::remove_dir_all(dir); }
    }

    #[test]
    fn extras_are_written_back_and_paths_cannot_escape_the_data_dir() {
        let dir = scratch_dir("extras");
        let avatar = AttachEntry { path: "avatar.png".into(), data_b64: crate::base64::encode(&png_bytes(64)) };
        let sticker = AttachEntry { path: "stickers/a.png".into(), data_b64: crate::base64::encode(&png_bytes(80)) };
        assert_eq!(backup::write_files_overwriting(&dir, &[avatar, sticker]).unwrap(), 2);
        assert_eq!(fs::read(dir.join("avatar.png")).unwrap(), png_bytes(64));
        assert_eq!(fs::read(dir.join("stickers").join("a.png")).unwrap(), png_bytes(80));

        let escape = AttachEntry { path: "../escape.png".into(), data_b64: crate::base64::encode(b"nope") };
        assert!(backup::write_files_overwriting(&dir, &[escape]).is_err());
        assert!(!dir.parent().unwrap().join("escape.png").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn manifest_that_does_not_match_the_key_is_rejected() {
        let dir = scratch_dir("forged");
        let store = Store::open(&dir.join("qbird.sqlite3")).unwrap();
        let path = scratch_file("forged", "quser");
        sealed_archive(&store, "correct horse", &path, Vec::new());
        let data = fs::read(&path).unwrap();
        let plaintext = backup::decrypt_with(MAGIC, "correct horse", &data, MAX_ARCHIVE).unwrap();
        let mut bundle: UserArchiveBundle = serde_json::from_slice(&plaintext).unwrap();
        bundle.manifest.fingerprint = "c".repeat(64);
        let forged_path = scratch_file("forged-swapped", "quser");
        let json = serde_json::to_vec(&bundle).unwrap();
        fs::write(&forged_path, backup::encrypt_with(MAGIC, "correct horse", &json).unwrap()).unwrap();
        assert!(inspect("correct horse", &forged_path).is_err());

        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&forged_path);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Export and import rewrite `identity.bin` through DPAPI, so the end-to-end
    /// migration path is Windows-only — the same reason `identity.rs` gates its
    /// own tests.
    #[cfg(windows)]
    mod migration {
        use super::*;
        use crate::identity::Identity;

        struct Fixture { dir: std::path::PathBuf, store: Store, identity: Identity }

        fn fixture(label: &str) -> Fixture {
            let dir = scratch_dir(label);
            let store = Store::open(&dir.join("qbird.sqlite3")).unwrap();
            let identity = Identity::load_or_create(&dir.join("identity.bin")).unwrap();
            Fixture { dir, store, identity }
        }

        /// A populated source installation: history, a group, an attachment, an
        /// avatar, a team logo, a sticker set and a saved tab layout.
        fn populated(label: &str) -> Fixture {
            let fx = fixture(label);
            fx.store.set_profile("Alex", "alex@example.com").unwrap();
            fx.store.set_username("alex_demo").unwrap();
            fx.store.set_onboarding_done().unwrap();
            let me = fx.identity.fingerprint();
            let peer = "b".repeat(64);
            fx.store.add_candidate(&peer, "Bob").unwrap();
            fx.store.confirm_candidate(&peer).unwrap();
            fx.store.queue_direct(&me, &peer, "hello archive", 10).unwrap();
            fx.store.send_self(&me, "self note", 11).unwrap();
            fx.store.create_group(&me, "Team", &[peer], 12).unwrap();
            fx.store.set_setting("ui_language", Some("en")).unwrap();
            fx.store.record_self_fingerprint_once(&me).unwrap();
            let attachments = fx.store.attachments_dir().join("in").join("direct");
            fs::create_dir_all(&attachments).unwrap();
            fs::write(attachments.join("note.txt"), b"attachment body").unwrap();
            fs::write(fx.dir.join("avatar.png"), png_bytes(64)).unwrap();
            fs::write(fx.dir.join("team-logo.png"), png_bytes(64)).unwrap();
            fs::write(fx.dir.join("workspace.json"), br#"{"tabs":[]}"#).unwrap();
            let stickers = fx.dir.join("stickers");
            fs::create_dir_all(&stickers).unwrap();
            fs::write(stickers.join("a.png"), png_bytes(80)).unwrap();
            fx
        }

        fn cleanup(fixtures: &[&Fixture], paths: &[&std::path::PathBuf]) {
            for path in paths { let _ = fs::remove_file(path); }
            for fx in fixtures { let _ = fs::remove_dir_all(&fx.dir); }
        }

        #[test]
        fn archive_roundtrip_carries_identity_data_and_personalization() {
            let source = populated("roundtrip");
            let path = scratch_file("roundtrip", "quser");
            let manifest = export("correct horse", &source.store, &source.identity, &path, true).unwrap();
            assert_eq!(manifest.fingerprint, source.identity.fingerprint());
            assert_eq!(manifest.nickname, "Alex");
            assert_eq!(manifest.username, "alex_demo");
            assert_eq!(manifest.message_count, 2);
            assert_eq!(manifest.conversation_count, 3);
            assert!(manifest.include_chat);
            assert_eq!(manifest.sticker_count, 1);
            assert_eq!(manifest.attachment_count, 1);
            assert_eq!(manifest.qbird_id, crate::app_state::qbird_id(&manifest.fingerprint));
            assert_eq!(inspect("correct horse", &path).unwrap(), manifest);
            assert!(export("correct horse", &source.store, &source.identity, &path, true).is_err(),
                "an existing archive must never be overwritten");

            // A fresh install that already created a throwaway identity, as on a new machine.
            let mut target = fixture("roundtrip-target");
            assert_ne!(target.identity.fingerprint(), manifest.fingerprint);
            let report = import("correct horse", &path, &mut target.store, 100).unwrap();
            assert_eq!(report.manifest, manifest);
            assert_eq!(report.restored_files, 1);
            assert!(report.restored_extras >= 4, "avatar, logo, layout and sticker are written back");
            assert!(report.snapshot_path.is_none(), "an empty database needs no pre-import snapshot");

            let restored = Identity::load_or_create(&target.dir.join("identity.bin")).unwrap();
            assert_eq!(restored.fingerprint(), source.identity.fingerprint());
            assert_eq!(restored.private_key_der().as_slice(), source.identity.private_key_der().as_slice());
            assert_eq!(target.store.get_profile().unwrap().nickname, "Alex");
            assert_eq!(target.store.recorded_self_fingerprint().unwrap(), Some(manifest.fingerprint.clone()));
            assert_eq!(target.store.list_contacts().unwrap().len(), 1);
            assert_eq!(target.store.list_direct(&"b".repeat(64), 10, None).unwrap().len(), 1);
            assert_eq!(target.store.list_groups(&manifest.fingerprint).unwrap().len(), 1);
            assert_eq!(target.store.get_setting("ui_language").unwrap().as_deref(), Some("en"));
            assert!(target.store.onboarding_done().unwrap());
            assert_eq!(fs::read(target.dir.join("avatar.png")).unwrap(), png_bytes(64));
            assert_eq!(fs::read(target.dir.join("stickers").join("a.png")).unwrap(), png_bytes(80));
            assert_eq!(fs::read(target.dir.join("workspace.json")).unwrap(), br#"{"tabs":[]}"#);
            assert_eq!(fs::read(target.store.attachments_dir().join("in/direct/note.txt")).unwrap(), b"attachment body");

            cleanup(&[&source, &target], &[&path]);
        }

        #[test]
        fn wrong_password_and_identity_mismatch_never_touch_the_disk() {
            let source = populated("reject");
            let path = scratch_file("reject", "quser");
            export("correct horse", &source.store, &source.identity, &path, true).unwrap();
            let mut target = populated("reject-target");
            let database = fs::read(target.dir.join("qbird.sqlite3")).unwrap();
            let identity = fs::read(target.dir.join("identity.bin")).unwrap();

            assert!(import("wrong password", &path, &mut target.store, 100).is_err());
            assert_eq!(fs::read(target.dir.join("qbird.sqlite3")).unwrap(), database);
            assert_eq!(fs::read(target.dir.join("identity.bin")).unwrap(), identity);

            // A database that records another identity is refused before any write.
            let foreign = populated("reject-foreign");
            foreign.store.set_setting("self_fingerprint", Some(&"d".repeat(64))).unwrap();
            let foreign_path = scratch_file("reject-foreign", "quser");
            export("correct horse", &foreign.store, &foreign.identity, &foreign_path, true).unwrap();
            assert!(import("correct horse", &foreign_path, &mut target.store, 100).is_err());
            assert_eq!(fs::read(target.dir.join("qbird.sqlite3")).unwrap(), database);
            assert_eq!(fs::read(target.dir.join("identity.bin")).unwrap(), identity);

            cleanup(&[&source, &target, &foreign], &[&path, &foreign_path]);
        }

        #[test]
        fn importing_into_an_initialized_install_keeps_a_pre_import_snapshot() {
            let source = populated("snapshot");
            let path = scratch_file("snapshot", "quser");
            let manifest = export("correct horse", &source.store, &source.identity, &path, true).unwrap();

            let mut target = populated("snapshot-target");
            target.store.set_setting("ui_language", Some("zh-CN")).unwrap();
            let report = import("correct horse", &path, &mut target.store, 200).unwrap();
            let snapshot = report.snapshot_path.expect("a populated install keeps a pre-import snapshot");
            assert!(std::path::Path::new(&snapshot).is_file());
            assert!(!fs::read(&snapshot).unwrap().is_empty());
            assert_eq!(target.store.get_setting("ui_language").unwrap().as_deref(), Some("en"));
            assert_eq!(target.store.recorded_self_fingerprint().unwrap(), Some(manifest.fingerprint));

            cleanup(&[&source, &target], &[&path, &std::path::PathBuf::from(snapshot)]);
        }
    }
}
