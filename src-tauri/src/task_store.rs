//! Standalone storage for the experimental collaborative task feature.
//!
//! Deliberately isolated from both the chat `Store` and `notes.db`: its own
//! `tasks.db`, no shared migrations. Dropping this module, `tasks.rs`, the
//! frontend entry points and the two thin seams in the main app removes the
//! whole feature without touching chat history or notes. Crash safety comes
//! from WAL + `synchronous=FULL` writes.
//!
//! All six tables are created up front (idempotently) so later features only
//! add query methods and never re-run a destructive migration.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Bump whenever the schema changes. Kept in `meta` as `schema_version`.
pub const SCHEMA_VERSION: i64 = 5;

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Returns the number of days overdue for a due timestamp, or 0 if not overdue.
/// A due date is considered overdue only after it has fully passed (23:59 local
/// was folded into the timestamp at creation). `now` is injected for testing.
pub fn overdue_days(due_at: Option<i64>, now: i64) -> i64 {
    match due_at {
        Some(due) if now > due => ((now - due) / 86_400).max(1),
        _ => 0,
    }
}

fn new_id() -> String {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .expect("system random source is available");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A reference to a chat message, embedded in task/comment bodies.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceRef {
    pub message_id: String,
    pub sender: String,
    pub ts: i64,
    pub preview: String,
}

/// Role codes are stable storage values; display names live in i18n.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskRole {
    Initiator,
    Manager,
    Executor,
}

impl TaskRole {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskRole::Initiator => "initiator",
            TaskRole::Manager => "manager",
            TaskRole::Executor => "executor",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "initiator" => Some(TaskRole::Initiator),
            "manager" => Some(TaskRole::Manager),
            "executor" => Some(TaskRole::Executor),
            _ => None,
        }
    }

    /// Higher index means more permission. A user holding several roles is
    /// stored once with the highest one (roles are additive, max wins).
    pub fn rank(self) -> u8 {
        match self {
            TaskRole::Executor => 1,
            TaskRole::Manager => 2,
            TaskRole::Initiator => 3,
        }
    }
}

/// A before-due relative reminder. `offset_sec` is negative before due time.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DueReminder {
    pub offset_sec: i64,
    pub remind_to: Vec<String>,
    pub channel: String,
}

/// The task entity. `scope` of comments is stored on the comment, not here.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub title: String,
    pub body: String,
    /// Stage column id: todo | in_progress | review | done | terminated.
    pub group: String,
    pub owner_fingerprint: String,
    pub status: String,
    pub due_at: Option<i64>,
    pub due_reminders: Vec<DueReminder>,
    pub remind_at: Option<i64>,
    pub source_refs: Vec<SourceRef>,
    /// Lamport stamp of the last write to this entity.
    pub lamport: i64,
    pub created_at: i64,
    pub updated_at: i64,
    /// Per-field stamps for conflict-free merging of concurrent edits.
    /// Keys mirror task columns (`title` / `body` / `group` / `status` / `due_at`).
    pub field_lamports: std::collections::HashMap<String, FieldStamp>,
    /// Fingerprint of the designated approver (notification only).
    pub approver: String,
    /// Soft-delete tombstone. Deleted tasks stay in the database (and leave
    /// their event/comment/subtask history intact) but are hidden from the
    /// active board; the initiator may still restore them later.
    pub deleted_at: Option<i64>,
    pub deleted_by: String,
    pub delete_reason: String,
}

/// A field's last-write stamp: Lamport counter plus the writer's fingerprint.
/// Equal counters are broken by fingerprint so every replica converges.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FieldStamp {
    pub l: i64,
    pub a: String,
}

#[derive(Debug, Clone, Default)]
pub struct NewTask {
    pub title: String,
    pub body: Option<String>,
    pub group: Option<String>,
    pub owner_fingerprint: String,
    pub due_at: Option<i64>,
    pub due_reminders: Vec<DueReminder>,
    pub remind_at: Option<i64>,
    pub source_refs: Vec<SourceRef>,
}

#[derive(Debug, Clone, Default)]
pub struct TaskPatch {
    pub title: Option<String>,
    pub body: Option<String>,
    pub group: Option<String>,
    pub status: Option<String>,
    pub due_at: Option<i64>,
    pub clear_due_at: bool,
    pub due_reminders: Option<Vec<DueReminder>>,
    pub remind_at: Option<i64>,
    pub clear_remind_at: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMember {
    pub task_id: String,
    pub fingerprint: String,
    pub role: String,
}

/// An append-only sync/audit event. `signature` is required for permission
/// changes (member add/remove, ownership transfer); empty for plain fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEvent {
    pub id: String,
    pub task_id: String,
    pub lamport: i64,
    pub actor_fingerprint: String,
    pub op: String,
    pub payload: String,
    pub reason: String,
    pub before: String,
    pub after: String,
    pub signature: String,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewEvent {
    pub task_id: String,
    pub actor_fingerprint: String,
    pub op: String,
    pub payload: String,
    pub reason: Option<String>,
    pub before: Option<String>,
    pub after: Option<String>,
    pub signature: Option<String>,
}

/// One day of task activity, aggregated from `task_events` by local calendar
/// day. Drives the heatmap in the task-center board.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDay {
    /// Local calendar day, `YYYY-MM-DD`.
    pub day: String,
    /// Number of events (create, update, comment, subtask, ...) on that day.
    pub count: i64,
}

/// A task comment. `scope` is either `"task"` (visible to all members) or
/// `"subtask:<id>"` (visible only to the initiator, managers and that subtask's
/// assignee). Replies inherit the parent's scope.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskComment {
    pub id: String,
    pub task_id: String,
    pub author_fingerprint: String,
    pub body: String,
    pub scope: String,
    pub parent_id: Option<String>,
    pub reply_sender: Option<String>,
    pub reply_preview: Option<String>,
    pub source_refs: Vec<SourceRef>,
    pub edited_at: Option<i64>,
    pub lamport: i64,
    pub created_at: i64,
    /// Soft-delete tombstone: the comment row stays for audit, the UI shows
    /// "该评论已删除" instead of its body.
    pub deleted_at: Option<i64>,
    pub deleted_by: String,
    pub delete_reason: String,
}

#[derive(Debug, Clone, Default)]
pub struct NewComment {
    pub task_id: String,
    pub author_fingerprint: String,
    pub body: String,
    /// `"task"` or `"subtask:<id>"`; defaults to `"task"`.
    pub scope: Option<String>,
    pub parent_id: Option<String>,
    pub source_refs: Vec<SourceRef>,
}

/// A one-layer subtask (parent -> subtask, no nesting). Only a done checkbox,
/// not the full four-stage state machine, to keep the P2P payload light.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSubtask {
    pub id: String,
    pub parent_task_id: String,
    pub title: String,
    pub body: String,
    pub source_refs: Vec<SourceRef>,
    pub assignee_fingerprint: String,
    pub done: bool,
    pub done_at: Option<i64>,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Default)]
pub struct NewSubtask {
    pub parent_task_id: String,
    pub title: String,
    pub body: String,
    pub source_refs: Vec<SourceRef>,
    pub assignee_fingerprint: String,
}

/// A directional edge between two tasks. Only two kinds: "supplement" (B
/// follows up on a finished A) and "related". One stored row, shown both ways.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLink {
    pub id: String,
    pub task_id: String,
    pub related_task_id: String,
    pub kind: String,
    pub created_at: i64,
}

/// Fingerprints and entity ids arriving over sync are 64/32-char hex in
/// production (tests and older archives may use short labels). Whatever the
/// shape, anything persisted from a remote event must be a bounded ASCII token
/// so it can never smuggle control characters, quotes or multi-byte text into
/// reports, notifications or SQL keys.
fn is_safe_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A task snapshot carried by a remote event must describe the very task the
/// event belongs to and name a well-formed owner.
fn valid_task_snapshot(snapshot: &serde_json::Value, event_task_id: &str) -> bool {
    let id = snapshot.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let owner = snapshot
        .get("ownerFingerprint")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    id == event_task_id && is_safe_token(owner)
}

pub struct TaskStore {
    conn: Connection,
    data_dir: PathBuf,
}

impl TaskStore {
    /// Opens the task store, quarantining a corrupt tasks.db and rebuilding so
    /// a bad file disables only this feature, never the chat app.
    pub fn open_or_isolate(data_dir: &Path) -> Result<Self, String> {
        let db = data_dir.join("tasks.db");
        match Self::open(data_dir) {
            Ok(store) => {
                if store.quick_check().unwrap_or(false) {
                    Ok(store)
                } else {
                    drop(store);
                    let backup = data_dir.join(format!(
                        "tasks.corrupt-{}.db",
                        now_secs()
                    ));
                    let _ = fs::rename(&db, &backup);
                    let store = Self::open(data_dir)?;
                    crate::log_error!("tasks.db 未通过完整性检查，已隔离并重建: {}", db.display());
                    Ok(store)
                }
            }
            Err(error) => Err(error),
        }
    }

