//! Password-protected SQLite snapshots.
//!
//! Format: magic | version | PBKDF2 iterations | salt | nonce | AES-256-GCM(snap)
//! The plaintext starts with its own magic, creation time, flags, message count and
//! the SHA-256 of the snapshot, so a wrong password and silent corruption are told apart.
use std::{fs, io::Write, num::NonZeroU32, path::Path, time::{SystemTime, UNIX_EPOCH}};

use ring::{aead, pbkdf2, rand::{SecureRandom, SystemRandom}};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::storage::{RestoreReport, Store};

const MAGIC: &[u8; 14] = b"QBIRD-BACKUP-1";
/// Format 2 wraps the v1 payload plus the attachment files, so chat images and
/// files travel with the backup and are restored to the local attachments dir.
/// It carries no ownership proof and is no longer accepted on restore.
const MAGIC2: &[u8; 14] = b"QBIRD-BACKUP-2";
/// Format 3 binds the whole-library backup to the exporting identity fingerprint.
/// Restore refuses a file that belongs to a different identity, or one produced
/// by an older unbound format, before touching the local database.
const MAGIC3: &[u8; 14] = b"QBIRD-BACKUP-3";
pub(crate) const MAX_ATTACH_TOTAL: u64 = 512 * 1024 * 1024;
const SNAP_MAGIC: &[u8; 10] = b"QBIRDSNAP1";
const FORMAT_VERSION: u8 = 1;
const ITERATIONS: u32 = 200_000;
const SALT_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;
const MIN_PASSWORD: usize = 8;
const MAX_PASSWORD: usize = 256;
const MAX_SNAPSHOT: u64 = 256 * 1024 * 1024;
pub(crate) const MAX_BACKUP: u64 = MAX_SNAPSHOT + 4096;
const CHECKSUM_HEX: usize = 64;

#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct BackupInfo {
    pub created_at: i64,
    pub include_chat: bool,
    pub message_count: u64,
    pub checksum: String,
    /// Fingerprint of the identity that exported this backup. Present only on
    /// the identity-bound v3 container; older containers have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exporter: Option<String>,
}

fn invalid(message: &str) -> String { message.to_owned() }

/// Password rules are shared with the user archive so both containers accept the
/// same range and reject the same mistakes.
pub(crate) fn validate_password(password: &str) -> Result<(), String> {
    let length = password.chars().count();
    if length < MIN_PASSWORD || length > MAX_PASSWORD {
        return Err(format!("备份密码需为 {MIN_PASSWORD}–{MAX_PASSWORD} 个字符"));
    }
    Ok(())
}

fn validate_path(path: &Path) -> Result<(), String> {
    let text = path.to_string_lossy();
    if text.is_empty() || text.len() > 4096 || text.contains('\0') {
        return Err("备份路径无效".into());
    }
    Ok(())
}

fn unix_now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_secs() as i64).unwrap_or(0)
}

fn derive_key(password: &str, salt: &[u8]) -> Result<[u8; KEY_LEN], String> {
    let rounds = NonZeroU32::new(ITERATIONS).ok_or_else(|| invalid("无效的迭代次数"))?;
    let mut key = [0u8; KEY_LEN];
    pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, rounds, salt, password.as_bytes(), &mut key);
    Ok(key)
}

fn aad(magic: &[u8], iterations: u32, salt: &[u8]) -> Vec<u8> {
    let mut value = Vec::with_capacity(magic.len() + 5 + salt.len());
    value.extend_from_slice(magic);
    value.push(FORMAT_VERSION);
    value.extend_from_slice(&iterations.to_be_bytes());
    value.extend_from_slice(salt);
    value
}

pub(crate) fn encrypt_with(magic: &[u8], password: &str, payload: &[u8]) -> Result<Vec<u8>, String> {
    let rng = SystemRandom::new();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill(&mut salt).map_err(|_| invalid("随机数生成失败"))?;
    rng.fill(&mut nonce_bytes).map_err(|_| invalid("随机数生成失败"))?;
    let mut key_bytes = derive_key(password, &salt)?;
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes).map_err(|_| invalid("无法初始化加密"))?;
    key_bytes.fill(0);
    let key = aead::LessSafeKey::new(unbound);
    let mut buffer = payload.to_vec();
    let nonce = aead::Nonce::assume_unique_for_key(nonce_bytes);
    key.seal_in_place_append_tag(nonce, aead::Aad::from(aad(magic, ITERATIONS, &salt)), &mut buffer)
        .map_err(|_| invalid("加密失败"))?;
    let mut output = Vec::with_capacity(magic.len() + 1 + 4 + SALT_LEN + NONCE_LEN + buffer.len());
    output.extend_from_slice(magic);
    output.push(FORMAT_VERSION);
    output.extend_from_slice(&ITERATIONS.to_be_bytes());
    output.extend_from_slice(&salt);
    output.extend_from_slice(&nonce_bytes);
    output.extend_from_slice(&buffer);
    Ok(output)
}

