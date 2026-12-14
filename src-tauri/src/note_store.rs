//! Standalone storage for the experimental notes/todos feature.
//!
//! Deliberately isolated from the chat `Store`: its own `notes.db`, its own
//! attachment folder and no shared migrations. Deleting these two artifacts
//! removes the whole feature without touching chat history. Crash safety
//! comes from WAL + `synchronous=FULL` writes and atomic attachment
//! renames (temp file + fsync + rename, then the DB row).

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const IMAGE_EXTS: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "bmp"];

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .expect("system random source is available");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRef {
    pub message_id: String,
    pub sender: String,
    pub ts: i64,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteImage {
    pub id: String,
    pub item_id: String,
    pub position: i64,
    pub file_name: String,
    pub created_at: i64,
    /// Absolute path of the stored copy; the frontend loads it as a local file.
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteItem {
    pub id: String,
    /// `note` or `todo`; one table, the todo kind just uses `done`/reminders.
    pub kind: String,
    pub title: String,
    pub body: String,
    pub done: bool,
    pub done_at: Option<i64>,
    pub pin_desktop: bool,
    pub win_x: Option<i64>,
    pub win_y: Option<i64>,
    pub win_w: Option<i64>,
    pub win_h: Option<i64>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub source_name: Option<String>,
    pub source_refs: Vec<SourceRef>,
    pub remind_at: Option<i64>,
    pub repeat_interval_sec: Option<i64>,
    pub next_fire_at: Option<i64>,
    pub last_fired_at: Option<i64>,
    pub color: String,
    /// Free-form personal tags for filtering (personal-note organization).
    pub tags: Vec<String>,
    pub sort: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub images: Vec<NoteImage>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewNote {
    pub kind: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub source_name: Option<String>,
    pub source_refs: Vec<SourceRef>,
    pub remind_at: Option<i64>,
    pub repeat_interval_sec: Option<i64>,
    pub color: Option<String>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotePatch {
    pub kind: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub color: Option<String>,
    pub tags: Option<Vec<String>>,
    pub sort: Option<i64>,
    pub pin_desktop: Option<bool>,
    pub win_x: Option<i64>,
    pub win_y: Option<i64>,
    pub win_w: Option<i64>,
    pub win_h: Option<i64>,
    pub remind_at: Option<i64>,
    pub repeat_interval_sec: Option<i64>,
    /// Conversation link added from the notes window after creation.
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub source_name: Option<String>,
    pub source_refs: Option<Vec<SourceRef>>,
    /// Explicitly clears the reminder instead of leaving `remind_at` untouched.
    pub clear_reminder: bool,
}

pub struct NoteStore {
    conn: Connection,
    data_dir: PathBuf,
    attachments_dir: PathBuf,
}

/// Renames a corrupt database out of the way (with its WAL sidecars) so the
/// next open starts clean. Chat data lives in a different file and is untouched.
fn isolate_corrupt(db: &Path) {
    let stamp = now_secs();
    for suffix in ["", "-wal", "-shm"] {
        let path = PathBuf::from(format!("{}{suffix}", db.display()));
        if path.exists() {
            let _ = fs::rename(&path, format!("{}.corrupt-{stamp}", path.display()));
        }
    }
}

impl NoteStore {
    /// Production entry: opens, verifies integrity, snapshots once a day and
    /// sweeps orphaned attachments. A corrupt notes.db is quarantined and
    /// rebuilt instead of failing the feature (or the app) at startup.
    pub fn open_or_isolate(data_dir: &Path) -> Result<Self, String> {
        let db = data_dir.join("notes.db");
        match Self::open(data_dir) {
            Ok(store) => {
                if store.quick_check().unwrap_or(false) {
                    let _ = store.snapshot_if_needed();
                    let _ = store.cleanup_orphans(24 * 3600);
                    Ok(store)
                } else {
                    drop(store);
                    isolate_corrupt(&db);
                    let store = Self::open(data_dir)?;
                    crate::log_error!("notes.db 未通过完整性检查，已隔离并重建: {}", db.display());
                    Ok(store)
                }
            }
            Err(error) => Err(error),
        }
    }

    pub fn open(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|_| "无法创建数据目录".to_owned())?;
        let attachments_dir = data_dir.join("notes_attachments");
        fs::create_dir_all(&attachments_dir).map_err(|_| "无法创建便签附件目录".to_owned())?;
        let conn = Connection::open(data_dir.join("notes.db")).map_err(|e| format!("便签数据库打开失败: {e}"))?;
        // WAL keeps readers alive while a write commits; FULL keeps a committed
        // note durable across power loss. Small data, cheap tradeoff.
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA busy_timeout=5000;
             PRAGMA foreign_keys=ON;",
        )
        .map_err(|e| format!("便签数据库配置失败: {e}"))?;
        let mut store = Self { conn, data_dir: data_dir.to_path_buf(), attachments_dir };
        store.migrate()?;
        Ok(store)
    }

    /// Copies notes.db into `notes_backups/` at most once per UTC day, keeping
    /// the newest 7 snapshots. The WAL is checkpointed first so the copy is
    /// complete. Independent of the chat backup format on purpose.
    pub fn snapshot_if_needed(&self) -> Result<(), String> {
        let today = (now_secs() / 86_400).to_string();
        let last: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'last_snapshot_day'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if last.as_deref() == Some(today.as_str()) {
            return Ok(());
        }
        self.checkpoint()?;
        let dir = self.data_dir.join("notes_backups");
        fs::create_dir_all(&dir).map_err(|_| "无法创建便签备份目录".to_owned())?;
        fs::copy(self.data_dir.join("notes.db"), dir.join(format!("notes-{today}.db")))
            .map_err(|e| format!("便签快照失败: {e}"))?;
        // Keep the newest 7 snapshots; names sort lexicographically by day.
        let mut names: Vec<String> = fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
            .filter(|name| name.starts_with("notes-") && name.ends_with(".db"))
            .collect();
        names.sort();
        for name in names.iter().take(names.len().saturating_sub(7)) {
            let _ = fs::remove_file(dir.join(name));
        }
        self.conn
            .execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES('last_snapshot_day', ?1)",
                params![today],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Removes stray temp files and attachment folders/files whose DB rows are
    /// gone. Anything younger than `min_age_secs` is left alone so files from a
    /// write still in flight are never deleted.
    pub fn cleanup_orphans(&self, min_age_secs: i64) -> Result<(), String> {
        let now = now_secs();
        let too_old = |path: &Path| -> bool {
            fs::metadata(path)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|age| now.saturating_sub(age.as_secs() as i64) > min_age_secs)
                .unwrap_or(false)
        };
        let item_ids: std::collections::HashSet<String> = self
            .conn
            .prepare("SELECT id FROM items")
            .and_then(|mut stmt| {
                let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                Ok(rows.filter_map(|row| row.ok()).collect())
            })
            .map_err(|e: rusqlite::Error| e.to_string())?;
        for entry in fs::read_dir(&self.attachments_dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if !path.is_dir() {
                // Loose file in the attachment root (e.g. a temp copy): sweep.
                if too_old(&path) {
                    let _ = fs::remove_file(&path);
                }
                continue;
            }
            let known = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| item_ids.contains(name));
            if !known {
                if too_old(&path) {
                    let _ = fs::remove_dir_all(&path);
                }
                continue;
            }
            // Known item: drop leftover `*.tmp-*` halves of interrupted writes.
            for file in fs::read_dir(&path).into_iter().flatten().flatten() {
                let file_path = file.path();
                let is_temp = file_path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.contains(".tmp-"));
                if is_temp && too_old(&file_path) {
                    let _ = fs::remove_file(&file_path);
                }
            }
        }
        Ok(())
    }

    fn migrate(&mut self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS items (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL DEFAULT 'note',
                    title TEXT NOT NULL DEFAULT '',
                    body TEXT NOT NULL DEFAULT '',
                    done INTEGER NOT NULL DEFAULT 0,
                    done_at INTEGER,
                    pin_desktop INTEGER NOT NULL DEFAULT 0,
                    win_x INTEGER, win_y INTEGER, win_w INTEGER, win_h INTEGER,
                    source_kind TEXT, source_id TEXT, source_name TEXT,
                    source_refs TEXT NOT NULL DEFAULT '[]',
                    remind_at INTEGER,
                    repeat_interval_sec INTEGER,
                    next_fire_at INTEGER,
                    last_fired_at INTEGER,
                    color TEXT NOT NULL DEFAULT 'cream',
                    sort INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    tags TEXT NOT NULL DEFAULT '[]'
                );
                CREATE INDEX IF NOT EXISTS idx_items_next_fire ON items(next_fire_at);
                CREATE TABLE IF NOT EXISTS item_images (
                    id TEXT PRIMARY KEY,
                    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
                    position INTEGER NOT NULL DEFAULT 0,
                    file_name TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
            )
            .map_err(|e| format!("便签建表失败: {e}"))?;
        // Idempotent migration for existing notes.db created before tags existed.
        // Tests often rewind user_version, so guard with PRAGMA table_info rather
        // than assuming the column is absent.
        let has_tags = self
            .conn
            .prepare("PRAGMA table_info(items)")
            .map_err(|e| e.to_string())?
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .any(|name| name == "tags");
        if !has_tags {
            self.conn
                .execute("ALTER TABLE items ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'", [])
                .map_err(|e| format!("便签标签迁移失败: {e}"))?;
        }
        self.conn
            .execute(
                "INSERT INTO meta(key, value) VALUES('schema_version', '2')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .map_err(|e| format!("便签版本记录失败: {e}"))?;
        Ok(())
    }

    fn images_of(&self, item_id: &str) -> Result<Vec<NoteImage>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, item_id, position, file_name, created_at FROM item_images
                 WHERE item_id = ?1 ORDER BY position ASC, created_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![item_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut images = Vec::new();
        for row in rows {
            let (id, item_id, position, file_name, created_at) = row.map_err(|e| e.to_string())?;
            let path = self
                .attachments_dir
                .join(&item_id)
                .join(&file_name)
                .to_string_lossy()
                .into_owned();
            images.push(NoteImage { id, item_id, position, file_name, created_at, path });
        }
        Ok(images)
    }

    fn item_from_row(
        &self,
        row: &rusqlite::Row<'_>,
    ) -> rusqlite::Result<NoteItem> {
        let source_refs_json: String = row.get(13)?;
        let source_refs = serde_json::from_str(&source_refs_json).unwrap_or_default();
        Ok(NoteItem {
            id: row.get(0)?,
            kind: row.get(1)?,
            title: row.get(2)?,
            body: row.get(3)?,
            done: row.get::<_, i64>(4)? != 0,
            done_at: row.get(5)?,
            pin_desktop: row.get::<_, i64>(6)? != 0,
            win_x: row.get(7)?,
            win_y: row.get(8)?,
            win_w: row.get(9)?,
            win_h: row.get(10)?,
            source_kind: row.get(11)?,
            source_id: row.get(12)?,
            source_name: row.get(14)?,
            source_refs,
            remind_at: row.get(15)?,
            repeat_interval_sec: row.get(16)?,
            next_fire_at: row.get(17)?,
            last_fired_at: row.get(18)?,
            color: row.get(19)?,
            tags: serde_json::from_str(&row.get::<_, String>(23)?).unwrap_or_default(),
            sort: row.get(20)?,
            created_at: row.get(21)?,
            updated_at: row.get(22)?,
            images: Vec::new(),
        })
    }

    const ITEM_COLUMNS: &'static str = "id, kind, title, body, done, done_at, pin_desktop,
        win_x, win_y, win_w, win_h, source_kind, source_id, source_refs, source_name,
        remind_at, repeat_interval_sec, next_fire_at, last_fired_at, color, sort,
        created_at, updated_at, tags";

    fn hydrate(&self, mut item: NoteItem) -> Result<NoteItem, String> {
        item.images = self.images_of(&item.id)?;
        Ok(item)
    }

    pub fn list(&self) -> Result<Vec<NoteItem>, String> {
        let sql = format!(
            "SELECT {} FROM items ORDER BY done ASC, sort ASC, updated_at DESC",
            Self::ITEM_COLUMNS
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| self.item_from_row(row))
            .map_err(|e| e.to_string())?;
        let mut items = Vec::new();
        for row in rows {
            items.push(self.hydrate(row.map_err(|e| e.to_string())?)?);
        }
        Ok(items)
    }

    pub fn get(&self, id: &str) -> Result<Option<NoteItem>, String> {
        let sql = format!("SELECT {} FROM items WHERE id = ?1", Self::ITEM_COLUMNS);
        let item = self
            .conn
            .query_row(&sql, params![id], |row| self.item_from_row(row))
            .optional()
            .map_err(|e| e.to_string())?;
        match item {
            Some(item) => Ok(Some(self.hydrate(item)?)),
            None => Ok(None),
        }
    }

    pub fn create(&self, input: &NewNote) -> Result<NoteItem, String> {
        let now = now_secs();
        let id = new_id();
        let kind = match input.kind.as_deref() {
            Some("todo") => "todo",
            _ => "note",
        };
        let color = input.color.clone().unwrap_or_else(|| "cream".to_owned());
        let refs_json =
            serde_json::to_string(&input.source_refs).map_err(|_| "来源引用序列化失败".to_owned())?;
        let tags_json =
            serde_json::to_string(&input.tags).map_err(|_| "标签序列化失败".to_owned())?;
        // A reminder is only "set" once next_fire_at is durable; the scheduler
        // reads next_fire_at, never remind_at.
        let next_fire = input.remind_at;
        self.conn
            .execute(
                "INSERT INTO items (id, kind, title, body, source_kind, source_id, source_name,
                    source_refs, remind_at, repeat_interval_sec, next_fire_at, color,
                    created_at, updated_at, tags)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14)",
                params![
                    id,
                    kind,
                    input.title.clone().unwrap_or_default(),
                    input.body.clone().unwrap_or_default(),
                    input.source_kind,
                    input.source_id,
                    input.source_name,
                    refs_json,
                    input.remind_at,
                    input.repeat_interval_sec,
                    next_fire,
                    color,
                    now,
                    tags_json,
                ],
            )
            .map_err(|e| format!("便签保存失败: {e}"))?;
        self.get(&id)?.ok_or_else(|| "便签保存后读取失败".to_owned())
    }

    pub fn update(&self, id: &str, patch: &NotePatch) -> Result<NoteItem, String> {
        let current = self
            .get(id)?
            .ok_or_else(|| "便签不存在".to_owned())?;
        let mut fields: Vec<&'static str> = Vec::new();
        let mut binds: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
        let mut push = |name: &'static str, value: Box<dyn rusqlite::ToSql>| {
            fields.push(name);
            binds.push(value);
        };
        if let Some(kind) = &patch.kind {
            let kind = match kind.as_str() {
                "todo" => "todo",
                _ => "note",
            };
            push("kind", Box::new(kind.to_owned()));
        }
        if let Some(title) = &patch.title {
            push("title", Box::new(title.clone()));
        }
        if let Some(body) = &patch.body {
            push("body", Box::new(body.clone()));
        }
        if let Some(color) = &patch.color {
            push("color", Box::new(color.clone()));
        }
        if let Some(tags) = &patch.tags {
            let tags_json = serde_json::to_string(tags).unwrap_or_else(|_| "[]".to_owned());
            push("tags", Box::new(tags_json));
        }
        if let Some(kind) = &patch.source_kind {
            push("source_kind", Box::new(kind.clone()));
        }
        if let Some(id) = &patch.source_id {
            push("source_id", Box::new(id.clone()));
        }
        if let Some(name) = &patch.source_name {
            push("source_name", Box::new(name.clone()));
        }
        if let Some(refs) = &patch.source_refs {
            let refs_json =
                serde_json::to_string(refs).unwrap_or_else(|_| "[]".to_owned());
            push("source_refs", Box::new(refs_json));
        }
        if let Some(sort) = patch.sort {
            push("sort", Box::new(sort));
        }
        if let Some(pin) = patch.pin_desktop {
            push("pin_desktop", Box::new(if pin { 1i64 } else { 0i64 }));
        }
        for (name, value) in [
            ("win_x", patch.win_x),
            ("win_y", patch.win_y),
            ("win_w", patch.win_w),
            ("win_h", patch.win_h),
        ] {
            if let Some(value) = value {
                push(name, Box::new(value));
            }
        }
        let mut remind = patch.remind_at;
        let mut repeat = patch.repeat_interval_sec;
        let mut next_fire: Option<Option<i64>> = None;
        if patch.clear_reminder {
            remind = None;
            repeat = None;
            next_fire = Some(None);
        } else if patch.remind_at.is_some() {
            // Editing the time re-arms the scheduler.
            next_fire = Some(patch.remind_at);
        }
        if patch.clear_reminder || patch.remind_at.is_some() {
            push("remind_at", Box::new(remind));
            push("repeat_interval_sec", Box::new(repeat));
            push("next_fire_at", Box::new(next_fire.unwrap_or(Some(current.next_fire_at.unwrap_or_default()))));
        }
        if fields.is_empty() {
            return Ok(current);
        }
        let mut sql = String::from("UPDATE items SET ");
        for (index, name) in fields.iter().enumerate() {
            if index > 0 {
                sql.push_str(", ");
            }
            sql.push_str(name);
            sql.push_str(&format!(" = ?{}", index + 1));
        }
        let updated = binds.len() + 1;
        let updated2 = binds.len() + 2;
        sql.push_str(&format!(", updated_at = ?{updated} WHERE id = ?{updated2}"));
        binds.push(Box::new(now_secs()));
        binds.push(Box::new(id.to_owned()));
        let bind_refs: Vec<&dyn rusqlite::ToSql> = binds.iter().map(|b| b.as_ref()).collect();
        self.conn
            .execute(&sql, bind_refs.as_slice())
            .map_err(|e| format!("便签更新失败: {e}"))?;
        self.get(id)?.ok_or_else(|| "便签不存在".to_owned())
    }

    pub fn set_done(&self, id: &str, done: bool) -> Result<NoteItem, String> {
        let now = now_secs();
        // Completing a todo also silences its reminder; reopening re-arms the
        // one-shot from remind_at when it is still in the future.
        let changed = if done {
            self.conn.execute(
                "UPDATE items SET done = 1, done_at = ?2, next_fire_at = NULL, updated_at = ?2
                 WHERE id = ?1",
                params![id, now],
            )
        } else {
            self.conn.execute(
                "UPDATE items SET done = 0, done_at = NULL,
                    next_fire_at = CASE WHEN remind_at IS NOT NULL AND remind_at > ?2
                        THEN remind_at ELSE NULL END,
                    updated_at = ?2
                 WHERE id = ?1",
                params![id, now],
            )
        }
        .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("便签不存在".into());
        }
        self.get(id)?.ok_or_else(|| "便签不存在".to_owned())
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        let changed = self
            .conn
            .execute("DELETE FROM items WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("便签不存在".into());
        }
        // Attachments belong to the row; the row is gone, so the folder goes too.
        let _ = fs::remove_dir_all(self.attachments_dir.join(id));
        Ok(())
    }

    /// Copies an already-on-disk file (e.g. a forwarded chat attachment) into
    /// the note's attachment folder with an atomic rename.
    pub fn attach_from_path(
        &self,
        item_id: &str,
        source: &Path,
        file_name: &str,
    ) -> Result<NoteImage, String> {
        if self.get(item_id)?.is_none() {
            return Err("便签不存在".into());
        }
        let ext = source
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !IMAGE_EXTS.contains(&ext.as_str()) {
            return Err("仅支持图片附件".into());
        }
        let size = fs::metadata(source).map_err(|_| "附件文件不存在".to_owned())?.len();
        if size == 0 || size as usize > MAX_IMAGE_BYTES {
            return Err("图片大小无效".into());
        }
        let bytes = fs::read(source).map_err(|_| "无法读取附件文件".to_owned())?;
        self.add_image_bytes(item_id, &bytes, &ext, file_name)
    }

    pub fn add_image_bytes(
        &self,
        item_id: &str,
        bytes: &[u8],
        extension: &str,
        file_name: &str,
    ) -> Result<NoteImage, String> {
        if self.get(item_id)?.is_none() {
            return Err("便签不存在".into());
        }
        let ext = extension.to_ascii_lowercase();
        if !IMAGE_EXTS.contains(&ext.as_str()) {
            return Err("仅支持图片附件".into());
        }
        if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
            return Err("图片大小无效".into());
        }
        let dir = self.attachments_dir.join(item_id);
        fs::create_dir_all(&dir).map_err(|_| "无法创建附件目录".to_owned())?;
        let id = new_id();
        let file_name_on_disk = format!("{id}.{ext}");
        let final_path = dir.join(&file_name_on_disk);
        // Temp file + fsync + rename: a crash mid-write leaves only a stray
        // temp file, never a half-written image behind a live DB row.
        let temp_path = dir.join(format!("{file_name_on_disk}.tmp-{}", std::process::id()));
        {
            let mut file = fs::File::create(&temp_path).map_err(|_| "无法写入附件".to_owned())?;
            file.write_all(bytes).map_err(|_| "无法写入附件".to_owned())?;
            file.sync_all().map_err(|_| "无法写入附件".to_owned())?;
        }
        fs::rename(&temp_path, &final_path).map_err(|_| "附件落盘失败".to_owned())?;
        let position = self
            .conn
            .query_row(
                "SELECT COALESCE(MAX(position), -1) + 1 FROM item_images WHERE item_id = ?1",
                params![item_id],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| e.to_string())?;
        let created_at = now_secs();
        let display_name = if file_name.trim().is_empty() {
            file_name_on_disk.clone()
        } else {
            file_name.to_owned()
        };
        let inserted = self.conn.execute(
            "INSERT INTO item_images (id, item_id, position, file_name, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, item_id, position, display_name, created_at],
        );
        if let Err(error) = inserted {
            let _ = fs::remove_file(&final_path);
            return Err(format!("附件记录保存失败: {error}"));
        }
        self.conn
            .execute(
                "UPDATE items SET updated_at = ?2 WHERE id = ?1",
                params![item_id, created_at],
            )
            .map_err(|e| e.to_string())?;
        let path = final_path.to_string_lossy().into_owned();
        Ok(NoteImage {
            id,
            item_id: item_id.to_owned(),
            position,
            file_name: display_name,
            created_at,
            path,
        })
    }

    pub fn delete_image(&self, image_id: &str) -> Result<(), String> {
        let row: Option<(String, String, String)> = self
            .conn
            .query_row(
                "SELECT item_id, file_name, id FROM item_images WHERE id = ?1",
                params![image_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((item_id, _file_name, id)) = row else {
            return Err("附件不存在".into());
        };
        self.conn
            .execute("DELETE FROM item_images WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        for entry in fs::read_dir(self.attachments_dir.join(&item_id))
            .into_iter()
            .flatten()
            .flatten()
        {
            // File names on disk are `<image id>.<ext>`; match by stem so an
            // edited display name never orphans the real file.
            if entry.path().file_stem().and_then(|s| s.to_str()) == Some(id.as_str()) {
                let _ = fs::remove_file(entry.path());
            }
        }
        Ok(())
    }

    /// Items whose `next_fire_at` is due. The scheduler decides "missed while
    /// the app was closed" by comparing against its own start time.
    pub fn due(&self, now: i64) -> Result<Vec<NoteItem>, String> {
        let sql = format!(
            "SELECT {} FROM items
             WHERE done = 0 AND next_fire_at IS NOT NULL AND next_fire_at <= ?1
             ORDER BY next_fire_at ASC",
            Self::ITEM_COLUMNS
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![now], |row| self.item_from_row(row))
            .map_err(|e| e.to_string())?;
        let mut items = Vec::new();
        for row in rows {
            items.push(self.hydrate(row.map_err(|e| e.to_string())?)?);
        }
        Ok(items)
    }

    /// Persists the firing first (new `next_fire_at` for repeats, NULL for
    /// one-shots), then the caller notifies. A crash between the two only
    /// skips one notification; it never double-fires or loses the schedule.
    pub fn mark_fired(&self, id: &str, now: i64, next_fire: Option<i64>) -> Result<(), String> {
        let changed = self
            .conn
            .execute(
                "UPDATE items SET last_fired_at = ?2, next_fire_at = ?3, updated_at = ?2
                 WHERE id = ?1",
                params![id, now, next_fire],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("便签不存在".into());
        }
        Ok(())
    }

    pub fn snooze(&self, id: &str, until: i64) -> Result<NoteItem, String> {
        let now = now_secs();
        self.conn
            .execute(
                "UPDATE items SET next_fire_at = ?2, updated_at = ?3 WHERE id = ?1",
                params![id, until, now],
            )
            .map_err(|e| e.to_string())?;
        self.get(id)?.ok_or_else(|| "便签不存在".to_owned())
    }

    pub fn checkpoint(&self) -> Result<(), String> {
        self.conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| e.to_string())
    }

    pub fn quick_check(&self) -> Result<bool, String> {
        let result: String = self
            .conn
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        Ok(result == "ok")
    }
}

/// Next fire time for a repeat reminder; one-shots return None.
pub fn next_fire_after(item: &NoteItem, fired_at: i64) -> Option<i64> {
    let interval = item.repeat_interval_sec?;
    if interval < 300 {
        return None;
    }
    Some(fired_at + interval)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qbird-notes-test-{tag}-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn source_ref(message: &str) -> SourceRef {
        SourceRef {
            message_id: message.to_owned(),
            sender: "张三".to_owned(),
            ts: 1_700_000_000,
            preview: "记得买牛奶".to_owned(),
        }
    }

    #[test]
    fn create_list_update_roundtrip() {
        let dir = temp_dir("roundtrip");
        let store = NoteStore::open(&dir).unwrap();
        let item = store
            .create(&NewNote {
                kind: Some("todo".into()),
                title: Some("买牛奶".into()),
                body: Some("周末前".into()),
                source_kind: Some("direct".into()),
                source_id: Some("abc".into()),
                source_name: Some("张三".into()),
                source_refs: vec![source_ref("m1"), source_ref("m2")],
                remind_at: Some(1_800_000_000),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(item.kind, "todo");
        assert_eq!(item.source_refs.len(), 2);
        assert_eq!(item.next_fire_at, Some(1_800_000_000));

        let patch = NotePatch {
            title: Some("买牛奶和面包".into()),
            clear_reminder: false,
            remind_at: Some(1_900_000_000),
            ..Default::default()
        };
        let updated = store.update(&item.id, &patch).unwrap();
        assert_eq!(updated.title, "买牛奶和面包");
        // Editing the time re-arms the scheduler.
        assert_eq!(updated.next_fire_at, Some(1_900_000_000));

        let cleared = store
            .update(&item.id, &NotePatch { clear_reminder: true, ..Default::default() })
            .unwrap();
        assert_eq!(cleared.remind_at, None);
        assert_eq!(cleared.next_fire_at, None);

        let list = store.list().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "买牛奶和面包");

        // Reopen: nothing was lost (crash-sim equivalent).
        drop(store);
        let store = NoteStore::open(&dir).unwrap();
        assert_eq!(store.get(&item.id).unwrap().unwrap().source_refs.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn done_silences_and_reopens_reminder() {
        let dir = temp_dir("done");
        let store = NoteStore::open(&dir).unwrap();
        let future = now_secs() + 3600;
        let item = store
            .create(&NewNote {
                kind: Some("todo".into()),
                remind_at: Some(future),
                ..Default::default()
            })
            .unwrap();
        let done = store.set_done(&item.id, true).unwrap();
        assert!(done.done);
        assert_eq!(done.next_fire_at, None);
        let reopened = store.set_done(&item.id, false).unwrap();
        assert!(!reopened.done);
        assert_eq!(reopened.next_fire_at, Some(future));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn images_attach_and_delete() {
        let dir = temp_dir("images");
        let store = NoteStore::open(&dir).unwrap();
        let item = store.create(&NewNote::default()).unwrap();
        let image = store
            .add_image_bytes(&item.id, b"\x89PNG-fake-bytes", "png", "screenshot.png")
            .unwrap();
        assert_eq!(image.file_name, "screenshot.png");
        assert!(Path::new(&image.path).exists());
        assert!(image.path.ends_with(&format!("{}.png", image.id)));

        let from_disk = dir.join("src.png");
        fs::write(&from_disk, b"\x89PNG-src").unwrap();
        let copied = store
            .attach_from_path(&item.id, &from_disk, "来自转发.png")
            .unwrap();
        assert_eq!(copied.file_name, "来自转发.png");
        assert_eq!(store.get(&item.id).unwrap().unwrap().images.len(), 2);

        assert!(store.add_image_bytes(&item.id, b"zz", "exe", "x.exe").is_err());

        store.delete_image(&image.id).unwrap();
        assert!(!Path::new(&image.path).exists());
        assert_eq!(store.get(&item.id).unwrap().unwrap().images.len(), 1);

        store.delete(&item.id).unwrap();
        assert!(store.get(&item.id).unwrap().is_none());
        assert!(!dir.join("notes_attachments").join(&item.id).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn due_and_mark_fired() {
        let dir = temp_dir("due");
        let store = NoteStore::open(&dir).unwrap();
        let repeat = store
            .create(&NewNote {
                kind: Some("todo".into()),
                remind_at: Some(1_000),
                repeat_interval_sec: Some(600),
                ..Default::default()
            })
            .unwrap();
        let oneshot = store
            .create(&NewNote {
                kind: Some("todo".into()),
                remind_at: Some(2_000),
                ..Default::default()
            })
            .unwrap();
        assert!(store.due(500).unwrap().is_empty());
        let due = store.due(2_000).unwrap();
        assert_eq!(due.len(), 2);
        assert_eq!(due[0].id, repeat.id); // ordered by next_fire_at

        let next = next_fire_after(&repeat, 2_000);
        assert_eq!(next, Some(2_600));
        store.mark_fired(&repeat.id, 2_000, next).unwrap();
        store.mark_fired(&oneshot.id, 2_000, None).unwrap();
        assert_eq!(store.due(2_500).unwrap().len(), 0);
        assert_eq!(store.due(2_600).unwrap().len(), 1);
        // Repeating items under 5 minutes are ignored for sanity.
        let fast = NoteItem {
            repeat_interval_sec: Some(60),
            ..store.get(&repeat.id).unwrap().unwrap()
        };
        assert_eq!(next_fire_after(&fast, 1), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshot_daily_and_orphan_cleanup() {
        let dir = temp_dir("snapshot");
        let store = NoteStore::open(&dir).unwrap();
        store.create(&NewNote::default()).unwrap();
        store.snapshot_if_needed().unwrap();
        // Same day: no second snapshot.
        store.snapshot_if_needed().unwrap();
        let backups: Vec<_> = fs::read_dir(dir.join("notes_backups")).unwrap().flatten().collect();
        assert_eq!(backups.len(), 1);

        // Orphan sweep with a negative age threshold ("delete now") for the
        // test; production uses 24h so in-flight writes survive.
        let attachments = dir.join("notes_attachments");
        let stray = attachments.join("ghost.tmp-1");
        fs::write(&stray, b"x").unwrap();
        let ghost_dir = attachments.join("deadbeef");
        fs::create_dir_all(&ghost_dir).unwrap();
        store.cleanup_orphans(-1).unwrap();
        assert!(!stray.exists());
        assert!(!ghost_dir.exists());

        // open_or_isolate accepts a healthy database and keeps its data.
        drop(store);
        let store = NoteStore::open_or_isolate(&dir).unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        assert!(dir.join("notes_backups").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migration_idempotent_and_check_passes() {
        let dir = temp_dir("migrate");
        let store = NoteStore::open(&dir).unwrap();
        drop(store);
        // Opening again must not fail on CREATE TABLE IF NOT EXISTS.
        let store = NoteStore::open(&dir).unwrap();
        assert!(store.quick_check().unwrap());
        store.checkpoint().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tags_roundtrip_and_update() {
        let dir = temp_dir("tags");
        let store = NoteStore::open(&dir).unwrap();
        let item = store
            .create(&NewNote {
                kind: Some("note".into()),
                title: Some("带标签的便签".into()),
                tags: vec!["灵感".into(), "待读".into()],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(item.tags, vec!["灵感", "待读"]);
        let updated = store
            .update(
                &item.id,
                &NotePatch {
                    tags: Some(vec!["生活".into()]),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(updated.tags, vec!["生活"]);
        let linked = store
            .update(
                &item.id,
                &NotePatch {
                    source_kind: Some("group".into()),
                    source_id: Some("g1".into()),
                    source_name: Some("产品群".into()),
                    source_refs: Some(vec![source_ref("m9")]),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(linked.source_id.as_deref(), Some("g1"));
        assert_eq!(linked.source_refs.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_db_without_tags_migrates() {
        let dir = temp_dir("legacy-tags");
        // Simulate an old notes.db: create it, then drop the tags column is not
        // possible in SQLite directly, so build the old schema by hand.
        {
            let conn = Connection::open(dir.join("notes.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE items (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'note',
                    title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
                    done INTEGER NOT NULL DEFAULT 0, done_at INTEGER, pin_desktop INTEGER NOT NULL DEFAULT 0,
                    win_x INTEGER, win_y INTEGER, win_w INTEGER, win_h INTEGER,
                    source_kind TEXT, source_id TEXT, source_name TEXT,
                    source_refs TEXT NOT NULL DEFAULT '[]', remind_at INTEGER,
                    repeat_interval_sec INTEGER, next_fire_at INTEGER, last_fired_at INTEGER,
                    color TEXT NOT NULL DEFAULT 'cream', sort INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE item_images (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, file_name TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
            )
            .unwrap();
        }
        // Opening must add tags idempotently without losing data.
        let store = NoteStore::open(&dir).unwrap();
        let cols: Vec<String> = store
            .conn
            .prepare("PRAGMA table_info(items)")
            .unwrap()
            .query_map([], |r| r.get(1))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(cols.iter().any(|c| c == "tags"));
        // Reopen again: idempotent, no duplicate-column error.
        drop(store);
        let _ = NoteStore::open(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }
}
