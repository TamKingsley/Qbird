//! Password-protected, identity-bound containers for the standalone data sets
//! that live outside the main chat database: notes/reminders and tasks.
//!
//! Unlike the old plain `.json` exports, these files are AES-256-GCM encrypted
//! with the shared `backup` envelope and carry the exporting identity's
//! fingerprint. Import refuses a file that belongs to a different identity, so
//! a stolen or misplaced backup cannot be dropped into another user's data.
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::backup;

/// `QBIRD-DATA-1`, distinct from backup/chat/user-archive magics so a file can
/// never be mistaken for another container.
const MAGIC: &[u8; 12] = b"QBIRD-DATA-1";
const FORMAT_VERSION: u8 = 1;
const MIN_PASSWORD: usize = 8;
const MAX_PASSWORD: usize = 256;
const MAX_PAYLOAD: u64 = 64 * 1024 * 1024;
const MAX_FILE: u64 = MAX_PAYLOAD * 2 + 1024 * 1024;

/// Envelope stored inside the encrypted container.
#[derive(Serialize, Deserialize)]
struct Envelope {
    format: u8,
    /// `notes` or `tasks`; prevents importing a task file into the notes UI.
    kind: String,
    /// Fingerprint of the exporting identity.
    exporter: String,
    exported_at: i64,
    /// The original JSON payload (notes backup object or tasks export object).
    payload: String,
}

/// Result surfaced to the UI after an import is validated and read.
#[derive(Debug, Serialize)]
pub struct DataArchiveInfo {
    pub kind: String,
    pub exporter: String,
    pub exported_at: i64,
    pub payload: String,
}

fn invalid(message: &str) -> String { message.to_owned() }

fn validate_password(password: &str) -> Result<(), String> {
    let length = password.chars().count();
    if length < MIN_PASSWORD || length > MAX_PASSWORD {
        return Err(format!("密码需为 {MIN_PASSWORD}–{MAX_PASSWORD} 个字符"));
    }
    Ok(())
}

fn validate_path(path: &Path, extension: &str) -> Result<(), String> {
    let text = path.to_string_lossy();
    if text.is_empty() || text.len() > 4096 || text.contains('\0') { return Err("文件路径无效".into()); }
    if path.extension().and_then(|value| value.to_str()) != Some(extension) {
        return Err(format!("文件扩展名必须是 .{extension}"));
    }
    Ok(())
}

fn unix_now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_secs() as i64).unwrap_or(0)
}

/// Writes an encrypted, identity-bound container. Refuses to overwrite.
pub fn export(
    password: &str, path: &Path, kind: &str, exporter: &str, payload: &str,
) -> Result<(), String> {
    validate_password(password)?;
    let extension = if kind == "notes" { "qnote" } else { "qtask" };
    validate_path(path, extension)?;
    if !matches!(kind, "notes" | "tasks") { return Err("未知的数据备份类型".into()); }
    if !crate::storage::valid_fingerprint_public(exporter) { return Err("导出身份指纹无效".into()); }
    if payload.len() as u64 > MAX_PAYLOAD { return Err("数据超过备份大小限制".into()); }
    if path.exists() { return Err("目标文件已存在，请换一个文件名".into()); }

    let envelope = Envelope {
        format: FORMAT_VERSION, kind: kind.to_owned(), exporter: exporter.to_owned(),
        exported_at: unix_now(), payload: payload.to_owned(),
    };
    let json = serde_json::to_vec(&envelope).map_err(|_| invalid("无法生成备份内容"))?;
    let sealed = backup::encrypt_with(MAGIC, password, &json)?;
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)
        .map_err(|_| invalid("无法创建备份文件"))?;
    file.write_all(&sealed).and_then(|_| file.sync_all()).map_err(|_| invalid("写入备份文件失败"))?;
    Ok(())
}

/// Validates and reads a container. The caller supplies the current identity
/// fingerprint; a mismatch is refused before any payload reaches the app.
pub fn import(
    password: &str, path: &Path, expected_kind: &str, current_fingerprint: &str,
) -> Result<DataArchiveInfo, String> {
    validate_password(password)?;
    let extension = if expected_kind == "notes" { "qnote" } else { "qtask" };
    validate_path(path, extension)?;
    let metadata = fs::metadata(path).map_err(|_| invalid("无法读取备份文件"))?;
    if !metadata.is_file() || metadata.len() > MAX_FILE { return Err("备份文件无效或超出大小限制".into()); }
    let data = fs::read(path).map_err(|_| invalid("无法读取备份文件"))?;
    let plaintext = backup::decrypt_with(MAGIC, password, &data, MAX_FILE)?;
    let envelope: Envelope = serde_json::from_slice(&plaintext).map_err(|_| invalid("备份内容损坏"))?;
    if envelope.format != FORMAT_VERSION { return Err("不支持的备份格式版本".into()); }
    if envelope.kind != expected_kind {
        return Err("备份类型与所选恢复目标不一致，已拒绝导入".into());
    }
    if envelope.exporter != current_fingerprint {
        return Err("备份属于另一个身份，已拒绝导入（请先还原对应身份档案）".into());
    }
    if envelope.payload.len() as u64 > MAX_PAYLOAD { return Err("备份内容过大".into()); }
    Ok(DataArchiveInfo {
        kind: envelope.kind, exporter: envelope.exporter,
        exported_at: envelope.exported_at, payload: envelope.payload,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(label: &str, extension: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "qbird-data-archive-{label}-{}-{}.{extension}", std::process::id(), unix_now()))
    }

    #[test]
    fn roundtrip_rejects_wrong_identity_kind_and_password() {
        let path = temp_file("roundtrip", "qnote");
        let me = "a".repeat(64);
        let other = "b".repeat(64);
        let payload = r#"{"version":1,"items":[]}"#;
        export("password123", &path, "notes", &me, payload).unwrap();

        let read = import("password123", &path, "notes", &me).unwrap();
        assert_eq!(read.payload, payload);
        assert_eq!(read.exporter, me);
        assert!(import("wrongpass", &path, "notes", &me).is_err());
        assert!(import("password123", &path, "notes", &other).is_err(), "foreign identity refused");
        assert!(import("password123", &path, "tasks", &me).is_err(), "kind mismatch refused");
        assert!(export("password123", &path, "notes", &me, payload).is_err(), "no overwrite");

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn short_password_and_bad_extension_are_refused() {
        let path = temp_file("invalid", "json");
        let me = "a".repeat(64);
        assert!(export("short", &path, "notes", &me, "{}").is_err());
        assert!(import("password123", &path, "notes", &me).is_err());
    }
}