pub(crate) fn decrypt_with(magic: &[u8], password: &str, data: &[u8], max: u64) -> Result<Vec<u8>, String> {
    let header = magic.len() + 1 + 4 + SALT_LEN + NONCE_LEN;
    if data.len() <= header || data.len() as u64 > max {
        return Err("文件不完整或超出大小限制".into());
    }
    if !data.starts_with(magic) {
        return Err("不是 Qbird 加密文件".into());
    }
    let version = data[magic.len()];
    if version != FORMAT_VERSION {
        return Err("不支持的备份格式版本".into());
    }
    let mut cursor = magic.len() + 1;
    let iterations = u32::from_be_bytes(data[cursor..cursor + 4].try_into().map_err(|_| invalid("备份头损坏"))?);
    cursor += 4;
    if !(10_000..=1_000_000).contains(&iterations) {
        return Err("备份头损坏".into());
    }
    let salt = &data[cursor..cursor + SALT_LEN];
    cursor += SALT_LEN;
    let nonce_bytes: [u8; NONCE_LEN] = data[cursor..cursor + NONCE_LEN].try_into().map_err(|_| invalid("备份头损坏"))?;
    cursor += NONCE_LEN;
    let rounds = NonZeroU32::new(iterations).ok_or_else(|| invalid("备份头损坏"))?;
    let mut key_bytes = [0u8; KEY_LEN];
    pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, rounds, salt, password.as_bytes(), &mut key_bytes);
    let unbound = aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes).map_err(|_| invalid("无法初始化解密"))?;
    key_bytes.fill(0);
    let key = aead::LessSafeKey::new(unbound);
    let mut buffer = data[cursor..].to_vec();
    let plaintext = key.open_in_place(aead::Nonce::assume_unique_for_key(nonce_bytes),
        aead::Aad::from(aad(magic, iterations, salt)), &mut buffer)
        .map_err(|_| invalid("密码错误或文件已损坏"))?;
    Ok(plaintext.to_vec())
}

#[cfg_attr(not(test), allow(dead_code))]
fn encrypt(password: &str, payload: &[u8]) -> Result<Vec<u8>, String> {
    encrypt_with(MAGIC, password, payload)
}

/// Builds the verified v1 payload layout: magic, flags, creation time, message
/// count, SHA-256 of the snapshot, then the raw SQLite bytes. The user archive
/// stores this same payload in `snapshot_b64` so both containers share one
/// integrity check.
pub(crate) fn build_payload(snapshot: &[u8], include_chat: bool, message_count: u64, created_at: i64) -> (BackupInfo, Vec<u8>) {
    let checksum = Sha256::digest(snapshot).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let info = BackupInfo { created_at, include_chat, message_count, checksum: checksum.clone(), exporter: None };
    let mut payload = Vec::with_capacity(SNAP_MAGIC.len() + 1 + 8 + 8 + CHECKSUM_HEX + snapshot.len());
    payload.extend_from_slice(SNAP_MAGIC);
    payload.push(if include_chat { 1 } else { 0 });
    payload.extend_from_slice(&created_at.to_be_bytes());
    payload.extend_from_slice(&message_count.to_be_bytes());
    payload.extend_from_slice(checksum.as_bytes());
    payload.extend_from_slice(snapshot);
    (info, payload)
}