    pub fn open(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|_| "无法创建数据目录".to_owned())?;
        let conn =
            Connection::open(data_dir.join("tasks.db")).map_err(|e| format!("任务数据库打开失败: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA busy_timeout=5000;
             PRAGMA foreign_keys=ON;",
        )
        .map_err(|e| format!("任务数据库配置失败: {e}"))?;
        let mut store = Self {
            conn,
            data_dir: data_dir.to_path_buf(),
        };
        store.migrate()?;
        Ok(store)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn quick_check(&self) -> Result<bool, String> {
        let result: String = self
            .conn
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        Ok(result == "ok")
    }

    fn migrate(&mut self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    body TEXT NOT NULL DEFAULT '',
                    grp TEXT NOT NULL DEFAULT 'todo',
                    owner_fingerprint TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'active',
                    due_at INTEGER,
                    due_reminders TEXT NOT NULL DEFAULT '[]',
                    remind_at INTEGER,
                    source_refs TEXT NOT NULL DEFAULT '[]',
                    lamport INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    field_lamports TEXT NOT NULL DEFAULT '{}',
                    approver TEXT NOT NULL DEFAULT '',
                    deleted_at INTEGER,
                    deleted_by TEXT NOT NULL DEFAULT '',
                    delete_reason TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner_fingerprint);
                CREATE TABLE IF NOT EXISTS task_members (
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    fingerprint TEXT NOT NULL,
                    role TEXT NOT NULL,
                    PRIMARY KEY (task_id, fingerprint)
                );
                CREATE INDEX IF NOT EXISTS idx_members_fp ON task_members(fingerprint);
                CREATE TABLE IF NOT EXISTS task_comments (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    author_fingerprint TEXT NOT NULL,
                    body TEXT NOT NULL,
                    scope TEXT NOT NULL DEFAULT 'task',
                    parent_id TEXT,
                    reply_sender TEXT,
                    reply_preview TEXT,
                    source_refs TEXT NOT NULL DEFAULT '[]',
                    edited_at INTEGER,
                    lamport INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    deleted_at INTEGER,
                    deleted_by TEXT NOT NULL DEFAULT '',
                    delete_reason TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_comments_task ON task_comments(task_id, scope);
                CREATE TABLE IF NOT EXISTS task_subtasks (
                    id TEXT PRIMARY KEY,
                    parent_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    body TEXT NOT NULL DEFAULT '',
                    source_refs TEXT NOT NULL DEFAULT '[]',
                    assignee_fingerprint TEXT NOT NULL,
                    done INTEGER NOT NULL DEFAULT 0,
                    done_at INTEGER,
                    sort_order INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_subtasks_parent ON task_subtasks(parent_task_id);
                CREATE TABLE IF NOT EXISTS task_events (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    lamport INTEGER NOT NULL,
                    actor_fingerprint TEXT NOT NULL,
                    op TEXT NOT NULL,
                    payload TEXT NOT NULL DEFAULT '',
                    reason TEXT NOT NULL DEFAULT '',
                    before_value TEXT NOT NULL DEFAULT '',
                    after_value TEXT NOT NULL DEFAULT '',
                    signature TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, lamport);
                CREATE TABLE IF NOT EXISTS task_links (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    related_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    kind TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    UNIQUE (task_id, related_task_id)
                );
                CREATE TABLE IF NOT EXISTS task_outbox (
                    id TEXT PRIMARY KEY,
                    event_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
            )
            .map_err(|e| format!("任务建表失败: {e}"))?;
        // Idempotent additive migration for databases created before field-level
        // LWW. PRAGMA table_info guards against duplicate-column errors when a
        // migration test rolls user_version back but the column already exists.
        let has_field_lamports = {
            let mut stmt = self
                .conn
                .prepare("PRAGMA table_info(tasks)")
                .map_err(|e| format!("任务表结构读取失败: {e}"))?;
            let names: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| format!("任务表结构读取失败: {e}"))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "field_lamports")
        };
        if !has_field_lamports {
            self.conn
                .execute("ALTER TABLE tasks ADD COLUMN field_lamports TEXT NOT NULL DEFAULT '{}'", [])
                .map_err(|e| format!("任务字段时钟迁移失败: {e}"))?;
        }
        // Subtask body + source refs (v3). Both guarded by table_info so a
        // rolled-back user_version with existing columns stays idempotent.
        let has_sub_body = {
            let mut stmt = self
                .conn
                .prepare("PRAGMA table_info(task_subtasks)")
                .map_err(|e| format!("子任务表结构读取失败: {e}"))?;
            let names: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| format!("子任务表结构读取失败: {e}"))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "body")
        };
        if !has_sub_body {
            self.conn
                .execute("ALTER TABLE task_subtasks ADD COLUMN body TEXT NOT NULL DEFAULT ''", [])
                .map_err(|e| format!("子任务内容迁移失败: {e}"))?;
        }
        let has_sub_refs = {
            let mut stmt = self
                .conn
                .prepare("PRAGMA table_info(task_subtasks)")
                .map_err(|e| format!("子任务表结构读取失败: {e}"))?;
            let names: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| format!("子任务表结构读取失败: {e}"))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "source_refs")
        };
        if !has_sub_refs {
            self.conn
                .execute("ALTER TABLE task_subtasks ADD COLUMN source_refs TEXT NOT NULL DEFAULT '[]'", [])
                .map_err(|e| format!("子任务来源迁移失败: {e}"))?;
        }
        // Approver field (v4), guarded by table_info for idempotency.
        let has_approver = {
            let mut stmt = self
                .conn
                .prepare("PRAGMA table_info(tasks)")
                .map_err(|e| format!("任务表结构读取失败: {e}"))?;
            let names: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| format!("任务表结构读取失败: {e}"))?
                .filter_map(Result::ok)
                .collect();
            names.iter().any(|name| name == "approver")
        };
        if !has_approver {
            self.conn
                .execute("ALTER TABLE tasks ADD COLUMN approver TEXT NOT NULL DEFAULT ''", [])
                .map_err(|e| format!("审批人字段迁移失败: {e}"))?;
        }
        // Soft-delete tombstones (v5). Same PRAGMA guard keeps this safe when
        // a test rolls user_version back on an already-migrated database.
        for (table, column, ddl) in [
            ("tasks", "deleted_at", "ALTER TABLE tasks ADD COLUMN deleted_at INTEGER"),
            ("tasks", "deleted_by", "ALTER TABLE tasks ADD COLUMN deleted_by TEXT NOT NULL DEFAULT ''"),
            ("tasks", "delete_reason", "ALTER TABLE tasks ADD COLUMN delete_reason TEXT NOT NULL DEFAULT ''"),
            ("task_comments", "deleted_at", "ALTER TABLE task_comments ADD COLUMN deleted_at INTEGER"),
            ("task_comments", "deleted_by", "ALTER TABLE task_comments ADD COLUMN deleted_by TEXT NOT NULL DEFAULT ''"),
            ("task_comments", "delete_reason", "ALTER TABLE task_comments ADD COLUMN delete_reason TEXT NOT NULL DEFAULT ''"),
        ] {
            let mut stmt = self
                .conn
                .prepare(&format!("PRAGMA table_info({table})"))
                .map_err(|e| e.to_string())?;
            let names: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            drop(stmt);
            if !names.iter().any(|name| name == column) {
                self.conn.execute(ddl, []).map_err(|e| format!("软删除字段迁移失败: {e}"))?;
            }
        }
        // Idempotent version bump: later code may add columns guarded by
        // PRAGMA table_info; this stores the current schema level only.
        self.conn
            .execute(
                "INSERT INTO meta(key, value) VALUES('schema_version', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![SCHEMA_VERSION.to_string()],
            )
            .map_err(|e| format!("任务版本记录失败: {e}"))?;
        Ok(())
    }

    /// Monotonic Lamport clock shared by all entities in this store.
    fn next_lamport(&self) -> Result<i64, String> {
        let current: Option<i64> = self
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'lamport'", [], |row| {
                let raw: String = row.get(0)?;
                Ok(raw.parse().ok())
            })
            .optional()
            .map_err(|e| e.to_string())?
            .flatten();
        let next = current.unwrap_or(0) + 1;
        self.conn
            .execute(
                "INSERT INTO meta(key, value) VALUES('lamport', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![next.to_string()],
            )
            .map_err(|e| e.to_string())?;
        Ok(next)
    }

    fn row_to_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<Task> {
        let due_reminders: String = row.get(7)?;
        let source_refs: String = row.get(9)?;
        let field_lamports: String = row.get(13)?;
        let approver: String = row.get(14)?;
        Ok(Task {
            id: row.get(0)?,
            title: row.get(1)?,
            body: row.get(2)?,
            group: row.get(3)?,
            owner_fingerprint: row.get(4)?,
            status: row.get(5)?,
            due_at: row.get(6)?,
            due_reminders: serde_json::from_str(&due_reminders).unwrap_or_default(),
            remind_at: row.get(8)?,
            source_refs: serde_json::from_str(&source_refs).unwrap_or_default(),
            lamport: row.get(10)?,
            created_at: row.get(11)?,
            updated_at: row.get(12)?,
            field_lamports: serde_json::from_str(&field_lamports).unwrap_or_default(),
            approver,
            deleted_at: row.get(15)?,
            deleted_by: row.get(16)?,
            delete_reason: row.get(17)?,
        })
    }

    const TASK_COLS: &'static str =
        "id, title, body, grp, owner_fingerprint, status, due_at, due_reminders,
         remind_at, source_refs, lamport, created_at, updated_at, field_lamports, approver,
         deleted_at, deleted_by, delete_reason";

    pub fn create(&mut self, input: &NewTask) -> Result<Task, String> {
        if input.title.trim().is_empty() {
            return Err("任务标题不能为空".to_owned());
        }
        let id = new_id();
        let now = now_secs();
        let lamport = self.next_lamport()?;
        let due_reminders = serde_json::to_string(&input.due_reminders).map_err(|e| e.to_string())?;
        let source_refs = serde_json::to_string(&input.source_refs).map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "INSERT INTO tasks (id, title, body, grp, owner_fingerprint, status,
                    due_at, due_reminders, remind_at, source_refs, lamport, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
                params![
                    id,
                    input.title.trim(),
                    input.body.clone().unwrap_or_default(),
                    input.group.clone().unwrap_or_else(|| "todo".to_owned()),
                    input.owner_fingerprint,
                    input.due_at,
                    due_reminders,
                    input.remind_at,
                    source_refs,
                    lamport,
                    now,
                ],
            )
            .map_err(|e| format!("创建任务失败: {e}"))?;
        // The creator is always the initiator (highest role).
        self.set_member_raw(&id, &input.owner_fingerprint, TaskRole::Initiator)?;
        self.get(&id)?.ok_or_else(|| "任务创建后读取失败".to_owned())
    }

    pub fn get(&self, id: &str) -> Result<Option<Task>, String> {
        self.conn
            .query_row(
                &format!("SELECT {} FROM tasks WHERE id = ?1", Self::TASK_COLS),
                params![id],
                Self::row_to_task,
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn list(&self) -> Result<Vec<Task>, String> {
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT {} FROM tasks WHERE deleted_at IS NULL ORDER BY updated_at DESC",
                Self::TASK_COLS
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_task)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Soft-deleted tasks, shown only in the "已删除" filter so executors keep
    /// a read-only backup with the full audit trail intact.
    pub fn list_deleted(&self) -> Result<Vec<Task>, String> {
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT {} FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC",
                Self::TASK_COLS
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_task)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Tasks visible to a fingerprint: those where the person is a member.
    pub fn list_for(&self, fingerprint: &str) -> Result<Vec<Task>, String> {
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT t.{} FROM tasks t
                 JOIN task_members m ON m.task_id = t.id
                 WHERE m.fingerprint = ?1 AND t.deleted_at IS NULL
                 ORDER BY t.updated_at DESC",
                Self::TASK_COLS
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![fingerprint], |row| {
                // Prefixed columns need positional access with the same order.
                Self::row_to_task(row)
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Replace a task's source references (used when editing a task).
    pub fn set_source_refs(&mut self, id: &str, refs: &[SourceRef]) -> Result<(), String> {
        let json = serde_json::to_string(refs).map_err(|e| e.to_string())?;
        let changed = self
            .conn
            .execute(
                "UPDATE tasks SET source_refs=?2, updated_at=?3 WHERE id=?1",
                params![id, json, now_secs()],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 { return Err("任务不存在".into()); }
        Ok(())
    }

    pub fn update(&mut self, id: &str, patch: &TaskPatch, actor: &str) -> Result<Task, String> {
        let current = self.get(id)?.ok_or_else(|| "任务不存在".to_owned())?;
        let lamport = self.next_lamport()?;
        let title = patch.title.as_ref().map(|s| s.trim()).unwrap_or(&current.title);
        if title.is_empty() {
            return Err("任务标题不能为空".to_owned());
        }
        let due_at = if patch.clear_due_at {
            None
        } else {
            patch.due_at.or(current.due_at)
        };
        let remind_at = if patch.clear_remind_at {
            None
        } else {
            patch.remind_at.or(current.remind_at)
        };
        let due_reminders = patch
            .due_reminders
            .clone()
            .unwrap_or_else(|| current.due_reminders.clone());
        let due_reminders = serde_json::to_string(&due_reminders).map_err(|e| e.to_string())?;
        // Field-level Lamport stamps: locally edited fields get this write's
        // stamp; untouched fields keep theirs. This is what lets concurrent
        // offline edits to different fields merge without clobbering.
        let mut field_lamports = current.field_lamports.clone();
        let stamp = || FieldStamp { l: lamport, a: actor.to_owned() };
        if patch.title.is_some() { field_lamports.insert("title".into(), stamp()); }
        if patch.body.is_some() { field_lamports.insert("body".into(), stamp()); }
        if patch.group.is_some() { field_lamports.insert("group".into(), stamp()); }
        if patch.status.is_some() { field_lamports.insert("status".into(), stamp()); }
        if patch.due_at.is_some() || patch.clear_due_at { field_lamports.insert("due_at".into(), stamp()); }
        let field_lamports = serde_json::to_string(&field_lamports).map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "UPDATE tasks SET title=?2, body=?3, grp=?4, status=?5, due_at=?6,
                    due_reminders=?7, remind_at=?8, lamport=?9, updated_at=?10, field_lamports=?11
                 WHERE id=?1",
                params![
                    id,
                    title,
                    patch.body.clone().unwrap_or_else(|| current.body.clone()),
                    patch.group.clone().unwrap_or_else(|| current.group.clone()),
                    patch.status.clone().unwrap_or_else(|| current.status.clone()),
                    due_at,
                    due_reminders,
                    remind_at,
                    lamport,
                    now_secs(),
                    field_lamports,
                ],
            )
            .map_err(|e| format!("更新任务失败: {e}"))?;
        self.get(id)?.ok_or_else(|| "任务更新后读取失败".to_owned())
    }

    /// Legacy wrapper: tombstone with no actor/reason (used by older tests and
    /// by remote events that predate the delete payload).
    pub fn delete(&mut self, id: &str) -> Result<(), String> {
        self.soft_delete(id, "", "")
    }

    /// Soft delete: keep the row (and its whole audit trail) but hide it from
    /// active lists. Idempotent so a replayed remote event is harmless.
    pub fn soft_delete(&mut self, id: &str, actor: &str, reason: &str) -> Result<(), String> {
        let now = now_secs();
        let changed = self
            .conn
            .execute(
                "UPDATE tasks SET deleted_at=?2, deleted_by=?3, delete_reason=?4, updated_at=?5
                 WHERE id=?1 AND deleted_at IS NULL",
                params![id, now, actor, reason, now],
            )
            .map_err(|e| format!("删除任务失败: {e}"))?;
        if changed == 0 {
            let exists: Option<i64> = self
                .conn
                .query_row("SELECT deleted_at FROM tasks WHERE id=?1", params![id], |row| row.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if exists.is_none() {
                return Err("任务不存在".to_owned());
            }
        }
        Ok(())
    }

    /// Restore a tombstoned task. Only the initiator is allowed by the caller.
    pub fn restore_task(&mut self, id: &str, actor: &str) -> Result<Task, String> {
        let now = now_secs();
        let changed = self
            .conn
            .execute(
                "UPDATE tasks SET deleted_at=NULL, deleted_by='', delete_reason='', updated_at=?2
                 WHERE id=?1 AND deleted_at IS NOT NULL",
                params![id, now],
            )
            .map_err(|e| format!("恢复任务失败: {e}"))?;
        if changed == 0 {
            return Err("任务不存在或未被删除".to_owned());
        }
        let _ = actor; // caller carries the actor in the sync event, not the row
        self.get(id)?.ok_or_else(|| "任务恢复后读取失败".to_owned())
    }

    /// Authoritative task-delete gate. Only the initiator may delete; once the
    /// task has been assigned/started a reason is mandatory so the executor is
    /// not left wondering why their work disappeared.
    pub fn assert_can_delete(&self, id: &str, actor: &str, reason: Option<&str>) -> Result<Task, String> {
        let task = self.get(id)?.ok_or_else(|| "任务不存在".to_owned())?;
        if task.deleted_at.is_some() {
            return Err("任务已删除".to_owned());
        }
        if self.role_of(id, actor)?.as_deref() != Some("initiator") {
            return Err("只有发起人可以删除任务".to_owned());
        }
        let members = self.members(id)?;
        let assigned = members.len() > 1 || task.group != "todo";
        if assigned && reason.map(|r| r.trim().is_empty()).unwrap_or(true) {
            return Err("已分配或已开始的任务删除时必须填写原因".to_owned());
        }
        Ok(task)
    }

    fn set_member_raw(
        &mut self,
        task_id: &str,
        fingerprint: &str,
        role: TaskRole,
    ) -> Result<(), String> {
        let existing = self.role_of(task_id, fingerprint)?;
        let final_role = match existing {
            Some(r) if TaskRole::parse(&r).map(|p| p.rank()).unwrap_or(0) > role.rank() => r,
            _ => role.as_str().to_owned(),
        };
        self.conn
            .execute(
                "INSERT INTO task_members(task_id, fingerprint, role) VALUES(?1, ?2, ?3)
                 ON CONFLICT(task_id, fingerprint) DO UPDATE SET role = excluded.role",
                params![task_id, fingerprint, final_role],
            )
            .map_err(|e| format!("设置成员失败: {e}"))?;
        Ok(())
    }

    /// Adds a member but never downgrades an existing higher role (roles are
    /// additive, max wins). Returns the effective role.
    pub fn add_member(
        &mut self,
        task_id: &str,
        fingerprint: &str,
        role: TaskRole,
    ) -> Result<String, String> {
        self.set_member_raw(task_id, fingerprint, role)?;
        Ok(self
            .role_of(task_id, fingerprint)?
            .unwrap_or_else(|| role.as_str().to_owned()))
    }

    pub fn remove_member(&mut self, task_id: &str, fingerprint: &str) -> Result<(), String> {
        // The initiator cannot be removed: ownership must be transferred first.
        if self.role_of(task_id, fingerprint)?.as_deref() == Some("initiator") {
            return Err("发起人不能被移除，请先转移归属".to_owned());
        }
        self.conn
            .execute(
                "DELETE FROM task_members WHERE task_id=?1 AND fingerprint=?2",
                params![task_id, fingerprint],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn role_of(&self, task_id: &str, fingerprint: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row(
                "SELECT role FROM task_members WHERE task_id=?1 AND fingerprint=?2",
                params![task_id, fingerprint],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn members(&self, task_id: &str) -> Result<Vec<TaskMember>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT task_id, fingerprint, role FROM task_members WHERE task_id=?1 ORDER BY CASE role WHEN 'initiator' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, fingerprint")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id], |row| {
                Ok(TaskMember {
                    task_id: row.get(0)?,
                    fingerprint: row.get(1)?,
                    role: row.get(2)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn append_event(&mut self, input: &NewEvent) -> Result<TaskEvent, String> {
        let id = new_id();
        let lamport = self.next_lamport()?;
        let now = now_secs();
        self.conn
            .execute(
                "INSERT INTO task_events (id, task_id, lamport, actor_fingerprint, op,
                    payload, reason, before_value, after_value, signature, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    id,
                    input.task_id,
                    lamport,
                    input.actor_fingerprint,
                    input.op,
                    input.payload,
                    input.reason.clone().unwrap_or_default(),
                    input.before.clone().unwrap_or_default(),
                    input.after.clone().unwrap_or_default(),
                    input.signature.clone().unwrap_or_default(),
                    now,
                ],
            )
            .map_err(|e| format!("写入事件失败: {e}"))?;
        Ok(TaskEvent {
            id,
            task_id: input.task_id.clone(),
            lamport,
            actor_fingerprint: input.actor_fingerprint.clone(),
            op: input.op.clone(),
            payload: input.payload.clone(),
            reason: input.reason.clone().unwrap_or_default(),
            before: input.before.clone().unwrap_or_default(),
            after: input.after.clone().unwrap_or_default(),
            signature: input.signature.clone().unwrap_or_default(),
            created_at: now,
        })
    }

    /// True if an event id was already applied. Used for at-least-once delivery
    /// de-duplication: replaying the same event is a no-op.
    pub fn has_event(&self, id: &str) -> Result<bool, String> {
        self.conn
            .query_row("SELECT 1 FROM task_events WHERE id=?1", params![id], |_| Ok(()))
            .optional()
            .map(|v| v.is_some())
            .map_err(|e| e.to_string())
    }

    /// Advances the local Lamport watermark to at least `observed`.
    pub fn observe_lamport(&self, observed: i64) -> Result<(), String> {
        let current: Option<i64> = self
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'lamport'", [], |row| {
                let raw: String = row.get(0)?;
                Ok(raw.parse().ok())
            })
            .optional()
            .map_err(|e| e.to_string())?
            .flatten();
        if current.unwrap_or(0) < observed {
            self.conn
                .execute(
                    "INSERT INTO meta(key, value) VALUES('lamport', ?1)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![observed.to_string()],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Inserts a remote event verbatim (its original id and lamport preserved),
    /// idempotently. Returns false if the id already existed.
    pub fn apply_remote_event(&mut self, event: &TaskEvent) -> Result<bool, String> {
        if self.has_event(&event.id)? {
            return Ok(false);
        }
        self.conn
            .execute(
                "INSERT INTO task_events (id, task_id, lamport, actor_fingerprint, op,
                    payload, reason, before_value, after_value, signature, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    event.id,
                    event.task_id,
                    event.lamport,
                    event.actor_fingerprint,
                    event.op,
                    event.payload,
                    event.reason,
                    event.before,
                    event.after,
                    event.signature,
                    event.created_at,
                ],
            )
            .map_err(|e| format!("接入远端事件失败: {e}"))?;
        self.observe_lamport(event.lamport)?;
        Ok(true)
    }

    /// Set the designated approver (notification only, no permission gate).
    pub fn set_approver(&mut self, id: &str, approver: &str) -> Result<Task, String> {
        self.conn
            .execute("UPDATE tasks SET approver=?2, updated_at=?3 WHERE id=?1",
                params![id, approver, now_secs()])
            .map_err(|e| format!("设置审批人失败: {e}"))?;
        self.get(id)?.ok_or_else(|| "任务不存在".to_owned())
    }

    /// Replays event `op` onto the task entity using field-level LWW: a field
    /// only changes when the event's Lamport stamp is newer than the task's.
    /// Permission ops (member_add/remove, transfer) are validated by the caller
    /// before reaching here.
    /// Replay a remote event with field-level LWW. Every field is stamped with
    /// `(lamport, actor)`; an incoming field wins only when its stamp is greater
    /// (lamport first, then actor fingerprint). This lets two replicas that
    /// edited *different* fields while offline merge both edits, and makes
    /// conflicting edits to the *same* field converge deterministically.
    pub fn replay_event(&mut self, event: &TaskEvent) -> Result<(), String> {
        let payload: serde_json::Value =
            serde_json::from_str(&event.payload).unwrap_or(serde_json::Value::Null);
        match event.op.as_str() {
            "update" | "advance" | "regress" | "done" | "terminate" | "restart" => {
                let mut current = self.get(&event.task_id)?.ok_or_else(|| "任务不存在".to_owned())?;
                // Field stamps carried by the event; fall back to the event's
                // own stamp for an older sender that does not send per-field data.
                let incoming_stamps: std::collections::HashMap<String, FieldStamp> =
                    serde_json::from_value(payload.get("_fieldLamports").cloned().unwrap_or(serde_json::Value::Null))
                        .unwrap_or_default();
                let fallback = FieldStamp { l: event.lamport, a: event.actor_fingerprint.clone() };
                // Snapshot local stamps up-front so the read-only comparison does
                // not hold a borrow while we mutate `current.field_lamports`.
                let local_stamps = current.field_lamports.clone();
                let field_stamp = |name: &str| -> FieldStamp {
                    incoming_stamps.get(name).cloned().unwrap_or_else(|| fallback.clone())
                };
                let wins = |name: &str| -> bool {
                    let incoming = field_stamp(name);
                    let local = local_stamps.get(name).cloned()
                        .unwrap_or(FieldStamp { l: 0, a: String::new() });
                    (incoming.l, incoming.a.as_str()) > (local.l, local.a.as_str())
                };

                let mut changed = false;
                if let Some(v) = payload.get("title").and_then(|v| v.as_str()) {
                    if wins("title") { current.title = v.to_owned(); current.field_lamports.insert("title".into(), field_stamp("title")); changed = true; }
                }
                if let Some(v) = payload.get("body").and_then(|v| v.as_str()) {
                    if wins("body") { current.body = v.to_owned(); current.field_lamports.insert("body".into(), field_stamp("body")); changed = true; }
                }
                if let Some(v) = payload.get("group").and_then(|v| v.as_str()) {
                    if wins("group") { current.group = v.to_owned(); current.field_lamports.insert("group".into(), field_stamp("group")); changed = true; }
                }
                if let Some(v) = payload.get("status").and_then(|v| v.as_str()) {
                    if wins("status") { current.status = v.to_owned(); current.field_lamports.insert("status".into(), field_stamp("status")); changed = true; }
                }
                // The entity Lamport water-mark always advances so later events
                // are not discarded; only field *values* are gated above.
                if event.lamport > current.lamport { current.lamport = event.lamport; }
                if changed {
                    let stamps = serde_json::to_string(&current.field_lamports).map_err(|e| e.to_string())?;
                    self.conn.execute(
                        "UPDATE tasks SET title=?2, body=?3, grp=?4, status=?5, lamport=?6, field_lamports=?7, updated_at=?8 WHERE id=?1",
                        params![event.task_id, current.title, current.body, current.group, current.status, current.lamport, stamps, now_secs()],
                    ).map_err(|e| format!("重放事件失败: {e}"))?;
                } else {
                    // Even if no field changed, advance the water-mark.
                    self.conn.execute(
                        "UPDATE tasks SET lamport=?2 WHERE id=?1",
                        params![event.task_id, current.lamport],
                    ).map_err(|e| format!("重放事件失败: {e}"))?;
                }
            }
            _ => {} // create/member ops handled by their own idempotent commands
        }
        Ok(())
    }

    pub fn events(&self, task_id: &str) -> Result<Vec<TaskEvent>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, task_id, lamport, actor_fingerprint, op, payload, reason,
                    before_value, after_value, signature, created_at
                 FROM task_events WHERE task_id=?1 ORDER BY lamport ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id], |row| {
                Ok(TaskEvent {
                    id: row.get(0)?,
                    task_id: row.get(1)?,
                    lamport: row.get(2)?,
                    actor_fingerprint: row.get(3)?,
                    op: row.get(4)?,
                    payload: row.get(5)?,
                    reason: row.get(6)?,
                    before: row.get(7)?,
                    after: row.get(8)?,
                    signature: row.get(9)?,
                    created_at: row.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Aggregate all task events by local calendar day for the activity
    /// heatmap. Every op counts (including `comment_add`), matching the
    /// product definition of an "active" day.
    pub fn activity_by_day(&self, days: i64) -> Result<Vec<ActivityDay>, String> {
        let since = now_secs() - days.saturating_mul(86_400);
        let mut stmt = self
            .conn
            .prepare(
                "SELECT date(created_at, 'unixepoch', 'localtime') AS day, COUNT(*) AS cnt \
                 FROM task_events WHERE created_at >= ?1 \
                 GROUP BY day ORDER BY day ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![since], |row| {
                Ok(ActivityDay {
                    day: row.get(0)?,
                    count: row.get(1)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    // ---- Comments (FR5) --------------------------------------------------

    fn row_to_comment(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskComment> {
        let refs: String = row.get(8)?;
        Ok(TaskComment {
            id: row.get(0)?,
            task_id: row.get(1)?,
            author_fingerprint: row.get(2)?,
            body: row.get(3)?,
            scope: row.get(4)?,
            parent_id: row.get(5)?,
            reply_sender: row.get(6)?,
            reply_preview: row.get(7)?,
            source_refs: serde_json::from_str(&refs).unwrap_or_default(),
            edited_at: row.get(9)?,
            lamport: row.get(10)?,
            created_at: row.get(11)?,
            deleted_at: row.get(12)?,
            deleted_by: row.get(13)?,
            delete_reason: row.get(14)?,
        })
    }

    const COMMENT_COLS: &'static str =
        "id, task_id, author_fingerprint, body, scope, parent_id, reply_sender,
         reply_preview, source_refs, edited_at, lamport, created_at,
         deleted_at, deleted_by, delete_reason";

    pub fn add_comment(&mut self, input: &NewComment) -> Result<TaskComment, String> {
        if input.body.trim().is_empty() {
            return Err("评论内容不能为空".to_owned());
        }
        // A reply inherits its parent's scope so private threads cannot leak.
        if let Some(parent_id) = &input.parent_id {
            let parent: Option<(String, String)> = self
                .conn
                .query_row(
                    "SELECT scope, author_fingerprint FROM task_comments WHERE id=?1",
                    params![parent_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let parent_body: Option<String> = self
                .conn
                .query_row(
                    "SELECT body FROM task_comments WHERE id=?1",
                    params![parent_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if let (Some((scope, sender)), Some(body)) = (parent, parent_body) {
                let preview: String = body.chars().take(60).collect();
                return self.insert_comment(input, scope, Some(sender), Some(preview));
            }
        }
        let scope = input.scope.clone().unwrap_or_else(|| "task".to_owned());
        self.insert_comment(input, scope, None, None)
    }

    fn insert_comment(
        &mut self,
        input: &NewComment,
        scope: String,
        reply_sender: Option<String>,
        reply_preview: Option<String>,
    ) -> Result<TaskComment, String> {
        let id = new_id();
        let lamport = self.next_lamport()?;
        let now = now_secs();
        let refs = serde_json::to_string(&input.source_refs).map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "INSERT INTO task_comments (id, task_id, author_fingerprint, body, scope,
                    parent_id, reply_sender, reply_preview, source_refs, edited_at, lamport, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,?10,?11)",
                params![
                    id, input.task_id, input.author_fingerprint, input.body.trim(), scope,
                    input.parent_id, reply_sender, reply_preview, refs, lamport, now,
                ],
            )
            .map_err(|e| format!("发表评论失败: {e}"))?;
        self.get_comment(&id)?
            .ok_or_else(|| "评论写入后读取失败".to_owned())
    }

    fn get_comment(&self, id: &str) -> Result<Option<TaskComment>, String> {
        self.conn
            .query_row(
                &format!("SELECT {} FROM task_comments WHERE id=?1", Self::COMMENT_COLS),
                params![id],
                Self::row_to_comment,
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    /// Comments visible to a fingerprint. `"task"` scope is visible to all;
    /// `"subtask:<id>"` scope only to the initiator, managers, and that
    /// subtask's assignee.
    pub fn comments_for(
        &self,
        task_id: &str,
        fingerprint: &str,
    ) -> Result<Vec<TaskComment>, String> {
        let my_role = self.role_of(task_id, fingerprint)?;
        let is_leader = matches!(my_role.as_deref(), Some("initiator") | Some("manager"));
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT {} FROM task_comments WHERE task_id=?1 ORDER BY created_at ASC, lamport ASC",
                Self::COMMENT_COLS
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id], Self::row_to_comment)
            .map_err(|e| e.to_string())?;
        let mut result = Vec::new();
        for row in rows {
            let comment = row.map_err(|e| e.to_string())?;
            if comment.scope == "task" {
                result.push(comment);
                continue;
            }
            if is_leader {
                result.push(comment);
                continue;
            }
            if let Some(subtask_id) = comment.scope.strip_prefix("subtask:") {
                let assignee: Option<String> = self
                    .conn
                    .query_row(
                        "SELECT assignee_fingerprint FROM task_subtasks WHERE id=?1",
                        params![subtask_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if assignee.as_deref() == Some(fingerprint) {
                    result.push(comment);
                }
            }
        }
        Ok(result)
    }

    pub fn edit_comment(
        &mut self,
        id: &str,
        actor: &str,
        body: &str,
    ) -> Result<TaskComment, String> {
        let current = self.get_comment(id)?.ok_or_else(|| "评论不存在".to_owned())?;
        if current.author_fingerprint != actor {
            return Err("只能编辑自己的评论".to_owned());
        }
        let lamport = self.next_lamport()?;
        self.conn
            .execute(
                "UPDATE task_comments SET body=?2, edited_at=?3, lamport=?4 WHERE id=?1",
                params![id, body.trim(), now_secs(), lamport],
            )
            .map_err(|e| e.to_string())?;
        self.get_comment(id)?.ok_or_else(|| "评论更新失败".to_owned())
    }

    /// Legacy wrapper used by older tests: tombstone without a reason.
    pub fn delete_comment(&mut self, id: &str, actor: &str) -> Result<(), String> {
        self.soft_delete_comment(id, actor, "").map(|_| ())
    }

    /// Tombstone a comment. The author may always delete their own comment;
    /// the initiator may moderate others'. The row stays so every replica can
    /// render "该评论已删除" and the audit trail remains intact.
    pub fn soft_delete_comment(
        &mut self,
        id: &str,
        actor: &str,
        reason: &str,
    ) -> Result<TaskComment, String> {
        let comment = self.get_comment(id)?.ok_or_else(|| "评论不存在".to_owned())?;
        if comment.deleted_at.is_some() {
            return Ok(comment); // idempotent remote replay
        }
        if comment.author_fingerprint != actor {
            let role = self.role_of(&comment.task_id, actor)?;
            if role.as_deref() != Some("initiator") {
                return Err("只有发起人可以删除他人的评论".to_owned());
            }
        }
        let lamport = self.next_lamport()?;
        self.conn
            .execute(
                "UPDATE task_comments SET deleted_at=?2, deleted_by=?3, delete_reason=?4, lamport=?5
                 WHERE id=?1 AND deleted_at IS NULL",
                params![id, now_secs(), actor, reason, lamport],
            )
            .map_err(|e| e.to_string())?;
        self.get_comment(id)?.ok_or_else(|| "评论删除后读取失败".to_owned())
    }

    /// Apply a remote comment tombstone. The event payload carries the author
    /// so a replica that has not seen the original comment can still validate
    /// that the deleter was the author or the initiator.
    pub fn apply_remote_comment_delete(
        &mut self,
        data: &serde_json::Value,
        actor: &str,
    ) -> Result<(), String> {
        let id = data.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let task_id = data.get("taskId").and_then(|v| v.as_str()).unwrap_or("");
        let author = data.get("authorFingerprint").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() || task_id.is_empty() {
            return Ok(());
        }
        if actor != author && self.role_of(task_id, actor)?.as_deref() != Some("initiator") {
            return Err("只有评论作者或发起人可以删除评论".to_owned());
        }
        let deleted_at = data.get("deletedAt").and_then(|v| v.as_i64()).unwrap_or_else(now_secs);
        let deleted_by = data.get("deletedBy").and_then(|v| v.as_str()).unwrap_or(actor);
        let reason = data.get("deleteReason").and_then(|v| v.as_str()).unwrap_or("");
        let lamport = data.get("lamport").and_then(|v| v.as_i64()).unwrap_or(0);
        self.conn
            .execute(
                "UPDATE task_comments SET deleted_at=?2, deleted_by=?3, delete_reason=?4,
                    lamport=MAX(lamport, ?5), reply_preview=NULL
                 WHERE id=?1 AND deleted_at IS NULL",
                params![id, deleted_at, deleted_by, reason, lamport],
            )
            .map_err(|e| format!("远端评论删除失败: {e}"))?;
        Ok(())
    }

    // ---- Subtasks (FR11) -------------------------------------------------

    pub fn add_subtask(&mut self, input: &NewSubtask) -> Result<TaskSubtask, String> {
        if input.title.trim().is_empty() {
            return Err("子任务标题不能为空".to_owned());
        }
        let id = new_id();
        let order: i64 = self
            .conn
            .query_row(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM task_subtasks WHERE parent_task_id=?1",
                params![input.parent_task_id],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let refs = serde_json::to_string(&input.source_refs).unwrap_or_else(|_| "[]".to_owned());
        self.conn
            .execute(
                "INSERT INTO task_subtasks (id, parent_task_id, title, body, source_refs, assignee_fingerprint, sort_order)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![id, input.parent_task_id, input.title.trim(), input.body, refs,
                    input.assignee_fingerprint, order],
            )
            .map_err(|e| format!("添加子任务失败: {e}"))?;
        self.get_subtask(&id)?
            .ok_or_else(|| "子任务写入后读取失败".to_owned())
    }

    const SUBTASK_COLS: &'static str =
        "id, parent_task_id, title, body, source_refs, assignee_fingerprint, done, done_at, sort_order";

    fn subtask_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskSubtask> {
        let refs: String = row.get(4)?;
        let source_refs: Vec<SourceRef> = serde_json::from_str(&refs).unwrap_or_default();
        Ok(TaskSubtask {
            id: row.get(0)?,
            parent_task_id: row.get(1)?,
            title: row.get(2)?,
            body: row.get(3)?,
            source_refs,
            assignee_fingerprint: row.get(5)?,
            done: row.get::<_, i64>(6)? != 0,
            done_at: row.get(7)?,
            sort_order: row.get(8)?,
        })
    }

    fn get_subtask(&self, id: &str) -> Result<Option<TaskSubtask>, String> {
        self.conn
            .query_row(
                &format!("SELECT {} FROM task_subtasks WHERE id=?1", Self::SUBTASK_COLS),
                params![id],
                Self::subtask_from_row,
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    /// Subtasks visible to a fingerprint: all for leaders, only assigned ones
    /// for executors (per-assignee isolation from FR11).
    pub fn subtasks_for(&self, parent_task_id: &str, fingerprint: &str) -> Result<Vec<TaskSubtask>, String> {
        let role = self.role_of(parent_task_id, fingerprint)?;
        let is_leader = matches!(role.as_deref(), Some("initiator") | Some("manager"));
        let mut stmt = self
            .conn
            .prepare(&format!(
                "SELECT {} FROM task_subtasks WHERE parent_task_id=?1 ORDER BY sort_order ASC",
                Self::SUBTASK_COLS
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![parent_task_id], Self::subtask_from_row)
            .map_err(|e| e.to_string())?;
        let mut result = Vec::new();
        for row in rows {
            let sub = row.map_err(|e| e.to_string())?;
            if is_leader || sub.assignee_fingerprint == fingerprint {
                result.push(sub);
            }
        }
        Ok(result)
    }

    /// Toggles a subtask's done state. Returns the new state.
    pub fn set_subtask_done(&mut self, id: &str, done: bool) -> Result<TaskSubtask, String> {
        let done_at = if done { Some(now_secs()) } else { None };
        self.conn
            .execute(
                "UPDATE task_subtasks SET done=?2, done_at=?3 WHERE id=?1",
                params![id, if done { 1 } else { 0 }, done_at],
            )
            .map_err(|e| e.to_string())?;
        self.get_subtask(id)?.ok_or_else(|| "子任务不存在".to_owned())
    }

    /// Edit a subtask's title/body/assignee/source refs.
    pub fn update_subtask(
        &mut self,
        id: &str,
        title: &str,
        body: &str,
        assignee: &str,
        source_refs: &[SourceRef],
    ) -> Result<TaskSubtask, String> {
        if title.trim().is_empty() {
            return Err("子任务标题不能为空".to_owned());
        }
        let refs = serde_json::to_string(source_refs).unwrap_or_else(|_| "[]".to_owned());
        self.conn
            .execute(
                "UPDATE task_subtasks SET title=?2, body=?3, assignee_fingerprint=?4, source_refs=?5
                 WHERE id=?1",
                params![id, title.trim(), body, assignee, refs],
            )
            .map_err(|e| format!("更新子任务失败: {e}"))?;
        self.get_subtask(id)?.ok_or_else(|| "子任务不存在".to_owned())
    }

    pub fn remove_subtask(&mut self, id: &str) -> Result<(), String> {
        self.conn
            .execute("DELETE FROM task_subtasks WHERE id=?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Aggregate progress (done, total) across all subtasks — visible to every
    /// member even though individual subtasks are isolated.
    pub fn subtask_progress(&self, parent_task_id: &str) -> Result<(i64, i64), String> {
        let (done, total): (i64, i64) = self
            .conn
            .query_row(
                "SELECT COALESCE(SUM(done),0), COUNT(*) FROM task_subtasks WHERE parent_task_id=?1",
                params![parent_task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        Ok((done, total))
    }

    // ---- Ownership transfer (FR6) ----------------------------------------

    /// Transfers initiator ownership to another member. Only the current
    /// initiator may do this; the old initiator becomes a manager (keeps
    /// oversight) and the target is promoted to initiator. The task row's
    /// `owner_fingerprint` is updated so visibility/role resolution follows.
    pub fn transfer_ownership(
        &mut self,
        task_id: &str,
        current_initiator: &str,
        new_initiator: &str,
    ) -> Result<(), String> {
        if self.role_of(task_id, current_initiator)?.as_deref() != Some("initiator") {
            return Err("只有发起人可以转移归属".to_owned());
        }
        if current_initiator == new_initiator {
            return Err("不能转移给自己".to_owned());
        }
        if self.role_of(task_id, new_initiator)?.is_none() {
            return Err("新发起人必须是任务成员".to_owned());
        }
        // Demote old initiator to manager, promote target to initiator.
        self.conn.execute(
            "UPDATE task_members SET role='manager' WHERE task_id=?1 AND fingerprint=?2",
            params![task_id, current_initiator],
        ).map_err(|e| e.to_string())?;
        self.conn.execute(
            "UPDATE task_members SET role='initiator' WHERE task_id=?1 AND fingerprint=?2",
            params![task_id, new_initiator],
        ).map_err(|e| e.to_string())?;
        self.conn.execute(
            "UPDATE tasks SET owner_fingerprint=?2, lamport=?3, updated_at=?4 WHERE id=?1",
            params![task_id, new_initiator, self.next_lamport()?, now_secs()],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    // ---- Task links (FR13) -----------------------------------------------

    pub fn add_link(&mut self, task_id: &str, related_task_id: &str, kind: &str) -> Result<TaskLink, String> {
        if task_id == related_task_id {
            return Err("任务不能关联自己".to_owned());
        }
        if self.get(task_id)?.is_none() || self.get(related_task_id)?.is_none() {
            return Err("关联的任务不存在".to_owned());
        }
        let kind = if kind == "related" { "related" } else { "supplement" };
        let id = new_id();
        let now = now_secs();
        // Store one direction only; `links_for` shows both ways.
        self.conn
            .execute(
                "INSERT OR IGNORE INTO task_links (id, task_id, related_task_id, kind, created_at)
                 VALUES (?1,?2,?3,?4,?5)",
                params![id, task_id, related_task_id, kind, now],
            )
            .map_err(|e| format!("关联任务失败: {e}"))?;
        self.conn
            .query_row(
                "SELECT id, task_id, related_task_id, kind, created_at FROM task_links
                 WHERE task_id=?1 AND related_task_id=?2",
                params![task_id, related_task_id],
                |row| {
                    Ok(TaskLink {
                        id: row.get(0)?,
                        task_id: row.get(1)?,
                        related_task_id: row.get(2)?,
                        kind: row.get(3)?,
                        created_at: row.get(4)?,
                    })
                },
            )
            .map_err(|e| e.to_string())
    }

    /// All links involving a task, in either direction. `direction` tells the
    /// UI whether this task is the source or the target.
    pub fn links_for(&self, task_id: &str) -> Result<Vec<(TaskLink, String, String)>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT l.id, l.task_id, l.related_task_id, l.kind, l.created_at, t.title
                 FROM task_links l
                 JOIN tasks t ON t.id = CASE WHEN l.task_id=?1 THEN l.related_task_id ELSE l.task_id END
                 WHERE l.task_id=?1 OR l.related_task_id=?1
                 ORDER BY l.created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id], |row| {
                let link = TaskLink {
                    id: row.get(0)?,
                    task_id: row.get(1)?,
                    related_task_id: row.get(2)?,
                    kind: row.get(3)?,
                    created_at: row.get(4)?,
                };
                let direction = if link.task_id == task_id { "out" } else { "in" };
                Ok((link, direction.to_owned(), row.get::<_, String>(5)?))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn remove_link(&mut self, id: &str) -> Result<(), String> {
        self.conn
            .execute("DELETE FROM task_links WHERE id=?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ---- Export / import (FR8) -------------------------------------------

    /// Serialize the entire task database into a portable JSON snapshot. The
    /// format is deliberately plain JSON (not a binary SQLite copy) so it is
    /// version-tolerant and reviewable; the trust boundary is the local disk.
    pub fn export_json(&self) -> Result<String, String> {
        let tables = [
            "tasks", "task_members", "task_comments", "task_subtasks", "task_events", "task_links",
        ];
        let mut root = serde_json::Map::new();
        root.insert(
            "schemaVersion".to_owned(),
            serde_json::json!(SCHEMA_VERSION),
        );
        root.insert(
            "exportedAt".to_owned(),
            serde_json::json!(now_secs()),
        );
        for table in tables {
            let mut stmt = self
                .conn
                .prepare(&format!("SELECT * FROM {table}"))
                .map_err(|e| e.to_string())?;
            let columns: Vec<String> = (0..stmt.column_count())
                .map(|i| stmt.column_name(i).unwrap_or("").to_owned())
                .collect();
            let rows = stmt
                .query_map([], |row| {
                    let mut obj = serde_json::Map::new();
                    for (i, col) in columns.iter().enumerate() {
                        let value: rusqlite::types::ValueRef<'_> = row.get_ref(i)?;
                        let json = match value {
                            rusqlite::types::ValueRef::Null => serde_json::Value::Null,
                            rusqlite::types::ValueRef::Integer(v) => serde_json::json!(v),
                            rusqlite::types::ValueRef::Real(v) => serde_json::json!(v),
                            rusqlite::types::ValueRef::Text(v) => {
                                serde_json::json!(String::from_utf8_lossy(v))
                            }
                            rusqlite::types::ValueRef::Blob(v) => {
                                serde_json::json!(v)
                            }
                        };
                        obj.insert(col.clone(), json);
                    }
                    Ok(serde_json::Value::Object(obj))
                })
                .map_err(|e| e.to_string())?;
            let list: Vec<serde_json::Value> = rows
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            root.insert(table.to_owned(), serde_json::json!(list));
        }
        serde_json::to_string_pretty(&serde_json::Value::Object(root))
            .map_err(|e| e.to_string())
    }

    /// Import a snapshot produced by `export_json`. Idempotent: rows whose
    /// primary key already exists are skipped (INSERT OR IGNORE). Returns the
    /// number of tasks added.
    pub fn import_json(&mut self, json: &str) -> Result<usize, String> {
        let root: serde_json::Value = serde_json::from_str(json)
            .map_err(|e| format!("任务包不是有效 JSON: {e}"))?;
        let version = root.get("schemaVersion").and_then(|v| v.as_i64()).unwrap_or(0);
        if version > SCHEMA_VERSION {
            return Err(format!("任务包版本 {version} 高于当前支持的 {SCHEMA_VERSION}"));
        }
        // Order matters: parents before children (FK constraints are ON).
        let order = [
            ("tasks", "id"),
            ("task_members", "task_id"),
            ("task_comments", "id"),
            ("task_subtasks", "id"),
            ("task_events", "id"),
            ("task_links", "id"),
        ];
        let mut tasks_added = 0usize;
        self.conn
            .execute_batch("PRAGMA foreign_keys=OFF; BEGIN;")
            .map_err(|e| e.to_string())?;
        let result = (|| -> Result<(), String> {
            for (table, _key) in order {
                let rows = match root.get(table).and_then(|v| v.as_array()) {
                    Some(rows) => rows,
                    None => continue,
                };
                if rows.is_empty() {
                    continue;
                }
                // Derive column list from the first row.
                let first = rows[0].as_object().ok_or_else(|| format!("{table} 行格式错误"))?;
                let columns: Vec<&str> = first.keys().map(String::as_str).collect();
                let placeholders = (1..=columns.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "INSERT OR IGNORE INTO {table} ({}) VALUES ({})",
                    columns.join(","),
                    placeholders
                );
                for row in rows {
                    let obj = row.as_object().ok_or_else(|| format!("{table} 行格式错误"))?;
                    let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
                    let mut values: Vec<rusqlite::types::Value> = Vec::new();
                    for col in &columns {
                        let v = obj.get(*col).cloned().unwrap_or(serde_json::Value::Null);
                        values.push(match v {
                            serde_json::Value::Null => rusqlite::types::Value::Null,
                            serde_json::Value::Bool(b) => rusqlite::types::Value::Integer(b as i64),
                            serde_json::Value::Number(n) => {
                                if let Some(i) = n.as_i64() {
                                    rusqlite::types::Value::Integer(i)
                                } else {
                                    rusqlite::types::Value::Real(n.as_f64().unwrap_or(0.0))
                                }
                            }
                            serde_json::Value::String(s) => rusqlite::types::Value::Text(s),
                            other => rusqlite::types::Value::Text(other.to_string()),
                        });
                    }
                    stmt.execute(rusqlite::params_from_iter(values))
                        .map_err(|e| format!("导入 {table} 失败: {e}"))?;
                }
                if table == "tasks" {
                    tasks_added = rows.len();
                }
            }
            Ok(())
        })();
        match result {
            Ok(()) => {
                self.conn.execute_batch("COMMIT; PRAGMA foreign_keys=ON;").map_err(|e| e.to_string())?;
                Ok(tasks_added)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK; PRAGMA foreign_keys=ON;");
                Err(e)
            }
        }
    }

    /// Produce a human-readable Markdown archive of one task: final state,
    /// members, comments and the full event timeline. This is the "export the
    /// whole process" deliverable (FR10) and is rendered from the append-only
    /// event log, so no history is lost on completion.
    pub fn export_report(&self, task_id: &str) -> Result<String, String> {
        let task = self
            .get(task_id)?
            .ok_or_else(|| "任务不存在".to_owned())?;
        let mut out = String::new();
        out.push_str(&format!("# {}\n\n", task.title));
        out.push_str(&format!("- 状态分组：{}\n", task.group));
        out.push_str(&format!("- 发起人：{}\n", task.owner_fingerprint));
        if let Some(due) = task.due_at {
            out.push_str(&format!(
                "- 期限：{}\n",
                chrono::DateTime::from_timestamp(due, 0)
                    .map(|d| d.format("%Y-%m-%d %H:%M UTC").to_string())
                    .unwrap_or_else(|| due.to_string())
            ));
        }
        out.push_str(&format!(
            "- 创建：{}\n\n",
            chrono::DateTime::from_timestamp(task.created_at, 0)
                .map(|d| d.format("%Y-%m-%d %H:%M UTC").to_string())
                .unwrap_or_else(|| task.created_at.to_string())
        ));
        out.push_str("## 正文\n\n");
        out.push_str(&task.body);
        out.push_str("\n\n## 成员\n\n");
        for member in self.members(task_id)? {
            out.push_str(&format!("- {}（{}）\n", member.fingerprint, member.role));
        }
        let comments = self.comments_for(task_id, &task.owner_fingerprint)?;
        out.push_str("\n## 评论\n\n");
        if comments.is_empty() {
            out.push_str("（无评论）\n");
        } else {
            for comment in comments {
                out.push_str(&format!(
                    "- **{}**：{}（{}）\n",
                    comment.author_fingerprint,
                    comment.body,
                    chrono::DateTime::from_timestamp(comment.created_at, 0)
                        .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                        .unwrap_or_default()
                ));
            }
        }
        out.push_str("\n## 活动日志\n\n");
        for event in self.events(task_id)? {
            let when = chrono::DateTime::from_timestamp(event.created_at, 0)
                .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_default();
            out.push_str(&format!(
                "- {} · {} · {} → {}{}\n",
                when,
                event.op,
                event.before,
                event.after,
                if event.reason.is_empty() {
                    String::new()
                } else {
                    format!("（原因：{}）", event.reason)
                }
            ));
        }
        Ok(out)
    }

    /// Self-contained HTML report of a task: details, members, subtasks,
    /// comments and a chronological timeline of key events.
    pub fn export_report_html(
        &self,
        task_id: &str,
        names: &std::collections::HashMap<String, String>,
    ) -> Result<String, String> {
        fn h(s: &str) -> String {
            s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
                .replace('"', "&quot;").replace('\n', "<br>")
        }
        // Prefer the contact's display name; fall back to a short fingerprint.
        let who = |s: &str| -> String {
            if s.is_empty() { return "-".to_owned(); }
            if let Some(name) = names.get(s) {
                if !name.trim().is_empty() { return name.clone(); }
            }
            // Byte-slicing panics when the cut lands inside a multi-byte
            // character (e.g. a peer-supplied fingerprint with CJK text), so
            // truncate by characters instead.
            if s.chars().count() > 10 { s.chars().take(8).collect() } else { s.to_owned() }
        };
        let task = self.get(task_id)?.ok_or_else(|| "任务不存在".to_owned())?;
        let fmt = |ts: i64| -> String {
            chrono::DateTime::from_timestamp(ts, 0)
                .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_else(|| ts.to_string())
        };
        let mut body = String::new();
        body.push_str(&format!("<h1>{}</h1>", h(&task.title)));
        body.push_str(&format!(
            "<p class=meta>状态：{} · 发起人：{} · 创建：{}</p>",
            h(&task.group), h(&who(&task.owner_fingerprint)), fmt(task.created_at)
        ));
        if let Some(due) = task.due_at {
            body.push_str(&format!("<p class=meta>期限：{}</p>", fmt(due)));
        }
        body.push_str("<h2>正文</h2>");
        body.push_str(&format!("<div class=box>{}</div>", h(&task.body)));
        body.push_str("<h2>成员</h2><ul>");
        for m in self.members(task_id)? {
            body.push_str(&format!("<li>{}（{}）</li>", h(&who(&m.fingerprint)), h(m.role.as_str())));
        }
        body.push_str("</ul>");
        let subs = self.subtasks_for(task_id, &task.owner_fingerprint).unwrap_or_default();
        if !subs.is_empty() {
            body.push_str("<h2>子任务</h2><ul>");
            for s in subs {
                body.push_str(&format!(
                    "<li>{} [{}] · 执行人 {}</li>",
                    h(&s.title), if s.done { "已完成" } else { "未完成" }, h(&who(&s.assignee_fingerprint))
                ));
            }
            body.push_str("</ul>");
        }
        let comments = self.comments_for(task_id, &task.owner_fingerprint).unwrap_or_default();
        body.push_str("<h2>评论</h2>");
        if comments.is_empty() {
            body.push_str("<p class=meta>（无评论）</p>");
        } else {
            body.push_str("<div class=comments>");
            for c in comments {
                body.push_str(&format!(
                    "<div class=comment><span class=who>{}</span><span class=when>{}</span><div>{}</div></div>",
                    h(&who(&c.author_fingerprint)), fmt(c.created_at), h(&c.body)
                ));
            }
            body.push_str("</div>");
        }
        body.push_str("<h2>时间线</h2><div class=timeline>");
        for e in self.events(task_id)? {
            let op = crate::task_sync::op_label(&e.op);
            body.push_str(&format!(
                "<div class=node><span class=when>{}</span> <b>{}</b> · {} {}</div>",
                fmt(e.created_at), h(op), h(&who(&e.actor_fingerprint)),
                if e.reason.is_empty() { String::new() } else { format!("— {}", h(&e.reason)) }
            ));
        }
        body.push_str("</div>");
        Ok(format!(
            "<!doctype html><html lang=zh><head><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><title>{} · 任务报告</title><style>
body{{font:14px/1.6 system-ui,sans-serif;max-width:820px;margin:32px auto;padding:0 20px;color:#222}}
h1{{font-size:24px}} h2{{font-size:16px;margin-top:28px;border-bottom:1px solid #ddd;padding-bottom:6px}}
.meta,.when{{color:#888;font-size:12px}} .box{{background:#f6f6f6;padding:12px;border-radius:8px;white-space:pre-wrap}}
ul{{padding-left:20px}} .comment{{border-left:3px solid #888;padding:4px 12px;margin:8px 0}}
.who{{font-weight:600;margin-right:8px}} .timeline{{border-left:2px solid #ddd;padding-left:20px;margin-left:6px}}
.node{{position:relative;margin:12px 0}} .node:before{{content:'';position:absolute;left:-26px;top:4px;width:9px;height:9px;border-radius:50%;background:#a24;box-shadow:0 0 0 3px #fff}} .node b{{color:#a24}}
@media(prefers-color-scheme:dark){{body{{color:#ddd}} h2{{border-color:#444}} .box{{background:#2a2a2a}} .timeline{{border-color:#555}} .node:before{{box-shadow:0 0 0 3px #1e1e1e}}}}
</style></head><body>{}</body></html>",
            h(&task.title), body
        ))
    }

    // ---- Sync outbox -----------------------------------------------------

    /// Apply a fully remote event: temporarily relax foreign keys so an entity
    /// can land before its parent task arrives on a lossy/reordered channel.
    /// The store still stays internally consistent because events are idempotent.
    pub fn apply_remote_event_full(&mut self, event: &TaskEvent) -> Result<(), String> {
        if self.has_event(&event.id)? { return Ok(()); }
        self.conn.execute_batch("PRAGMA foreign_keys=OFF;").map_err(|e| e.to_string())?;
        let result = self.apply_remote_event(event).and_then(|_| {
            self.replay_event(event)?;
            self.apply_remote_entity(event)
        });
        let _ = self.conn.execute_batch("PRAGMA foreign_keys=ON;");
        result
    }

    /// Queue an event for broadcast. Idempotent by event id so a retry after a
    /// crash never duplicates delivery.
    pub fn outbox_push(&self, id: &str, event_json: &str) -> Result<(), String> {
        self.conn.execute(
            "INSERT OR IGNORE INTO task_outbox (id, event_json, created_at) VALUES (?1, ?2, ?3)",
            params![id, event_json, now_secs()],
        ).map_err(|e| format!("事件入队失败: {e}"))?;
        Ok(())
    }

    pub fn outbox_all(&self) -> Result<Vec<(String, String)>, String> {
        let mut stmt = self.conn.prepare(
            "SELECT id, event_json FROM task_outbox ORDER BY created_at ASC, id ASC"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn outbox_remove(&self, id: &str) -> Result<(), String> {
        self.conn.execute("DELETE FROM task_outbox WHERE id=?1", params![id])
            .map_err(|e| format!("事件出队失败: {e}"))?;
        Ok(())
    }

    /// Idempotently materialise an entity carried by a remote event. All writes
    /// are INSERT OR IGNORE / keyed upserts, so replaying an event is harmless.
    /// Apply a remote task tombstone. Older delete events carry no `_data`,
    /// so fall back to the event's actor and reason for those.
    fn apply_remote_task_delete(&mut self, event: &TaskEvent) -> Result<(), String> {
        let payload: serde_json::Value =
            serde_json::from_str(&event.payload).unwrap_or(serde_json::Value::Null);
        let data = payload.get("_data").cloned().unwrap_or(serde_json::Value::Null);
        let actor = data.get("deletedBy").and_then(|v| v.as_str()).unwrap_or(&event.actor_fingerprint);
        let reason = data.get("deleteReason").and_then(|v| v.as_str()).unwrap_or(&event.reason);
        self.soft_delete(&event.task_id, actor, reason)
    }

    pub fn apply_remote_entity(&mut self, event: &TaskEvent) -> Result<(), String> {
        let payload: serde_json::Value =
            serde_json::from_str(&event.payload).unwrap_or(serde_json::Value::Null);
        let Some(kind) = payload.get("_kind").and_then(|v| v.as_str()) else {
            return Ok(()); // field-only update, handled by replay_event
        };
        let data = payload.get("_data").cloned().unwrap_or(serde_json::Value::Null);
        match kind {
            "task" => {
                // The snapshot must describe this very task and carry a
                // well-formed owner; reject malformed snapshots before any
                // row (task or roster) is written.
                if !valid_task_snapshot(&data, &event.task_id) {
                    return Ok(());
                }
                let existed = self.get(&event.task_id)?.is_some();
                self.upsert_remote_task(&data)?;
                // Only a brand-new task may bring its roster. An existing
                // task's membership changes exclusively through validated
                // permission ops, so a replayed/new `create` snapshot can
                // never grant someone the initiator role on a live task.
                if existed {
                    return Ok(());
                }
                // Replicate the creator's member snapshot so recipients can act
                // on the task immediately. Keyed writes keep it idempotent.
                let members = payload.get("_members").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                for m in members {
                    let fp = m.get("fingerprint").and_then(|v| v.as_str()).unwrap_or("");
                    let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("executor");
                    if !is_safe_token(fp) { continue; }
                    let mut role = TaskRole::parse(role).unwrap_or(TaskRole::Executor);
                    // Only the event's (authenticated) actor is the creator
                    // and may hold the initiator role in this snapshot.
                    if role == TaskRole::Initiator && fp != event.actor_fingerprint {
                        role = TaskRole::Manager;
                    }
                    self.set_member_raw(&event.task_id, fp, role)?;
                }
                if !event.actor_fingerprint.is_empty() {
                    self.set_member_raw(&event.task_id, &event.actor_fingerprint, TaskRole::Initiator)?;
                }
                Ok(())
            }
            "comment" => self.upsert_remote_comment(&data, &event.actor_fingerprint, &event.task_id),
            "subtask" => self.upsert_remote_subtask(&data, &event.actor_fingerprint, &event.task_id),
            "approver" => {
                let fp = data.as_str().unwrap_or("");
                if !is_safe_token(fp) { return Ok(()); }
                self.set_approver(&event.task_id, fp).map(|_| ())
            }
            "link" => self.upsert_remote_link(&data, &event.task_id),
            "member_add" => {
                let existed = self.get(&event.task_id)?.is_some();
                // Snapshot fields are only honoured while bootstrapping a task
                // that does not exist locally yet. On an existing task they
                // are ignored: membership there changes only via the single
                // validated `member_add` op below.
                if !existed {
                    // Materialise the carried task snapshot first (idempotent), so a
                    // peer added later still has the task entity. A malformed
                    // snapshot must never seed rows under the wrong task.
                    if let Some(snapshot) = payload.get("_task").filter(|v| !v.is_null()) {
                        if !valid_task_snapshot(snapshot, &event.task_id) {
                            return Ok(());
                        }
                        self.upsert_remote_task(snapshot)?;
                    }
                    // Replicate the FULL roster carried by the event. A peer that
                    // joins via a later `member_add` has no prior create event, so
                    // this snapshot is the only way for them to learn about the
                    // initiator and every other member. Without it their roster
                    // would contain only themselves and they would reject every
                    // subsequent event from peers they cannot see. Roles stay
                    // max-wins via set_member_raw, so replay is harmless.
                    let members = payload.get("_members").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    for m in members {
                        let fp = m.get("fingerprint").and_then(|v| v.as_str()).unwrap_or("");
                        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("executor");
                        if !is_safe_token(fp) { continue; }
                        let mut role = TaskRole::parse(role).unwrap_or(TaskRole::Executor);
                        // Only the authenticated actor may be initiator.
                        if role == TaskRole::Initiator && fp != event.actor_fingerprint {
                            role = TaskRole::Manager;
                        }
                        self.set_member_raw(&event.task_id, fp, role)?;
                    }
                }
                // Keep the single-member fallback for older senders whose
                // events carry no `_members` snapshot at all.
                let fp = data.as_str().unwrap_or("");
                let role = payload.get("_role").and_then(|v| v.as_str()).unwrap_or("executor");
                if !is_safe_token(fp) { return Ok(()); }
                let mut role = TaskRole::parse(role).unwrap_or(TaskRole::Executor);
                if role == TaskRole::Initiator && fp != event.actor_fingerprint {
                    role = TaskRole::Manager;
                }
                self.set_member_raw(&event.task_id, fp, role)
            }
            "member_remove" => {
                let fp = data.as_str().unwrap_or("");
                if !is_safe_token(fp) { return Ok(()); }
                self.conn.execute(
                    "DELETE FROM task_members WHERE task_id=?1 AND fingerprint=?2",
                    params![event.task_id, fp],
                ).map_err(|e| e.to_string())?;
                Ok(())
            }
            "delete" => self.apply_remote_task_delete(event),
            "restore" => self.restore_task(&event.task_id, &event.actor_fingerprint).map(|_| ()),
            "comment_delete" => {
                let data = payload.get("_data").cloned().unwrap_or(serde_json::Value::Null);
                self.apply_remote_comment_delete(&data, &event.actor_fingerprint)
            }
            "transfer" => {
                let new_initiator = data.as_str().unwrap_or("");
                let old_initiator = payload.get("_old").and_then(|v| v.as_str()).unwrap_or("");
                if !is_safe_token(new_initiator) { return Ok(()); }
                if !old_initiator.is_empty() && !is_safe_token(old_initiator) { return Ok(()); }
                self.conn.execute(
                    "UPDATE task_members SET role='manager' WHERE task_id=?1 AND fingerprint=?2",
                    params![event.task_id, old_initiator],
                ).map_err(|e| e.to_string())?;
                self.conn.execute(
                    "INSERT INTO task_members(task_id, fingerprint, role) VALUES(?1,?2,'initiator')
                     ON CONFLICT(task_id, fingerprint) DO UPDATE SET role='initiator'",
                    params![event.task_id, new_initiator],
                ).map_err(|e| e.to_string())?;
                self.conn.execute(
                    "UPDATE tasks SET owner_fingerprint=?2 WHERE id=?1",
                    params![event.task_id, new_initiator],
                ).map_err(|e| e.to_string())?;
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn upsert_remote_task(&mut self, data: &serde_json::Value) -> Result<(), String> {
        let get_str = |k: &str| data.get(k).and_then(|v| v.as_str()).unwrap_or("").to_owned();
        let opt_fp = |k: &str| {
            let value = get_str(k);
            if is_safe_token(&value) { value } else { String::new() }
        };
        let due_reminders = data.get("dueReminders").cloned().unwrap_or(serde_json::json!([])).to_string();
        let source_refs = data.get("sourceRefs").cloned().unwrap_or(serde_json::json!([])).to_string();
        let stamps = data.get("fieldLamports").cloned().unwrap_or(serde_json::json!({})).to_string();
        self.conn.execute(
            "INSERT OR IGNORE INTO tasks (id, title, body, grp, owner_fingerprint, status, due_at,
                due_reminders, remind_at, source_refs, lamport, created_at, updated_at, field_lamports,
                approver, deleted_at, deleted_by, delete_reason)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",
            params![get_str("id"), get_str("title"), get_str("body"), get_str("group"),
                get_str("ownerFingerprint"), get_str("status"),
                data.get("dueAt").and_then(|v| v.as_i64()),
                due_reminders, data.get("remindAt").and_then(|v| v.as_i64()), source_refs,
                data.get("lamport").and_then(|v| v.as_i64()).unwrap_or(0),
                data.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0),
                data.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0), stamps,
                opt_fp("approver"),
                data.get("deletedAt").and_then(|v| v.as_i64()),
                opt_fp("deletedBy"), get_str("deleteReason")],
        ).map_err(|e| format!("远端任务落库失败: {e}"))?;
        Ok(())
    }

    fn upsert_remote_comment(
        &mut self,
        data: &serde_json::Value,
        actor: &str,
        event_task_id: &str,
    ) -> Result<(), String> {
        let get_str = |k: &str| data.get(k).and_then(|v| v.as_str()).unwrap_or("").to_owned();
        let opt_str = |k: &str| data.get(k).and_then(|v| v.as_str()).map(str::to_owned);
        let id = get_str("id");
        let task_id = get_str("taskId");
        let author = get_str("authorFingerprint");
        // A comment is authored by the authenticated peer that sent the event
        // and must belong to the task named by the event. Without these checks
        // any task member could write comments under someone else's name or
        // splice comments into a different task.
        if !is_safe_token(&id) || !is_safe_token(actor) || author != actor {
            return Ok(());
        }
        if !is_safe_token(&task_id) || task_id != event_task_id {
            return Ok(());
        }
        // Existing comments stay with their author: a member who learns a
        // comment id must never be able to rewrite its body while keeping the
        // original author's signature.
        if let Some(existing) = self.get_comment(&id)? {
            if existing.task_id != task_id || existing.author_fingerprint != actor {
                return Ok(());
            }
        }
        let refs = data.get("sourceRefs").cloned().unwrap_or(serde_json::json!([])).to_string();
        self.conn.execute(
            "INSERT INTO task_comments (id, task_id, author_fingerprint, body, scope, parent_id,
                reply_sender, reply_preview, source_refs, edited_at, lamport, created_at,
                deleted_at, deleted_by, delete_reason)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
             ON CONFLICT(id) DO UPDATE SET body=excluded.body, edited_at=excluded.edited_at,
                lamport=MAX(task_comments.lamport, excluded.lamport),
                deleted_at=COALESCE(task_comments.deleted_at, excluded.deleted_at),
                deleted_by=CASE WHEN excluded.deleted_by<>'' THEN excluded.deleted_by ELSE task_comments.deleted_by END,
                delete_reason=CASE WHEN excluded.delete_reason<>'' THEN excluded.delete_reason ELSE task_comments.delete_reason END",
            params![id, task_id, author, get_str("body"),
                get_str("scope"), opt_str("parentId"), opt_str("replySender"), opt_str("replyPreview"),
                refs, data.get("editedAt").and_then(|v| v.as_i64()),
                data.get("lamport").and_then(|v| v.as_i64()).unwrap_or(0),
                data.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0),
                data.get("deletedAt").and_then(|v| v.as_i64()),
                get_str("deletedBy"), get_str("deleteReason")],
        ).map_err(|e| format!("远端评论落库失败: {e}"))?;
        Ok(())
    }

    fn upsert_remote_subtask(
        &mut self,
        data: &serde_json::Value,
        actor: &str,
        event_task_id: &str,
    ) -> Result<(), String> {
        let get_str = |k: &str| data.get(k).and_then(|v| v.as_str()).unwrap_or("").to_owned();
        let id = get_str("id");
        let parent = get_str("parentTaskId");
        let assignee = get_str("assigneeFingerprint");
        let title = get_str("title");
        let body = get_str("body");
        if !is_safe_token(&id) || !is_safe_token(actor) {
            return Ok(());
        }
        // The subtask must belong to the task named by the event and must not
        // carry a malformed assignee fingerprint.
        if !is_safe_token(&parent) || parent != event_task_id {
            return Ok(());
        }
        if !assignee.is_empty() && !is_safe_token(&assignee) {
            return Ok(());
        }
        let role = self.role_of(event_task_id, actor)?;
        let is_leader = matches!(role.as_deref(), Some("initiator") | Some("manager"));
        let source_refs: Vec<SourceRef> = data
            .get("sourceRefs")
            .cloned()
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default();
        let done = data.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
        let done_at = data.get("doneAt").and_then(|v| v.as_i64());
        let sort_order = data.get("sortOrder").and_then(|v| v.as_i64()).unwrap_or(0);
        match self.get_subtask(&id)? {
            Some(existing) => {
                if existing.parent_task_id != event_task_id {
                    return Ok(());
                }
                if !is_leader {
                    // Executors may only tick the completion state of the
                    // subtask assigned to them; metadata changes (title, body,
                    // assignee, source refs) are leader-only, matching the UI.
                    let metadata_unchanged = existing.title == title
                        && existing.body == body
                        && existing.assignee_fingerprint == assignee
                        && existing.source_refs == source_refs;
                    if existing.assignee_fingerprint != actor || !metadata_unchanged {
                        return Ok(());
                    }
                }
            }
            None => {
                // Creating a subtask is a leader action.
                if !is_leader {
                    return Ok(());
                }
            }
        }
        let refs = serde_json::to_string(&source_refs).unwrap_or_else(|_| "[]".to_owned());
        self.conn.execute(
            "INSERT INTO task_subtasks (id, parent_task_id, title, body, source_refs, assignee_fingerprint, done, done_at, sort_order)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body,
                source_refs=excluded.source_refs, assignee_fingerprint=excluded.assignee_fingerprint,
                done=excluded.done, done_at=excluded.done_at",
            params![id, parent, title, body, refs, assignee,
                done as i64, done_at, sort_order],
        ).map_err(|e| format!("远端子任务落库失败: {e}"))?;
        Ok(())
    }

    fn upsert_remote_link(&mut self, data: &serde_json::Value, event_task_id: &str) -> Result<(), String> {
        // The remote node may not have this related task yet: foreign keys are
        // OFF during sync apply, so we store the row and let it resolve later.
        let get_str = |k: &str| data.get(k).and_then(|v| v.as_str()).unwrap_or("").to_owned();
        let id = get_str("id");
        let task_id = get_str("taskId");
        let related = get_str("relatedTaskId");
        if !is_safe_token(&id) || !is_safe_token(&related) {
            return Ok(());
        }
        if !task_id.is_empty() && task_id != event_task_id {
            return Ok(());
        }
        self.conn.execute(
            "INSERT OR IGNORE INTO task_links (id, task_id, related_task_id, kind, created_at)
             VALUES (?1,?2,?3,?4,?5)",
            params![id, event_task_id, related, get_str("kind"),
                data.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0)],
        ).map_err(|e| format!("远端关联落库失败: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qbird-tasks-test-{tag}-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn create_get_update_delete_roundtrip() {
        let dir = temp_dir("crud");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "  完成登录页原型  ".into(),
                body: Some("评审通过后开发".into()),
                owner_fingerprint: "fp-initiator".into(),
                due_at: Some(1_800_000_000),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(task.title, "完成登录页原型");
        assert_eq!(task.group, "todo");
        assert_eq!(task.due_at, Some(1_800_000_000));
        assert!(task.lamport > 0);
        // Creator is the initiator.
        assert_eq!(
            store.role_of(&task.id, "fp-initiator").unwrap().as_deref(),
            Some("initiator")
        );

        let updated = store
            .update(
                &task.id,
                &TaskPatch {
                    group: Some("in_progress".into()),
                    status: Some("active".into()),
                    ..Default::default()
                },
                "fp-initiator",
            )
            .unwrap();
        assert_eq!(updated.group, "in_progress");
        assert!(updated.lamport > task.lamport);

        store.delete(&task.id).unwrap();
        // Soft delete keeps the row and its event history for audit; only the
        // active list hides it.
        let tombstone = store.get(&task.id).unwrap().unwrap();
        assert!(tombstone.deleted_at.is_some());
        assert_eq!(store.list().unwrap().len(), 0);
        assert_eq!(store.list_deleted().unwrap().len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_task_is_initiator_only_and_needs_reason_when_assigned() {
        let dir = temp_dir("delete-gate");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "待分派".into(),
            owner_fingerprint: "fp-init".into(),
            ..Default::default()
        }).unwrap();
        assert!(store.assert_can_delete(&task.id, "fp-other", Some("x")).is_err());
        assert!(store.assert_can_delete(&task.id, "fp-init", None).is_ok());
        store.add_member(&task.id, "fp-exec", TaskRole::Executor).unwrap();
        assert!(store.assert_can_delete(&task.id, "fp-init", None).is_err());
        assert!(store.assert_can_delete(&task.id, "fp-init", Some("   ")).is_err());
        assert!(store.assert_can_delete(&task.id, "fp-init", Some("已分派，说明原因")).is_ok());
        store.soft_delete(&task.id, "fp-init", "已分派，说明原因").unwrap();
        let restored = store.restore_task(&task.id, "fp-init").unwrap();
        assert!(restored.deleted_at.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleted_comment_stays_queryable_as_a_tombstone() {
        let dir = temp_dir("comment-tombstone");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "评论测试".into(),
            owner_fingerprint: "fp-init".into(),
            ..Default::default()
        }).unwrap();
        let comment = store.add_comment(&NewComment {
            task_id: task.id.clone(),
            author_fingerprint: "fp-author".into(),
            body: "原文".into(),
            ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-author", TaskRole::Executor).unwrap();
        let tomb = store.soft_delete_comment(&comment.id, "fp-author", "手误").unwrap();
        assert!(tomb.deleted_at.is_some());
        assert_eq!(tomb.deleted_by, "fp-author");
        let visible = store.comments_for(&task.id, "fp-init").unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, comment.id);
        assert!(visible[0].deleted_at.is_some());
        assert_eq!(visible[0].body, "原文"); // kept for audit, UI shows tombstone
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn roles_are_additive_and_max_wins() {
        let dir = temp_dir("roles");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "分派任务".into(),
                owner_fingerprint: "fp-a".into(),
                ..Default::default()
            })
            .unwrap();
        // Add as executor, then promote to manager: max role wins.
        assert_eq!(
            store.add_member(&task.id, "fp-b", TaskRole::Executor).unwrap(),
            "executor"
        );
        assert_eq!(
            store.add_member(&task.id, "fp-b", TaskRole::Manager).unwrap(),
            "manager"
        );
        // Trying to downgrade back to executor must not lower the role.
        assert_eq!(
            store.add_member(&task.id, "fp-b", TaskRole::Executor).unwrap(),
            "manager"
        );
        assert_eq!(store.members(&task.id).unwrap().len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn members_are_ordered_initiator_manager_executor() {
        let dir = temp_dir("member-order");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "排序".into(),
                owner_fingerprint: "fp-init".into(),
                ..Default::default()
            })
            .unwrap();
        store.add_member(&task.id, "fp-exec", TaskRole::Executor).unwrap();
        store.add_member(&task.id, "fp-mgr", TaskRole::Manager).unwrap();
        let members = store.members(&task.id).unwrap();
        let roles: Vec<&str> = members.iter().map(|m| m.role.as_str()).collect();
        assert_eq!(roles, vec!["initiator", "manager", "executor"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn initiator_cannot_be_removed() {
        let dir = temp_dir("remove-owner");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "归属保护".into(),
                owner_fingerprint: "fp-a".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(store.remove_member(&task.id, "fp-a").is_err());
        store
            .add_member(&task.id, "fp-b", TaskRole::Executor)
            .unwrap();
        assert!(store.remove_member(&task.id, "fp-b").is_ok());
        assert!(store.role_of(&task.id, "fp-b").unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_for_filters_by_membership() {
        let dir = temp_dir("visibility");
        let mut store = TaskStore::open(&dir).unwrap();
        let t1 = store
            .create(&NewTask {
                title: "甲的任务".into(),
                owner_fingerprint: "fp-a".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .create(&NewTask {
                title: "乙的任务".into(),
                owner_fingerprint: "fp-b".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .add_member(&t1.id, "fp-c", TaskRole::Executor)
            .unwrap();
        let a_tasks = store.list_for("fp-a").unwrap();
        assert_eq!(a_tasks.len(), 1);
        assert_eq!(a_tasks[0].title, "甲的任务");
        let c_tasks = store.list_for("fp-c").unwrap();
        assert_eq!(c_tasks.len(), 1);
        let d_tasks = store.list_for("fp-d").unwrap();
        assert!(d_tasks.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn events_are_append_only_and_monotonic() {
        let dir = temp_dir("events");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "留痕".into(),
                owner_fingerprint: "fp-a".into(),
                ..Default::default()
            })
            .unwrap();
        let e1 = store
            .append_event(&NewEvent {
                task_id: task.id.clone(),
                actor_fingerprint: "fp-a".into(),
                op: "advance".into(),
                payload: "{}".into(),
                reason: Some("评审通过".into()),
                before: Some("todo".into()),
                after: Some("in_progress".into()),
                signature: None,
            })
            .unwrap();
        let e2 = store
            .append_event(&NewEvent {
                task_id: task.id.clone(),
                actor_fingerprint: "fp-a".into(),
                op: "member_add".into(),
                payload: "{}".into(),
                reason: None,
                before: None,
                after: None,
                signature: Some("signed-by-initiator".into()),
            })
            .unwrap();
        assert!(e2.lamport > e1.lamport);
        let events = store.events(&task.id).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].op, "advance");
        assert_eq!(events[0].reason, "评审通过");
        assert_eq!(events[1].signature, "signed-by-initiator");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn activity_by_day_groups_local_days_and_counts_comments() {
        let dir = temp_dir("activity-days");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "活跃度".into(),
                owner_fingerprint: "fp-a".into(),
                ..Default::default()
            })
            .unwrap();
        // create already wrote one event at "now". Insert three more with
        // explicit timestamps: two today (one is a comment) and one yesterday.
        let now = now_secs();
        let insert = |op: &str, created_at: i64, seq: i64| {
            store
                .conn
                .execute(
                    "INSERT INTO task_events \
                     (id, task_id, lamport, actor_fingerprint, op, payload, reason, \
                      before_value, after_value, signature, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, '{}', '', '', '', '', ?6)",
                    params![
                        format!("evt-test-{seq}"),
                        task.id,
                        seq,
                        "fp-a",
                        op,
                        created_at
                    ],
                )
                .unwrap();
        };
        // Note: create() itself does not append a task_events row, so the
        // three explicit inserts below are the complete event set.
        insert("advance", now, 100);
        insert("comment_add", now - 60, 101);
        insert("update", now - 86_400, 102);

        let activity = store.activity_by_day(7).unwrap();
        // Two events land on "today" (including the comment), one on the
        // previous day. Comment ops must count like any other event.
        let total: i64 = activity.iter().map(|d| d.count).sum();
        assert_eq!(total, 3);
        assert_eq!(activity.len(), 2);
        assert!(activity.windows(2).all(|w| w[0].day < w[1].day));
        assert!(activity.iter().any(|d| d.count == 2));
        assert!(activity.iter().any(|d| d.count == 1));

        // A 0-day window starts at the current second, so it still includes
        // the event stamped at `now` but excludes older ones.
        let today_only = store.activity_by_day(0).unwrap();
        let today_total: i64 = today_only.iter().map(|d| d.count).sum();
        assert!(today_total >= 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_version_is_persisted_and_reopen_is_safe() {
        let dir = temp_dir("reopen");
        {
            let store = TaskStore::open(&dir).unwrap();
            let version: String = store
                .conn
                .query_row("SELECT value FROM meta WHERE key='schema_version'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(version, SCHEMA_VERSION.to_string());
        }
        // Reopen must not fail on CREATE TABLE IF NOT EXISTS.
        let store = TaskStore::open(&dir).unwrap();
        assert!(store.list().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn comment_scope_filters_by_membership_and_role() {
        let dir = temp_dir("comment-scope");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "评论可见性".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-mgr", TaskRole::Manager).unwrap();
        store.add_member(&task.id, "fp-a", TaskRole::Executor).unwrap();
        store.add_member(&task.id, "fp-b", TaskRole::Executor).unwrap();
        // A subtask assigned to fp-a.
        let sub_id = "sub-1";
        store.conn.execute(
            "INSERT INTO task_subtasks (id, parent_task_id, title, assignee_fingerprint) VALUES(?1,?2,'子任务甲','fp-a')",
            params![sub_id, task.id],
        ).unwrap();

        // Main comment: everyone sees it.
        store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-init".into(),
            body: "主评论".into(), scope: Some("task".into()), ..Default::default()
        }).unwrap();
        // Subtask comment: only initiator/manager/fp-a.
        store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-a".into(),
            body: "子任务甲内部讨论".into(), scope: Some(format!("subtask:{sub_id}")), ..Default::default()
        }).unwrap();

        assert_eq!(store.comments_for(&task.id, "fp-init").unwrap().len(), 2);
        assert_eq!(store.comments_for(&task.id, "fp-mgr").unwrap().len(), 2);
        assert_eq!(store.comments_for(&task.id, "fp-a").unwrap().len(), 2);
        // fp-b only sees the main comment, not the subtask thread.
        let b_comments = store.comments_for(&task.id, "fp-b").unwrap();
        assert_eq!(b_comments.len(), 1);
        assert_eq!(b_comments[0].body, "主评论");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reply_inherits_parent_scope() {
        let dir = temp_dir("reply-scope");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "叠楼".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        let parent = store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-init".into(),
            body: "私密讨论".into(), scope: Some("subtask:sub-x".into()), ..Default::default()
        }).unwrap();
        let reply = store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-init".into(),
            body: "回复".into(), parent_id: Some(parent.id.clone()), ..Default::default()
        }).unwrap();
        // Reply must inherit the parent's private scope, not fall back to "task".
        assert_eq!(reply.scope, "subtask:sub-x");
        assert_eq!(reply.reply_sender.as_deref(), Some("fp-init"));
        assert_eq!(reply.reply_preview.as_deref(), Some("私密讨论"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_initiator_deletes_others_comments() {
        let dir = temp_dir("del-comment");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "删除权限".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-mgr", TaskRole::Manager).unwrap();
        store.add_member(&task.id, "fp-a", TaskRole::Executor).unwrap();
        let comment = store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-a".into(),
            body: "甲的意见".into(), ..Default::default()
        }).unwrap();
        // Manager cannot delete someone else's comment.
        assert!(store.delete_comment(&comment.id, "fp-mgr").is_err());
        // Author can delete their own.
        let own = store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-mgr".into(),
            body: "我的意见".into(), ..Default::default()
        }).unwrap();
        assert!(store.delete_comment(&own.id, "fp-mgr").is_ok());
        // Initiator can delete anyone's.
        assert!(store.delete_comment(&comment.id, "fp-init").is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn subtask_isolation_and_progress() {
        let dir = temp_dir("subtasks");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "分三项".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-a", TaskRole::Executor).unwrap();
        store.add_member(&task.id, "fp-b", TaskRole::Executor).unwrap();
        let s1 = store.add_subtask(&NewSubtask {
            parent_task_id: task.id.clone(), title: "甲的活".into(), assignee_fingerprint: "fp-a".into(),
            ..Default::default()
        }).unwrap();
        let s2 = store.add_subtask(&NewSubtask {
            parent_task_id: task.id.clone(), title: "乙的活".into(), assignee_fingerprint: "fp-b".into(),
            ..Default::default()
        }).unwrap();
        store.add_subtask(&NewSubtask {
            parent_task_id: task.id.clone(), title: "丙的活".into(), assignee_fingerprint: "fp-c".into(),
            ..Default::default()
        }).unwrap();
        // Executor sees only their own subtask.
        assert_eq!(store.subtasks_for(&task.id, "fp-a").unwrap().len(), 1);
        assert_eq!(store.subtasks_for(&task.id, "fp-a").unwrap()[0].title, "甲的活");
        // Leader sees all three.
        assert_eq!(store.subtasks_for(&task.id, "fp-init").unwrap().len(), 3);
        // Complete one: progress 1/3, visible to everyone via aggregate.
        store.set_subtask_done(&s1.id, true).unwrap();
        assert_eq!(store.subtask_progress(&task.id).unwrap(), (1, 3));
        assert!(store.get_subtask(&s1.id).unwrap().unwrap().done);
        assert!(!store.get_subtask(&s2.id).unwrap().unwrap().done);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn overdue_days_computation() {
        let due = 1_800_000_000;
        assert_eq!(overdue_days(None, due + 100_000), 0); // no due date
        assert_eq!(overdue_days(Some(due), due - 10), 0); // before due
        assert_eq!(overdue_days(Some(due), due + 10), 1); // just past, min 1 day
        assert_eq!(overdue_days(Some(due), due + 2 * 86_400), 2);
        assert_eq!(overdue_days(Some(due), due + 3 * 86_400 + 100), 3);
    }

    #[test]
    fn links_are_bidirectional_and_reject_self() {
        let dir = temp_dir("links");
        let mut store = TaskStore::open(&dir).unwrap();
        let a = store.create(&NewTask {
            title: "A 已完成".into(), owner_fingerprint: "fp-a".into(), ..Default::default()
        }).unwrap();
        let b = store.create(&NewTask {
            title: "B 补充".into(), owner_fingerprint: "fp-a".into(), ..Default::default()
        }).unwrap();
        assert!(store.add_link(&a.id, &a.id, "supplement").is_err()); // self
        store.add_link(&b.id, &a.id, "supplement").unwrap();
        // From B: one outgoing link to A.
        let from_b = store.links_for(&b.id).unwrap();
        assert_eq!(from_b.len(), 1);
        assert_eq!(from_b[0].1, "out");
        assert_eq!(from_b[0].2, "A 已完成");
        // From A: same single edge, seen as incoming.
        let from_a = store.links_for(&a.id).unwrap();
        assert_eq!(from_a.len(), 1);
        assert_eq!(from_a[0].1, "in");
        assert_eq!(from_a[0].2, "B 补充");
        // Adding again is idempotent (one row).
        store.add_link(&b.id, &a.id, "supplement").unwrap();
        assert_eq!(store.links_for(&b.id).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_import_roundtrip_is_lossless_and_idempotent() {
        let dir1 = temp_dir("export");
        let dir2 = temp_dir("import");
        let mut a = TaskStore::open(&dir1).unwrap();
        let t = a.create(&NewTask {
            title: "要备份的任务".into(), body: Some("正文".into()), owner_fingerprint: "fp-a".into(),
            ..Default::default()
        }).unwrap();
        a.add_member(&t.id, "fp-b", TaskRole::Executor).unwrap();
        a.add_comment(&NewComment {
            task_id: t.id.clone(), author_fingerprint: "fp-b".into(), body: "一条评论".into(),
            ..Default::default()
        }).unwrap();
        a.add_subtask(&NewSubtask {
            parent_task_id: t.id.clone(), title: "子项".into(), assignee_fingerprint: "fp-b".into(),
            ..Default::default()
        }).unwrap();
        a.append_event(&NewEvent {
            task_id: t.id.clone(), actor_fingerprint: "fp-a".into(), op: "advance".into(),
            payload: "{}".into(), reason: Some("测试".into()), before: None, after: None, signature: None,
        }).unwrap();
        let snapshot = a.export_json().unwrap();
        assert!(snapshot.contains("要备份的任务"));

        let mut b = TaskStore::open(&dir2).unwrap();
        let added = b.import_json(&snapshot).unwrap();
        assert_eq!(added, 1);
        assert_eq!(b.list().unwrap().len(), 1);
        assert_eq!(b.members(&t.id).unwrap().len(), 2);
        assert_eq!(b.comments_for(&t.id, "fp-a").unwrap().len(), 1);
        assert_eq!(b.subtasks_for(&t.id, "fp-a").unwrap().len(), 1);
        assert_eq!(b.events(&t.id).unwrap().len(), 1); // the manually appended advance event
        // Importing twice must not duplicate anything.
        b.import_json(&snapshot).unwrap();
        assert_eq!(b.list().unwrap().len(), 1);
        assert_eq!(b.events(&t.id).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&dir1);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn import_rejects_future_version() {
        let dir = temp_dir("bad-version");
        let mut store = TaskStore::open(&dir).unwrap();
        let bad = r#"{"schemaVersion":999,"tasks":[]}"#;
        assert!(store.import_json(bad).is_err());
        assert!(store.import_json("not json").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn report_contains_full_timeline() {
        let dir = temp_dir("report");
        let mut store = TaskStore::open(&dir).unwrap();
        let t = store.create(&NewTask {
            title: "归档报告任务".into(), owner_fingerprint: "fp-a".into(), ..Default::default()
        }).unwrap();
        store.add_comment(&NewComment {
            task_id: t.id.clone(), author_fingerprint: "fp-b".into(),
            body: "报告里的评论".into(), scope: Some("task".into()), ..Default::default()
        }).unwrap();
        store.append_event(&NewEvent {
            task_id: t.id.clone(), actor_fingerprint: "fp-a".into(), op: "advance".into(),
            payload: "{}".into(), reason: Some("评审通过".into()),
            before: Some("todo".into()), after: Some("review".into()), signature: None,
        }).unwrap();
        // Need the member for comments_for to show it under the initiator view.
        store.add_member(&t.id, "fp-b", TaskRole::Executor).unwrap();
        let report = store.export_report(&t.id).unwrap();
        assert!(report.contains("# 归档报告任务"));
        assert!(report.contains("报告里的评论"));
        assert!(report.contains("advance"));
        assert!(report.contains("评审通过"));
        assert!(report.contains("## 活动日志"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ownership_transfer_promotes_and_demotes() {
        let dir = temp_dir("transfer");
        let mut store = TaskStore::open(&dir).unwrap();
        let t = store.create(&NewTask {
            title: "转移归属".into(), owner_fingerprint: "fp-old".into(), ..Default::default()
        }).unwrap();
        store.add_member(&t.id, "fp-new", TaskRole::Manager).unwrap();
        // Non-initiator cannot transfer.
        assert!(store.transfer_ownership(&t.id, "fp-new", "fp-old").is_err());
        // Initiator transfers to a member.
        store.transfer_ownership(&t.id, "fp-old", "fp-new").unwrap();
        assert_eq!(store.role_of(&t.id, "fp-new").unwrap().as_deref(), Some("initiator"));
        assert_eq!(store.role_of(&t.id, "fp-old").unwrap().as_deref(), Some("manager"));
        assert_eq!(store.get(&t.id).unwrap().unwrap().owner_fingerprint, "fp-new");
        // Cannot transfer to a non-member.
        assert!(store.transfer_ownership(&t.id, "fp-new", "fp-x").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn outbox_is_durable_and_idempotent() {
        let dir = temp_dir("outbox");
        {
            let store = TaskStore::open(&dir).unwrap();
            store.outbox_push("evt-1", r#"{"op":"update"}"#).unwrap();
            // Re-pushing the same id is a no-op (crash-safe retry).
            store.outbox_push("evt-1", r#"{"op":"update"}"#).unwrap();
            store.outbox_push("evt-2", r#"{"op":"comment_add"}"#).unwrap();
            assert_eq!(store.outbox_all().unwrap().len(), 2);
        }
        // Reopen: queued events survive a restart (offline peer scenario).
        {
            let store = TaskStore::open(&dir).unwrap();
            assert_eq!(store.outbox_all().unwrap().len(), 2);
            store.outbox_remove("evt-1").unwrap();
            assert_eq!(store.outbox_all().unwrap().len(), 1);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_comment_lands_without_parent_task_first() {
        // Foreign keys are relaxed during sync apply, so a comment can land
        // before its task; replaying the same event twice stays idempotent.
        let dir = temp_dir("remote-comment");
        let mut store = TaskStore::open(&dir).unwrap();
        let evt = TaskEvent {
            id: "c-evt".into(), task_id: "task-not-yet".into(), lamport: 1,
            actor_fingerprint: "fp-a".into(), op: "comment_add".into(),
            payload: serde_json::json!({
                "_kind": "comment",
                "_data": { "id": "c1", "taskId": "task-not-yet", "authorFingerprint": "fp-a",
                    "body": "hello", "scope": "task", "createdAt": 1, "lamport": 1 },
            }).to_string(),
            reason: String::new(), before: String::new(), after: String::new(),
            signature: String::new(), created_at: 1,
        };
        store.apply_remote_event_full(&evt).unwrap();
        store.apply_remote_event_full(&evt).unwrap(); // idempotent
        let comments = store.comments_for("task-not-yet", "fp-a").unwrap();
        assert_eq!(comments.len(), 1);
        assert_eq!(comments[0].body, "hello");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn html_report_is_self_contained_with_timeline() {
        let dir = temp_dir("html-report");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "报告测试任务".into(), body: Some("正文内容".into()),
            owner_fingerprint: "fp-a".into(), ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-a", TaskRole::Initiator).unwrap();
        store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-a".into(),
            body: "评论内容".into(), scope: Some("task".into()),
            parent_id: None, source_refs: vec![],
        }).unwrap();
        let html = store.export_report_html(&task.id, &std::collections::HashMap::new()).unwrap();
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.contains("报告测试任务"));
        assert!(html.contains("评论内容"));
        assert!(html.contains("时间线"));
        assert!(html.contains("class=timeline"));
        assert!(html.contains("<style>"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn html_report_truncates_non_ascii_fingerprints_without_panicking() {
        // Regression: the short-fingerprint fallback byte-sliced `s[..8]`,
        // which panicked on a multi-byte character and poisoned the task
        // store lock. A remote event could plant such a fingerprint.
        let dir = temp_dir("report-non-ascii");
        let mut store = TaskStore::open(&dir).unwrap();
        let owner = "张三李四王五"; // 6 chars, 18 bytes; byte 8 is not a boundary
        let task = store.create(&NewTask {
            title: "报告边界".into(), owner_fingerprint: owner.into(), ..Default::default()
        }).unwrap();
        let member = "成员甲乙丙丁戊己庚辛壬癸";
        store.add_member(&task.id, member, TaskRole::Executor).unwrap();
        store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: member.into(),
            body: "评论".into(), scope: Some("task".into()), ..Default::default()
        }).unwrap();
        store.add_subtask(&NewSubtask {
            parent_task_id: task.id.clone(), title: "子项".into(),
            assignee_fingerprint: member.into(), ..Default::default()
        }).unwrap();
        store.append_event(&NewEvent {
            task_id: task.id.clone(), actor_fingerprint: owner.into(), op: "advance".into(),
            payload: "{}".into(), reason: None, before: Some("todo".into()),
            after: Some("in_progress".into()), signature: None,
        }).unwrap();
        let html = store.export_report_html(&task.id, &std::collections::HashMap::new()).unwrap();
        assert!(html.contains("张三李四王五"), "short fingerprints are kept whole");
        assert!(html.contains("成员甲乙丙丁戊己"), "longer fingerprints truncate on char boundaries");
        assert!(!html.contains("成员甲乙丙丁戊己庚辛壬癸"), "truncated fingerprints drop the tail");
        // The store is still usable afterwards (no poisoned mutex in the caller).
        assert!(store.get(&task.id).unwrap().is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn approver_round_trips_and_survives_reopen() {
        let dir = temp_dir("approver");
        {
            let mut store = TaskStore::open(&dir).unwrap();
            let task = store.create(&NewTask {
                title: "审批人测试".into(), owner_fingerprint: "fp-a".into(), ..Default::default()
            }).unwrap();
            assert_eq!(task.approver, "");
            let updated = store.set_approver(&task.id, "fp-b").unwrap();
            assert_eq!(updated.approver, "fp-b");
        }
        // Reopen to prove it is persisted, not just in-memory.
        let store = TaskStore::open(&dir).unwrap();
        let task = store.get(&store.list().unwrap()[0].id).unwrap().unwrap();
        assert_eq!(task.approver, "fp-b");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn member_add_snapshot_rebuilds_full_roster_on_joining_peer() {
        // Regression: a peer added to an existing task only ever receives the
        // `member_add` event (they never saw the original `create`). The event
        // must carry the entire roster, otherwise the joining peer's local
        // member table contains only themselves — hiding the initiator and
        // causing every later event from peers to be rejected.
        let dir = temp_dir("member-add-roster");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "协作任务".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-mgr", TaskRole::Manager).unwrap();
        store.add_member(&task.id, "fp-exec", TaskRole::Executor).unwrap();

        // Simulate the event produced by v1_tasks_add_member: full roster in
        // `_members`, applied on a fresh replica that has no task yet.
        let roster: Vec<serde_json::Value> = store.members(&task.id).unwrap().iter()
            .map(|m| serde_json::json!({ "fingerprint": m.fingerprint, "role": m.role }))
            .collect();
        let snapshot = store.get(&task.id).unwrap().unwrap();
        let evt = TaskEvent {
            id: "ma-evt".into(), task_id: task.id.clone(), lamport: 5,
            actor_fingerprint: "fp-init".into(), op: "member_add".into(),
            payload: serde_json::json!({
                "_kind": "member_add", "_data": "fp-exec", "_role": "executor",
                "_task": snapshot, "_members": roster,
            }).to_string(),
            reason: String::new(), before: String::new(), after: String::new(),
            signature: "owner-signed".into(), created_at: 1,
        };

        // Fresh peer with no task entity at all.
        let fresh_dir = temp_dir("member-add-roster-fresh");
        let mut fresh = TaskStore::open(&fresh_dir).unwrap();
        fresh.apply_remote_event_full(&evt).unwrap();
        let members = fresh.members(&task.id).unwrap();
        assert_eq!(members.len(), 3, "joining peer must learn the FULL roster");
        assert!(members.iter().any(|m| m.fingerprint == "fp-init" && m.role == "initiator"));
        assert!(members.iter().any(|m| m.fingerprint == "fp-mgr" && m.role == "manager"));
        assert!(members.iter().any(|m| m.fingerprint == "fp-exec" && m.role == "executor"));
        // The initiator is now visible locally, so their later comment event
        // passes the recipient membership check (the root cause of comment
        // and reply events being dropped).
        assert_eq!(fresh.role_of(&task.id, "fp-init").unwrap().as_deref(), Some("initiator"));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&fresh_dir);
    }

    fn remote_event(
        id: &str,
        task_id: &str,
        actor: &str,
        op: &str,
        payload: serde_json::Value,
    ) -> TaskEvent {
        TaskEvent {
            id: id.into(),
            task_id: task_id.into(),
            lamport: 50,
            actor_fingerprint: actor.into(),
            op: op.into(),
            payload: payload.to_string(),
            reason: String::new(),
            before: String::new(),
            after: String::new(),
            signature: String::new(),
            created_at: 1,
        }
    }

    #[test]
    fn remote_comment_must_be_authored_by_actor_and_keeps_its_author() {
        // Regression: remote `_kind:"comment"` upserts trusted `_data`'s
        // `authorFingerprint`, so a member could plant comments under a
        // victim's name or overwrite the victim's comment body while keeping
        // the original signature.
        let dir = temp_dir("remote-comment-author");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "评论归属".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-victim", TaskRole::Executor).unwrap();
        store.add_member(&task.id, "fp-mallory", TaskRole::Executor).unwrap();
        store.add_comment(&NewComment {
            task_id: task.id.clone(), author_fingerprint: "fp-victim".into(),
            body: "原文".into(), scope: Some("task".into()), ..Default::default()
        }).unwrap();
        let victim = store.comments_for(&task.id, "fp-init").unwrap().remove(0);
        assert_eq!(victim.author_fingerprint, "fp-victim");

        // 1. Mallory rewrites the victim's comment using the victim's id and
        //    claimed author fingerprint.
        let mut edited = serde_json::to_value(&victim).unwrap();
        edited["body"] = serde_json::json!("被篡改");
        edited["lamport"] = serde_json::json!(60);
        store.apply_remote_event_full(&remote_event(
            "evt-hijack-edit", &task.id, "fp-mallory", "comment_edit",
            serde_json::json!({ "_kind": "comment", "_data": edited }),
        )).unwrap();
        let after_edit = store.comments_for(&task.id, "fp-init").unwrap();
        assert_eq!(after_edit.len(), 1);
        assert_eq!(after_edit[0].body, "原文");
        assert_eq!(after_edit[0].author_fingerprint, "fp-victim");

        // 2. Mallory plants a brand-new comment attributed to the victim.
        store.apply_remote_event_full(&remote_event(
            "evt-forged-new", &task.id, "fp-mallory", "comment_add",
            serde_json::json!({ "_kind": "comment", "_data": {
                "id": "c-forged", "taskId": task.id, "authorFingerprint": "fp-victim",
                "body": "冒充他人", "scope": "task", "lamport": 61, "createdAt": 1,
            }}),
        )).unwrap();
        let after_forge = store.comments_for(&task.id, "fp-init").unwrap();
        assert_eq!(after_forge.len(), 1);
        assert!(after_forge.iter().all(|c| c.id != "c-forged"));

        // 3. A comment whose taskId differs from the event's task is dropped.
        store.apply_remote_event_full(&remote_event(
            "evt-cross-task", &task.id, "fp-victim", "comment_add",
            serde_json::json!({ "_kind": "comment", "_data": {
                "id": "c-cross", "taskId": "other-task", "authorFingerprint": "fp-victim",
                "body": "串任务", "scope": "task", "lamport": 62, "createdAt": 1,
            }}),
        )).unwrap();
        assert!(store.get_comment("c-cross").unwrap().is_none());

        // 4. The real author can still edit their own comment.
        let mut own = serde_json::to_value(&victim).unwrap();
        own["body"] = serde_json::json!("作者改过");
        own["lamport"] = serde_json::json!(63);
        store.apply_remote_event_full(&remote_event(
            "evt-author-edit", &task.id, "fp-victim", "comment_edit",
            serde_json::json!({ "_kind": "comment", "_data": own }),
        )).unwrap();
        assert_eq!(store.get_comment(&victim.id).unwrap().unwrap().body, "作者改过");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_subtask_edits_are_role_gated_and_scoped_to_their_task() {
        // Regression: any member could send a `_kind:"subtask"` event to
        // rewrite another member's subtask or attach one to a different task.
        let dir = temp_dir("remote-subtask-role");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "子任务权限".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-mgr", TaskRole::Manager).unwrap();
        store.add_member(&task.id, "fp-exec", TaskRole::Executor).unwrap();
        store.add_member(&task.id, "fp-other", TaskRole::Executor).unwrap();
        let sub = store.add_subtask(&NewSubtask {
            parent_task_id: task.id.clone(), title: "子项".into(),
            assignee_fingerprint: "fp-exec".into(), ..Default::default()
        }).unwrap();

        // Another executor cannot rewrite the title or steal the assignment.
        let mut evil = serde_json::to_value(&sub).unwrap();
        evil["title"] = serde_json::json!("被改标题");
        evil["assigneeFingerprint"] = serde_json::json!("fp-other");
        store.apply_remote_event_full(&remote_event(
            "evt-sub-evil", &task.id, "fp-other", "subtask_edit",
            serde_json::json!({ "_kind": "subtask", "_data": evil }),
        )).unwrap();
        let unchanged = store.get_subtask(&sub.id).unwrap().unwrap();
        assert_eq!(unchanged.title, "子项");
        assert_eq!(unchanged.assignee_fingerprint, "fp-exec");

        // The assignee may tick their own subtask done.
        let mut toggle = serde_json::to_value(&sub).unwrap();
        toggle["done"] = serde_json::json!(true);
        toggle["doneAt"] = serde_json::json!(123);
        store.apply_remote_event_full(&remote_event(
            "evt-sub-done", &task.id, "fp-exec", "subtask_done",
            serde_json::json!({ "_kind": "subtask", "_data": toggle }),
        )).unwrap();
        assert!(store.get_subtask(&sub.id).unwrap().unwrap().done);

        // An executor cannot create new subtasks.
        store.apply_remote_event_full(&remote_event(
            "evt-sub-inject", &task.id, "fp-exec", "subtask_add",
            serde_json::json!({ "_kind": "subtask", "_data": {
                "id": "sub-injected", "parentTaskId": task.id, "title": "自造",
                "body": "", "sourceRefs": [], "assigneeFingerprint": "fp-exec",
                "done": false, "doneAt": null, "sortOrder": 9,
            }}),
        )).unwrap();
        assert!(store.get_subtask("sub-injected").unwrap().is_none());

        // A manager may edit the subtask metadata.
        let current = store.get_subtask(&sub.id).unwrap().unwrap();
        let mut managed = serde_json::to_value(&current).unwrap();
        managed["title"] = serde_json::json!("经理改过");
        store.apply_remote_event_full(&remote_event(
            "evt-sub-mgr", &task.id, "fp-mgr", "subtask_edit",
            serde_json::json!({ "_kind": "subtask", "_data": managed }),
        )).unwrap();
        assert_eq!(store.get_subtask(&sub.id).unwrap().unwrap().title, "经理改过");

        // A subtask carrying a foreign parentTaskId is never stored.
        store.apply_remote_event_full(&remote_event(
            "evt-sub-foreign", &task.id, "fp-init", "subtask_add",
            serde_json::json!({ "_kind": "subtask", "_data": {
                "id": "sub-foreign", "parentTaskId": "other-task", "title": "串任务",
                "body": "", "sourceRefs": [], "assigneeFingerprint": "fp-init",
                "done": false, "doneAt": null, "sortOrder": 0,
            }}),
        )).unwrap();
        assert!(store.get_subtask("sub-foreign").unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_task_snapshot_rejects_malformed_ids_and_fingerprints() {
        // Regression: snapshot ids/owner/member fingerprints were trusted
        // verbatim, letting a peer plant rows under another task id or store
        // arbitrary text as fingerprints.
        let dir = temp_dir("remote-snapshot-validate");
        let mut store = TaskStore::open(&dir).unwrap();

        // Invalid owner fingerprint: no task and no orphan roster rows.
        store.apply_remote_event_full(&remote_event(
            "evt-bad-owner", "task-bad", "fp-owner", "create",
            serde_json::json!({ "_kind": "task", "_data": {
                "id": "task-bad", "title": "坏任务", "ownerFingerprint": "fp-owner\n",
                "status": "todo", "lamport": 1,
            }, "_members": [{ "fingerprint": "fp-owner", "role": "initiator" }] }),
        )).unwrap();
        assert!(store.get("task-bad").unwrap().is_none());
        assert!(store.members("task-bad").unwrap().is_empty());

        // Snapshot id does not match the event's task id: ignored.
        store.apply_remote_event_full(&remote_event(
            "evt-mismatch", "task-wanted", "fp-owner", "create",
            serde_json::json!({ "_kind": "task", "_data": {
                "id": "task-other", "title": "错位任务", "ownerFingerprint": "fp-owner",
                "status": "todo", "lamport": 1,
            }, "_members": [{ "fingerprint": "fp-owner", "role": "initiator" }] }),
        )).unwrap();
        assert!(store.get("task-wanted").unwrap().is_none());
        assert!(store.get("task-other").unwrap().is_none());

        // Malformed member fingerprints are skipped, valid ones still land.
        store.apply_remote_event_full(&remote_event(
            "evt-mixed-members", "task-good", "fp-owner", "create",
            serde_json::json!({ "_kind": "task", "_data": {
                "id": "task-good", "title": "正常任务", "ownerFingerprint": "fp-owner",
                "status": "todo", "lamport": 1,
            }, "_members": [
                { "fingerprint": "fp-owner", "role": "initiator" },
                { "fingerprint": "坏 指纹", "role": "executor" },
                { "fingerprint": "fp-ok", "role": "executor" },
            ] }),
        )).unwrap();
        let members = store.members("task-good").unwrap();
        assert!(members.iter().any(|m| m.fingerprint == "fp-owner" && m.role == "initiator"));
        assert!(members.iter().any(|m| m.fingerprint == "fp-ok" && m.role == "executor"));
        assert!(!members.iter().any(|m| m.fingerprint == "坏 指纹"));
        let _ = fs::remove_dir_all(&dir);
    }
}