/// Parses the verified v1 payload layout (magic + header + checksum + SQLite
/// snapshot) from already-decrypted bytes. The identity-bound v3 container and
/// the user archive both store this exact payload in `snapshot_b64`, so the
/// returned snapshot is the raw SQLite database and nothing else.
pub(crate) fn parse_plaintext_payload(plaintext: &[u8]) -> Result<(BackupInfo, Vec<u8>), String> {
    let header = SNAP_MAGIC.len() + 1 + 8 + 8 + CHECKSUM_HEX;
    if plaintext.len() < header || &plaintext[..SNAP_MAGIC.len()] != SNAP_MAGIC {
        return Err("备份内容损坏".into());
    }
    let mut cursor = SNAP_MAGIC.len();
    let include_chat = plaintext[cursor] & 1 == 1;
    cursor += 1;
    let created_at = i64::from_be_bytes(plaintext[cursor..cursor + 8].try_into().map_err(|_| invalid("备份内容损坏"))?);
    cursor += 8;
    let message_count = u64::from_be_bytes(plaintext[cursor..cursor + 8].try_into().map_err(|_| invalid("备份内容损坏"))?);
    cursor += 8;
    let checksum = String::from_utf8_lossy(&plaintext[cursor..cursor + CHECKSUM_HEX]).to_ascii_lowercase();
    cursor += CHECKSUM_HEX;
    if checksum.len() != CHECKSUM_HEX || !checksum.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("备份校验值损坏".into());
    }
    let snapshot = plaintext[cursor..].to_vec();
    if snapshot.is_empty() || snapshot.len() as u64 > MAX_SNAPSHOT {
        return Err("备份内容超出大小限制".into());
    }
    let actual: String = Sha256::digest(&snapshot).iter().map(|byte| format!("{byte:02x}")).collect();
    if actual != checksum {
        return Err("备份完整性校验失败".into());
    }
    if !snapshot.starts_with(b"SQLite format 3\0") {
        return Err("备份中的数据库格式无效".into());
    }
    Ok((BackupInfo { created_at, include_chat, message_count, checksum, exporter: None }, snapshot))
}

pub(crate) fn count_messages(snapshot_path: &Path) -> Result<u64, String> {
    let connection = rusqlite::Connection::open_with_flags(snapshot_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| invalid("无法读取备份数据库"))?;
    let count: i64 = connection.query_row(
        "SELECT (SELECT count(*) FROM direct_messages) + (SELECT count(*) FROM group_messages)
              + (SELECT count(*) FROM local_messages)", [], |row| row.get(0),
    ).map_err(|_| invalid("备份数据库缺少必要数据表"))?;
    Ok(count.max(0) as u64)
}

fn temp_path(store: &Store, prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0);
    store.data_dir().join(format!("{prefix}-{nanos}.db"))
}

pub fn create(password: &str, exporter: &str, store: &Store, destination: &Path, include_chat: bool) -> Result<BackupInfo, String> {
    validate_password(password)?;
    validate_path(destination)?;
    if !crate::storage::valid_fingerprint_public(exporter) { return Err("导出身份指纹无效".into()); }
    if destination.exists() { return Err("目标文件已存在，请换一个文件名".into()); }
    let temp = temp_path(store, "backup-src");
    let result = (|| -> Result<BackupInfo, String> {
        store.snapshot_to(&temp, include_chat).map_err(|_| invalid("无法生成数据库快照"))?;
        let size = fs::metadata(&temp).map_err(|_| invalid("无法读取数据库快照"))?.len();
        if size == 0 || size > MAX_SNAPSHOT { return Err("数据库超过备份大小限制".into()); }
        let snapshot = fs::read(&temp).map_err(|_| invalid("无法读取数据库快照"))?;
        let message_count = if include_chat { count_messages(&temp)? } else { 0 };
        let (mut info, payload) = build_payload(&snapshot, include_chat, message_count, unix_now());
        info.exporter = Some(exporter.to_owned());
        // Format 3 keeps the verified v1 payload and wraps it with attachments,
        // but binds the whole container to the exporting identity.
        let files = if include_chat { collect_attachments(store)? } else { Vec::new() };
        let bundle = BackupBundle { info: info.clone(), snapshot_b64: crate::base64::encode(&payload), files };
        let json = serde_json::to_vec(&bundle).map_err(|_| invalid("无法生成备份内容"))?;
        let encrypted = encrypt_with(MAGIC3, password, &json)?;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(destination)
            .map_err(|_| invalid("无法创建备份文件"))?;
        file.write_all(&encrypted).and_then(|_| file.sync_all()).map_err(|_| invalid("写入备份文件失败"))?;
        Ok(info)
    })();
    let _ = fs::remove_file(&temp);
    result
}

pub fn inspect(password: &str, current_fingerprint: &str, path: &Path) -> Result<BackupInfo, String> {
    validate_password(password)?;
    validate_path(path)?;
    let metadata = fs::metadata(path).map_err(|_| invalid("无法读取备份文件"))?;
    if metadata.len() as u64 > MAX_BACKUP { return Err("备份文件超出大小限制".into()); }
    let data = fs::read(path).map_err(|_| invalid("无法读取备份文件"))?;
    if data.starts_with(MAGIC3) {
        return parse_bundle(password, &data, MAGIC3, current_fingerprint).map(|(info, _, _)| info);
    }
    if data.starts_with(MAGIC2) || data.starts_with(MAGIC) {
        return Err("旧版备份不含身份指纹，已拒绝校验；请用原身份重新导出".into());
    }
    Err("不是 Qbird 加密文件".into())
}

pub fn restore(password: &str, current_fingerprint: &str, path: &Path, store: &mut Store, overwrite: bool) -> Result<RestoreReport, String> {
    validate_password(password)?;
    validate_path(path)?;
    let metadata = fs::metadata(path).map_err(|_| invalid("无法读取备份文件"))?;
    if metadata.len() as u64 > MAX_BACKUP { return Err("备份文件超出大小限制".into()); }
    let data = fs::read(path).map_err(|_| invalid("无法读取备份文件"))?;
    if !data.starts_with(MAGIC3) {
        if data.starts_with(MAGIC2) || data.starts_with(MAGIC) {
            return Err("旧版备份不含身份指纹，已拒绝恢复；请用原身份重新导出".into());
        }
        return Err("不是 Qbird 加密文件".into());
    }
    let (info, snapshot, files) = parse_bundle(password, &data, MAGIC3, current_fingerprint)?;
    let _ = info;
    let temp = temp_path(store, "restore-src");
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)
        .map_err(|_| invalid("无法写入临时恢复文件"))?;
    file.write_all(&snapshot).map_err(|_| invalid("无法写入临时恢复文件"))?;
    drop(file);
    let result = store.restore_from(&temp, overwrite, unix_now());
    let result = result.map_err(|error| match error {
        rusqlite::Error::InvalidQuery => invalid("备份内容与本地数据不兼容").to_owned(),
        other => format!("恢复失败：{other}"),
    });
    let result = match (result, files) {
        (Ok(report), files) => write_attachments(store, &files).map(|restored| {
            crate::log_info!("备份恢复附件 {restored} 个文件");
            let _ = remap_attachment_paths(store);
            RestoreReport { restored_attachments: restored, ..report }
        }),
        (result, _) => result,
    };
    // A restored snapshot is untrusted input: detach send sources the backup did
    // not carry so the retry worker can never stream local files to a peer.
    let result = result.and_then(|report| neutralize_external_sources(store, &temp).map(|detached| {
        if detached > 0 { crate::log_info!("备份恢复分离外部发送源 {detached} 条"); }
        report
    }));
    let _ = fs::remove_file(&temp);
    result
}

// ---- Format 2: snapshot + attachments -------------------------------------

/// One file inside a container. Shared with the user archive, which stores
/// attachments and personalization files in the same shape.
#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct AttachEntry { pub path: String, pub data_b64: String }

#[derive(serde::Serialize, serde::Deserialize)]
struct BackupBundle { info: BackupInfo, snapshot_b64: String, files: Vec<AttachEntry> }

pub(crate) fn collect_attachments(store: &Store) -> Result<Vec<AttachEntry>, String> {
    let root = store.attachments_dir();
    let mut files = Vec::new();
    let mut total = 0u64;
    fn walk(dir: &std::path::Path, root: &std::path::Path, files: &mut Vec<AttachEntry>, total: &mut u64) -> Result<(), String> {
        let entries = fs::read_dir(dir).map_err(|_| invalid("无法读取附件目录"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, files, total)?;
            } else if path.is_file() {
                let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                if name.ends_with(".part") { continue; }
                let data = fs::read(&path).map_err(|_| invalid("无法读取附件文件"))?;
                *total += data.len() as u64;
                if *total > MAX_ATTACH_TOTAL { return Err("附件总量超过备份大小限制（512 MB）".into()); }
                let rel = path.strip_prefix(root).map(|p| p.to_string_lossy().to_string())
                    .map_err(|_| invalid("附件路径无效"))?;
                files.push(AttachEntry { path: rel.replace('\\', "/"), data_b64: crate::base64::encode(&data) });
            }
        }
        Ok(())
    }
    if root.is_dir() { walk(&root, &root, &mut files, &mut total)?; }
    Ok(files)
}

pub(crate) fn write_attachments(store: &Store, files: &[AttachEntry]) -> Result<u64, String> {
    write_files(&store.attachments_dir(), files)
}

/// Writes container files under `root`, refusing absolute paths, drive letters and
/// parent traversal. Existing files are kept so a restore never overwrites data.
pub(crate) fn write_files(root: &std::path::Path, files: &[AttachEntry]) -> Result<u64, String> {
    write_files_impl(root, files, false)
}

/// Same, but replaces existing files. The user archive owns the personalization
/// files outright, so an import must not keep the previous avatar or tab layout.
pub(crate) fn write_files_overwriting(root: &std::path::Path, files: &[AttachEntry]) -> Result<u64, String> {
    write_files_impl(root, files, true)
}

/// True when `path` is a plain relative path made only of normal name
/// components: no drive letters or NTFS alternate data streams, no UNC or
/// root-relative roots, no parent traversal, no NUL bytes, no overlong text.
/// Windows resolves `\evil` and `\\server\share\x` outside the joined root,
/// so anything but normal components must be refused before `root.join()`.
fn is_safe_relative(path: &str) -> bool {
    if path.is_empty() || path.len() > 1024 || path.contains('\0') || path.contains(':') { return false; }
    // Parse after normalizing separators so `..\evil` is caught on every
    // platform: backslashes are plain filename characters on Unix.
    std::path::Path::new(&path.replace('\\', "/"))
        .components().all(|component| matches!(component, std::path::Component::Normal(_)))
}

fn write_files_impl(root: &std::path::Path, files: &[AttachEntry], overwrite: bool) -> Result<u64, String> {
    let mut restored = 0u64;
    for entry in files {
        // Path safety: every entry must be a plain relative path (see
        // `is_safe_relative`), which also refuses drive letters, UNC and
        // root-relative roots, parent traversal and alternate data streams.
        let rel = std::path::Path::new(&entry.path);
        if !is_safe_relative(&entry.path) { return Err("备份附件路径无效".into()); }
        let target = root.join(rel);
        if target.exists() && !overwrite { continue; }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| invalid("无法创建附件目录"))?;
        }
        let data = crate::base64::decode(&entry.data_b64).ok_or_else(|| invalid("备份附件数据损坏"))?;
        fs::write(&target, &data).map_err(|_| invalid("无法写入附件文件"))?;
        restored += 1;
    }
    Ok(restored)
}

/// Remaps absolute attachment paths recorded in the restored database to the
/// local attachments dir, when they point under some other attachments folder.
fn remap_attachment_paths(store: &Store) -> Result<u64, String> {
    let marker = "\\attachments\\";
    let root = store.attachments_dir();
    let mut updates: Vec<(String, String)> = Vec::new();
    {
        let connection = store.raw_connection();
        let mut statement = connection.prepare("SELECT message_id, COALESCE(target_path, source_path) FROM file_transfers WHERE target_path IS NOT NULL OR source_path IS NOT NULL")
            .map_err(|_| invalid("无法读取附件路径"))?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|_| invalid("无法读取附件路径"))?;
        for row in rows.flatten() {
            let (id, path) = row;
            let lower = path.to_lowercase();
            if let Some(position) = lower.find(marker) {
                let end = position + marker.len();
                // The lowercase form can differ in byte length from the original
                // (Unicode case mappings), so only slice when the bounds line up.
                // The suffix must also stay a plain relative path: `..\evil` or
                // `C:\evil` would otherwise resolve outside the attachments dir.
                if end > path.len() || !path.is_char_boundary(end) { continue; }
                let suffix = &path[end..];
                if !is_safe_relative(suffix) { continue; }
                let new_path = root.join(suffix.replace('/', "\\")).to_string_lossy().to_string();
                if new_path != path { updates.push((id, new_path)); }
            }
        }
    }
    let count = updates.len() as u64;
    for (id, new_path) in updates {
        let connection = store.raw_connection();
        connection.execute("UPDATE file_transfers SET target_path = ?2, source_path = NULL WHERE message_id = ?1", rusqlite::params![id, new_path])
            .map_err(|_| invalid("无法更新附件路径"))?;
    }
    Ok(count)
}

/// Detaches restored send sources the container did not carry. A crafted
/// snapshot can point `source_path` at any local file and the retry worker
/// would stream that file to the recorded peer, so a restored source is kept
/// only when it resolves strictly inside the local attachments dir (the files
/// the container actually carried); every other uncompleted source is removed
/// and its transfer paused (the retry worker skips paused transfers) until the
/// user re-selects a file. `snapshot` is the
/// raw database that was merged in, so pre-existing local rows stay untouched.
pub(crate) fn neutralize_external_sources(store: &Store, snapshot: &Path) -> Result<u64, String> {
    let attachments = store.attachments_dir().to_string_lossy().replace('/', "\\").to_lowercase();
    let escaped = snapshot.to_string_lossy().replace('\'', "''");
    let connection = store.raw_connection();
    connection.execute_batch(&format!("ATTACH DATABASE '{escaped}' AS src")).map_err(|_| invalid("无法读取恢复内容"))?;
    let result = (|| -> Result<u64, String> {
        let mut untrusted: Vec<String> = Vec::new();
        {
            let mut statement = connection.prepare(
                "SELECT message_id, source_path FROM src.file_transfers
                 WHERE source_path IS NOT NULL AND status <> 'completed'")
                .map_err(|_| invalid("无法读取附件路径"))?;
            let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                .map_err(|_| invalid("无法读取附件路径"))?;
            for row in rows.flatten() {
                let (id, source) = row;
                let lower = source.replace('/', "\\").to_lowercase();
                let carried = lower.strip_prefix(&attachments)
                    .and_then(|rest| rest.strip_prefix('\\'))
                    .is_some_and(is_safe_relative);
                if !carried { untrusted.push(id); }
            }
        }
        for id in &untrusted {
            // `paused` is the state `next_pending_delivery` skips by design, and
            // the only valid one that stops delivery: `direct_messages.status`
            // cannot become 'failed' (its CHECK allows pending/delivered/received).
            connection.execute("UPDATE main.file_transfers SET source_path = NULL, status = 'paused', error = '恢复后需重新选择文件' WHERE message_id = ?1", [&id])
                .map_err(|_| invalid("无法更新附件路径"))?;
        }
        Ok(untrusted.len() as u64)
    })();
    let _ = connection.execute_batch("DETACH DATABASE src");
    result
}

fn parse_bundle(password: &str, data: &[u8], magic: &[u8], current_fingerprint: &str)
    -> Result<(BackupInfo, Vec<u8>, Vec<AttachEntry>), String> {
    let plaintext = decrypt_with(magic, password, data, MAX_BACKUP + MAX_ATTACH_TOTAL * 2)?;
    let bundle: BackupBundle = serde_json::from_slice(&plaintext).map_err(|_| invalid("备份内容损坏"))?;
    let exporter = bundle.info.exporter.as_deref()
        .filter(|value| crate::storage::valid_fingerprint_public(value))
        .ok_or_else(|| invalid("备份缺少有效的身份指纹，已拒绝导入"))?;
    if exporter != current_fingerprint {
        return Err("备份属于另一个身份，已拒绝导入（请先还原身份档案）".into());
    }
    // `snapshot_b64` stores the full v1 payload (magic + header + checksum + SQLite
    // snapshot), so it must be parsed the same way as the v1 path to recover the raw
    // SQLite bytes. Returning the payload verbatim would make `restore`'s ATTACH fail
    // with "file is not a database".
    let payload = crate::base64::decode(&bundle.snapshot_b64).ok_or_else(|| invalid("备份内容损坏"))?;
    let (mut info, snapshot) = parse_plaintext_payload(&payload)?;
    info.exporter = Some(exporter.to_owned());
    Ok((info, snapshot, bundle.files))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{StorageUsage, DEFAULT_STORAGE_QUOTA};

    fn make_store() -> Store {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("qbird-backup-{}-{}-{}", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(), SEQ.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();
        Store::open(&dir.join("qbird.db")).unwrap()
    }

    fn backup_path(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("qbird-backup-{label}-{}-{}.qbird", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()))
    }

    /// Builds an identity-bound v3 container from an already modified snapshot.
    fn bound_backup_from_snapshot(password: &str, exporter: &str, snapshot: &[u8], message_count: u64, path: &Path) {
        let (mut info, payload) = build_payload(snapshot, true, message_count, unix_now());
        info.exporter = Some(exporter.to_owned());
        let bundle = BackupBundle { info, snapshot_b64: crate::base64::encode(&payload), files: Vec::new() };
        let json = serde_json::to_vec(&bundle).unwrap();
        fs::write(path, encrypt_with(MAGIC3, password, &json).unwrap()).unwrap();
    }

    #[test]
    fn backup_roundtrip_rejects_wrong_password_and_detects_tampering() {
        let store = make_store();
        let me = "a".repeat(64);
        let peer = "b".repeat(64);
        store.add_candidate(&peer, "Bob").unwrap();
        store.confirm_candidate(&peer).unwrap();
        store.queue_direct(&me, &peer, "hello backup", 10).unwrap();
        store.send_self(&me, "self note", 11).unwrap();
        let path = backup_path("roundtrip");

        assert!(create("short", &me, &store, &path, true).is_err());
        let info = create("correct horse", &me, &store, &path, true).unwrap();
        assert!(info.include_chat);
        assert_eq!(info.message_count, 2);
        assert_eq!(info.checksum.len(), CHECKSUM_HEX);
        assert!(create("correct horse", &me, &store, &path, true).is_err(), "existing file must not be overwritten");

        assert_eq!(inspect("correct horse", &me, &path).unwrap(), info);
        assert!(inspect("wrong password", &me, &path).is_err());

        let mut tampered = fs::read(&path).unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        let tampered_path = backup_path("tampered");
        fs::write(&tampered_path, &tampered).unwrap();
        assert!(inspect("correct horse", &me, &tampered_path).is_err());

        let mut target = make_store();
        let report = restore("correct horse", &me, &path, &mut target, false).unwrap();
        assert_eq!(report.mode, "merge");
        assert_eq!(report.inserted, 2);
        assert_eq!(report.conflicts, 0);
        assert_eq!(target.list_contacts().unwrap().len(), 1);
        assert_eq!(target.storage_status().unwrap(), StorageUsage { used: 0, quota: DEFAULT_STORAGE_QUOTA });

        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&tampered_path);
    }

    #[test]
    fn backup_requires_matching_identity_and_rejects_legacy_formats() {
        let source = make_store();
        let me = "a".repeat(64);
        let other = "b".repeat(64);
        let path = backup_path("identity");
        create("password123", &me, &source, &path, true).unwrap();
        assert_eq!(inspect("password123", &me, &path).unwrap().exporter.as_deref(), Some(me.as_str()));
        assert!(inspect("password123", &other, &path).is_err());

        let mut target = make_store();
        let before = target.list_contacts().unwrap().len();
        assert!(restore("password123", &other, &path, &mut target, false).is_err());
        assert_eq!(target.list_contacts().unwrap().len(), before, "a refused restore must not touch local data");

        // v1 and v2 containers carry no ownership proof and are no longer accepted.
        let legacy_snapshot = temp_path(&source, "legacy-src");
        source.snapshot_to(&legacy_snapshot, true).unwrap();
        let snapshot = fs::read(&legacy_snapshot).unwrap();
        let (info, payload) = build_payload(&snapshot, true, 0, unix_now());
        let legacy_v1 = backup_path("legacy-v1");
        fs::write(&legacy_v1, encrypt("password123", &payload).unwrap()).unwrap();
        let legacy_v2 = backup_path("legacy-v2");
        let bundle = BackupBundle { info, snapshot_b64: crate::base64::encode(&payload), files: Vec::new() };
        let json = serde_json::to_vec(&bundle).unwrap();
        fs::write(&legacy_v2, encrypt_with(MAGIC2, "password123", &json).unwrap()).unwrap();
        for legacy in [&legacy_v1, &legacy_v2] {
            assert!(inspect("password123", &me, legacy).is_err());
            assert!(restore("password123", &me, legacy, &mut target, false).is_err());
        }

        for obsolete in [&path, &legacy_v1, &legacy_v2, &legacy_snapshot] { let _ = fs::remove_file(obsolete); }
    }

    #[test]
    fn merge_skip_overwrite_and_conflicts_are_reported() {
        let source = make_store();
        let me = "a".repeat(64);
        let peer = "b".repeat(64);
        source.add_candidate(&peer, "Bob").unwrap();
        source.confirm_candidate(&peer).unwrap();
        source.queue_direct(&me, &peer, "first", 10).unwrap();
        let path = backup_path("merge");
        create("password123", &me, &source, &path, true).unwrap();

        // Restoring the same backup twice skips the already present message id.
        let mut target = make_store();
        let first = restore("password123", &me, &path, &mut target, false).unwrap();
        assert_eq!((first.inserted, first.skipped, first.conflicts), (1, 0, 0));
        let second = restore("password123", &me, &path, &mut target, false).unwrap();
        assert_eq!((second.inserted, second.skipped, second.conflicts), (0, 1, 0));
        assert_eq!(target.list_direct(&peer, 10, None).unwrap().len(), 1);

        // The same message id with different content aborts the merge without writing.
        let mut conflicting = make_store();
        restore("password123", &me, &path, &mut conflicting, false).unwrap();
        let snapshot = temp_path(&source, "conflict-src");
        source.snapshot_to(&snapshot, true).unwrap();
        let connection = rusqlite::Connection::open(&snapshot).unwrap();
        let message_id: String = connection.query_row("SELECT id FROM direct_messages LIMIT 1", [], |row| row.get(0)).unwrap();
        connection.execute("UPDATE direct_messages SET body = 'changed' WHERE id = ?1", [&message_id]).unwrap();
        drop(connection);
        let snapshot_bytes = fs::read(&snapshot).unwrap();
        let conflict_path = backup_path("conflict");
        bound_backup_from_snapshot("password123", &me, &snapshot_bytes, 1, &conflict_path);
        let report = restore("password123", &me, &conflict_path, &mut conflicting, false).unwrap();
        assert_eq!(report.conflicts, 1);
        assert_eq!(report.inserted, 0);
        assert_eq!(conflicting.list_direct(&peer, 10, None).unwrap().len(), 1);

        // Overwrite replaces local data and leaves a pre-restore snapshot.
        let report = restore("password123", &me, &path, &mut target, true).unwrap();
        assert_eq!(report.mode, "overwrite");
        assert!(report.snapshot_path.is_some());
        assert_eq!(target.list_direct(&peer, 10, None).unwrap().len(), 1);

        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&conflict_path);
        let _ = fs::remove_file(&snapshot);
    }
}

#[cfg(test)]
mod restore_safety_tests {
    use super::*;
    use crate::storage::Store;

    fn open_store(label: &str) -> (Store, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("qbird-neutralize-{label}-{}-{}", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("qbird.db")).unwrap();
        (store, dir)
    }

    #[test]
    fn write_files_rejects_escaping_paths_and_keeps_plain_relative() {
        let (_store, dir) = open_store("writefiles");
        let root = dir.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let payload = crate::base64::encode(b"x");
        for path in [
            "\\evil.txt", "\\\\server\\share\\evil.txt", "C:\\evil.txt", "C:evil.txt",
            "../evil.txt", "sub/../../evil.txt", "a\\..\\evil.txt", "./evil.txt", "", "a\u{0}b",
        ] {
            let files = vec![AttachEntry { path: path.to_owned(), data_b64: payload.clone() }];
            assert!(write_files(&root, &files).is_err(), "must reject {path:?}");
        }
        let files = vec![AttachEntry { path: "sub/ok.txt".to_owned(), data_b64: crate::base64::encode(b"hi") }];
        assert_eq!(write_files(&root, &files).unwrap(), 1);
        assert_eq!(std::fs::read(root.join("sub").join("ok.txt")).unwrap(), b"hi");
    }

    #[test]
    fn restore_detaches_send_sources_the_backup_did_not_carry() {
        let (source, _source_dir) = open_store("src");
        let (mut restored, restored_dir) = open_store("dst");
        let me = "a".repeat(64);
        let peer = "b".repeat(64);
        source.add_candidate(&peer, "Bob").unwrap();
        source.confirm_candidate(&peer).unwrap();
        // A file outside the attachments dir: the classic exfiltration source.
        let external = restored_dir.join("secret.bin");
        std::fs::write(&external, b"secret bytes").unwrap();
        // A carried file inside the restored attachments dir must keep working.
        let carried = restored.attachments_dir().join("kept.bin");
        // A traversal disguised as an attachments path must be detached too.
        let traversal = restored.attachments_dir().join("..").join("identity.bin");
        let id_external = source.queue_direct_file(&me, &peer, "report.pdf", 12, &"0".repeat(64), &external, 10).unwrap().id;
        let id_carried = source.queue_direct_file(&me, &peer, "kept.png", 4, &"1".repeat(64), &carried, 11).unwrap().id;
        let id_traversal = source.queue_direct_file(&me, &peer, "key.bin", 4, &"2".repeat(64), &traversal, 12).unwrap().id;
        let backup_file = restored_dir.join("backup.qbird");
        create("password123", &me, &source, &backup_file, true).unwrap();
        restore("password123", &me, &backup_file, &mut restored, false).unwrap();
        let row = |id: &str| -> (Option<String>, String) {
            restored.raw_connection().query_row("SELECT source_path, status FROM file_transfers WHERE message_id = ?1", [id],
                |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        };
        assert_eq!(row(&id_external), (None, "paused".into()), "external source must be detached");
        assert_eq!(row(&id_traversal), (None, "paused".into()), "traversal source must be detached");
        assert!(row(&id_carried).0.is_some(), "carried source must be kept");
        // Only the carried message is still eligible for the retry worker.
        let picked: Vec<String> = {
            let mut statement = restored.raw_connection().prepare(
                "SELECT m.id FROM direct_messages m WHERE m.status = 'pending'
                 AND NOT EXISTS(SELECT 1 FROM file_transfers f WHERE f.message_id = m.id AND f.status = 'paused')").unwrap();
            let rows = statement.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.flatten().collect()
        };
        assert_eq!(picked, vec![id_carried.clone()]);
        // The external file itself is never touched.
        assert_eq!(std::fs::read(&external).unwrap(), b"secret bytes");
    }
}
