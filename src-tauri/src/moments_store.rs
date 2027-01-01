//! Standalone storage for the experimental friend-circle (moments) feature.
//!
//! Like `notes.db` and `tasks.db`, this is a separate database with no schema
//! coupling to the chat `Store`. The author is the single source of truth:
//! only the author's machine writes posts, images, likes and comments to this
//! database. Other peers keep a volatile, in-memory snapshot obtained over the
//! authenticated P2P channel and never persist someone else's moments.
//!
//! WAL + synchronous=FULL keeps local writes crash safe. A corrupt database is
//! quarantined so the chat app keeps running.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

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

/// Visibility values are stable strings; the UI owns their display text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Public,
    Friends,
    Groups,
    Specified,
    Private,
}

impl Visibility {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Friends => "friends",
            Self::Groups => "groups",
            Self::Specified => "specified",
            Self::Private => "private",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "public" => Self::Public,
            "friends" => Self::Friends,
            "groups" => Self::Groups,
            "specified" => Self::Specified,
            _ => Self::Private,
        }
    }
}

/// One image in a post. `thumb` is a bounded data URL carried in snapshots;
/// the full-size image is kept in `moments_attachments/<post_id>/` locally.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostImage {
    pub id: String,
    pub position: i32,
    pub name: String,
    pub sha256: String,
    pub thumb: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MomentLike {
    pub actor: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MomentComment {
    pub id: String,
    pub actor: String,
    pub body: String,
    /// Fingerprint of the comment this one replies to; empty for a top-level
    /// comment. `default` keeps archives from older versions importable.
    #[serde(default)]
    pub reply_to: String,
    pub created_at: i64,
    /// Soft-delete marker. A deleted comment stays as a tombstone so replies
    /// can still resolve their target and show "该评论已被删除".
    #[serde(default)]
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MomentPost {
    pub id: String,
    pub author: String,
    pub text: String,
    pub visibility: String,
    pub groups: Vec<String>,
    pub allowed: Vec<String>,
    pub images: Vec<PostImage>,
    pub likes: Vec<MomentLike>,
    pub comments: Vec<MomentComment>,
    pub created_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
}

/// Input for one image in a newly composed post. `thumb` is a compressed data
/// URL carried in P2P snapshots; `data_url` is the original image as a data URL
/// (decoded here so a 12 MB photo never crosses IPC as a huge number array).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageInput {
    pub name: String,
    pub thumb: String,
    pub data_url: String,
}

impl ImageInput {
    /// Decodes the base64 payload after an optional `data:<mime>;base64,` prefix.
    pub fn decode(&self) -> Result<Vec<u8>, String> {
        let payload = self
            .data_url
            .split_once(',')
            .map(|(_, rest)| rest)
            .unwrap_or(&self.data_url)
            .trim();
        crate::base64::decode(payload).ok_or_else(|| invalid("图片数据格式无效"))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewMoment {
    pub text: String,
    pub visibility: String,
    pub groups: Vec<String>,
    pub allowed: Vec<String>,
    pub images: Vec<ImageInput>,
}

pub const MAX_IMAGES: usize = 9;
pub const MAX_TEXT: usize = 2000;
pub const MAX_THUMB_BYTES: usize = 24 * 1024;
pub const MAX_IMAGE_BYTES: usize = 12 * 1024 * 1024;

fn invalid(reason: &str) -> String {
    reason.to_owned()
}

/// Attachment/folder ids are generated locally as 32 lowercase hex chars.
/// Anything that could act as a path component (`..`, separators, drive
/// letters, NUL) is rejected before it ever reaches the filesystem.
pub(crate) fn is_safe_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub struct MomentsStore {
    conn: Connection,
    data_dir: PathBuf,
}

impl MomentsStore {
    pub fn open_or_isolate(data_dir: &Path) -> Result<Self, String> {
        let db = data_dir.join("moments.db");
        match Self::open(data_dir) {
            Ok(store) => {
                if store.quick_check().unwrap_or(false) {
                    Ok(store)
                } else {
                    drop(store);
                    let backup = data_dir.join(format!("moments.corrupt-{}.db", now_secs()));
                    let _ = fs::rename(&db, &backup);
                    let store = Self::open(data_dir)?;
                    crate::log_error!(
                        "moments.db 未通过完整性检查，已隔离并重建: {}",
                        db.display()
                    );
                    Ok(store)
                }
            }
            Err(error) => Err(error),
        }
    }

    pub fn open(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|_| invalid("无法创建数据目录"))?;
        let conn = Connection::open(data_dir.join("moments.db"))
            .map_err(|e| format!("好友圈数据库打开失败: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA busy_timeout=5000;
             PRAGMA foreign_keys=ON;",
        )
        .map_err(|e| format!("好友圈数据库配置失败: {e}"))?;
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
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS posts (
                id TEXT PRIMARY KEY,
                author TEXT NOT NULL,
                text TEXT NOT NULL DEFAULT '',
                visibility TEXT NOT NULL DEFAULT 'public',
                groups_json TEXT NOT NULL DEFAULT '[]',
                allowed_json TEXT NOT NULL DEFAULT '[]',
                created_at INTEGER NOT NULL,
                deleted_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);
            CREATE TABLE IF NOT EXISTS post_images (
                id TEXT PRIMARY KEY,
                post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                name TEXT NOT NULL DEFAULT '',
                sha256 TEXT NOT NULL DEFAULT '',
                thumb TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_post_images ON post_images(post_id, position);
            CREATE TABLE IF NOT EXISTS post_likes (
                post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                actor TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (post_id, actor)
            );
            CREATE TABLE IF NOT EXISTS post_comments (
                id TEXT PRIMARY KEY,
                post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                actor TEXT NOT NULL,
                body TEXT NOT NULL,
                reply_to TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                deleted_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_post_comments ON post_comments(post_id, created_at);
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1');",
        ).map_err(|e| format!("好友圈数据库迁移失败: {e}"))?;
        // v2: comment replies. Existing databases from v1 lack this column;
        // add it idempotently so old data keeps working unchanged.
        let has_reply_to: bool = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('post_comments') WHERE name = 'reply_to'",
                [],
                |row| row.get::<_, i64>(0).map(|n| n > 0),
            )
            .unwrap_or(false);
        if !has_reply_to {
            self.conn
                .execute_batch("ALTER TABLE post_comments ADD COLUMN reply_to TEXT NOT NULL DEFAULT '';")
                .map_err(|e| format!("好友圈数据库迁移失败: {e}"))?;
        }
        // v3: soft-deleted comment tombstones (same idempotent guard).
        let has_deleted_at: bool = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('post_comments') WHERE name = 'deleted_at'",
                [],
                |row| row.get::<_, i64>(0).map(|n| n > 0),
            )
            .unwrap_or(false);
        if !has_deleted_at {
            self.conn
                .execute_batch("ALTER TABLE post_comments ADD COLUMN deleted_at INTEGER;")
                .map_err(|e| format!("好友圈数据库迁移失败: {e}"))?;
        }
        Ok(())
    }

    fn decode_list(value: &str) -> Vec<String> {
        serde_json::from_str(value).unwrap_or_default()
    }

    fn load_post(&self, row: &rusqlite::Row<'_>) -> Result<MomentPost, rusqlite::Error> {
        let id: String = row.get(0)?;
        let author: String = row.get(1)?;
        let text: String = row.get(2)?;
        let visibility: String = row.get(3)?;
        let groups: String = row.get(4)?;
        let allowed: String = row.get(5)?;
        let created_at: i64 = row.get(6)?;
        let deleted_at: Option<i64> = row.get(7)?;
        let images = self.images(&id).unwrap_or_default();
        let likes = self.likes(&id).unwrap_or_default();
        let comments = self.comments(&id).unwrap_or_default();
        Ok(MomentPost {
            id,
            author,
            text,
            visibility,
            groups: Self::decode_list(&groups),
            allowed: Self::decode_list(&allowed),
            images,
            likes,
            comments,
            created_at,
            deleted_at,
        })
    }

    const POST_COLUMNS: &'static str =
        "id, author, text, visibility, groups_json, allowed_json, created_at, deleted_at";

    pub fn get(&self, id: &str) -> Result<Option<MomentPost>, String> {
        let sql = format!(
            "SELECT {} FROM posts WHERE id = ?1 AND deleted_at IS NULL",
            Self::POST_COLUMNS
        );
        self.conn
            .query_row(&sql, params![id], |row| self.load_post(row))
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn list(&self) -> Result<Vec<MomentPost>, String> {
        let sql = format!(
            "SELECT {} FROM posts WHERE deleted_at IS NULL ORDER BY created_at DESC",
            Self::POST_COLUMNS
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| self.load_post(row))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn images(&self, post_id: &str) -> Result<Vec<PostImage>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, position, name, sha256, thumb FROM post_images
                 WHERE post_id = ?1 ORDER BY position ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![post_id], |row| {
                Ok(PostImage {
                    id: row.get(0)?,
                    position: row.get(1)?,
                    name: row.get(2)?,
                    sha256: row.get(3)?,
                    thumb: row.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn likes(&self, post_id: &str) -> Result<Vec<MomentLike>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT actor, created_at FROM post_likes WHERE post_id = ?1 ORDER BY created_at ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![post_id], |row| {
                Ok(MomentLike {
                    actor: row.get(0)?,
                    created_at: row.get(1)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn comments(&self, post_id: &str) -> Result<Vec<MomentComment>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, actor, body, reply_to, created_at, deleted_at FROM post_comments WHERE post_id = ?1 ORDER BY created_at ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![post_id], |row| {
                Ok(MomentComment {
                    id: row.get(0)?,
                    actor: row.get(1)?,
                    body: row.get(2)?,
                    reply_to: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    created_at: row.get(4)?,
                    deleted_at: row.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    fn valid_visibility(value: &str) -> bool {
        matches!(
            value,
            "public" | "friends" | "groups" | "specified" | "private"
        )
    }

    /// Whether `viewer` may see a post under the author's current policy.
    /// The author is always allowed (their own timeline).
    pub fn can_view(post: &MomentPost, viewer: &str) -> bool {
        if viewer == post.author {
            return true;
        }
        match Visibility::parse(&post.visibility) {
            Visibility::Private => false,
            Visibility::Public | Visibility::Friends => true,
            // Group names were resolved to member fingerprints at publish
            // time, so compare against the authenticated viewer identity.
            Visibility::Groups => post.groups.iter().any(|fp| !fp.is_empty() && viewer == fp),
            Visibility::Specified => post.allowed.iter().any(|fp| fp == viewer),
        }
    }

    /// Creates a post. Image bytes are written atomically (temp + rename) and
    /// the thumbnail data URL is validated against the wire budget.
    pub fn create(&self, author: &str, input: &NewMoment) -> Result<MomentPost, String> {
        if input.text.chars().count() > MAX_TEXT {
            return Err(invalid("好友圈正文过长"));
        }
        if input.images.len() > MAX_IMAGES {
            return Err(invalid("最多只能添加 9 张图片"));
        }
        if !Self::valid_visibility(&input.visibility) {
            return Err(invalid("可见范围无效"));
        }
        let visibility = Visibility::parse(&input.visibility);
        if visibility == Visibility::Groups && input.groups.is_empty() {
            return Err(invalid("请至少选择一个分组"));
        }
        if visibility == Visibility::Specified && input.allowed.is_empty() {
            return Err(invalid("请至少选择一位好友"));
        }
        let id = new_id();
        let created_at = now_secs();
        let groups = serde_json::to_string(&input.groups).unwrap_or_else(|_| "[]".into());
        let allowed = serde_json::to_string(&input.allowed).unwrap_or_else(|_| "[]".into());
        let tx = self.conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO posts(id, author, text, visibility, groups_json, allowed_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                author,
                input.text,
                input.visibility,
                groups,
                allowed,
                created_at
            ],
        )
        .map_err(|e| e.to_string())?;
        // Decode before opening the transaction so an invalid image cannot
        // leave a half-inserted post behind.
        let decoded: Vec<Vec<u8>> = input
            .images
            .iter()
            .map(|image| {
                if image.thumb.len() > MAX_THUMB_BYTES {
                    return Err(invalid("图片缩略图过大"));
                }
                let bytes = image.decode()?;
                if bytes.len() > MAX_IMAGE_BYTES {
                    return Err(invalid("单张图片不能超过 12MB"));
                }
                Ok(bytes)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let folder = self.data_dir.join("moments_attachments").join(&id);
        for (index, (image, bytes)) in input.images.iter().zip(decoded.iter()).enumerate() {
            let image_id = new_id();
            let sha256: String = ring::digest::digest(&ring::digest::SHA256, bytes)
                .as_ref()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            let name = if image.name.trim().is_empty() {
                format!("image-{}.jpg", index + 1)
            } else {
                image.name.clone()
            };
            tx.execute(
                "INSERT INTO post_images(id, post_id, position, name, sha256, thumb)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    image_id,
                    id,
                    index as i32,
                    name,
                    sha256,
                    image.thumb
                ],
            )
            .map_err(|e| e.to_string())?;
            write_image_atomic(&folder, &image_id, bytes)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        self.get(&id)?.ok_or_else(|| invalid("动态保存失败"))
    }

    pub fn set_visibility(
        &self,
        id: &str,
        visibility: &str,
        groups: &[String],
        allowed: &[String],
    ) -> Result<(), String> {
        if !Self::valid_visibility(visibility) {
            return Err(invalid("可见范围无效"));
        }
        let visibility = Visibility::parse(visibility);
        if visibility == Visibility::Groups && groups.is_empty() {
            return Err(invalid("请至少选择一个分组"));
        }
        if visibility == Visibility::Specified && allowed.is_empty() {
            return Err(invalid("请至少选择一位好友"));
        }
        let groups = serde_json::to_string(groups).unwrap_or_else(|_| "[]".into());
        let allowed = serde_json::to_string(allowed).unwrap_or_else(|_| "[]".into());
        let changed = self
            .conn
            .execute(
                "UPDATE posts SET visibility = ?1, groups_json = ?2, allowed_json = ?3
                 WHERE id = ?4 AND deleted_at IS NULL",
                params![visibility.as_str(), groups, allowed, id],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err(invalid("动态不存在"));
        }
        Ok(())
    }

    pub fn soft_delete(&self, id: &str) -> Result<(), String> {
        let changed = self
            .conn
            .execute(
                "UPDATE posts SET deleted_at = ?1 WHERE id = ?2 AND deleted_at IS NULL",
                params![now_secs(), id],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err(invalid("动态不存在"));
        }
        Ok(())
    }

    /// Applies a like/unlike from an actor. The caller (network or command
    /// layer) must have checked visibility before calling this.
    pub fn set_like(&self, post_id: &str, actor: &str, liked: bool) -> Result<(), String> {
        if self.get(post_id)?.is_none() {
            return Err(invalid("动态不存在"));
        }
        if liked {
            self.conn
                .execute(
                    "INSERT OR IGNORE INTO post_likes(post_id, actor, created_at) VALUES (?1, ?2, ?3)",
                    params![post_id, actor, now_secs()],
                )
                .map_err(|e| e.to_string())?;
        } else {
            self.conn
                .execute(
                    "DELETE FROM post_likes WHERE post_id = ?1 AND actor = ?2",
                    params![post_id, actor],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn add_comment(
        &self,
        post_id: &str,
        actor: &str,
        body: &str,
        reply_to: &str,
    ) -> Result<MomentComment, String> {
        let body = body.trim();
        if body.is_empty() || body.chars().count() > 500 {
            return Err(invalid("评论内容无效"));
        }
        let Some(post) = self.get(post_id)? else {
            return Err(invalid("动态不存在"));
        };
        // A reply must target a comment on this same post; otherwise treat it
        // as a top-level comment instead of trusting arbitrary fingerprints.
        let reply_to = if reply_to.is_empty()
            || !post.comments.iter().any(|c| c.id == reply_to)
        {
            String::new()
        } else {
            reply_to.to_owned()
        };
        let comment = MomentComment {
            id: new_id(),
            actor: actor.to_owned(),
            body: body.to_owned(),
            reply_to,
            created_at: now_secs(),
            deleted_at: None,
        };
        self.conn
            .execute(
                "INSERT INTO post_comments(id, post_id, actor, body, reply_to, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    comment.id,
                    post_id,
                    comment.actor,
                    comment.body,
                    comment.reply_to,
                    comment.created_at
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(comment)
    }

    /// Marks one of our own comments as deleted. The row is kept as a tombstone
    /// so a reply that targets it can still resolve and show a deletion notice.
    pub fn delete_comment(&self, post_id: &str, comment_id: &str, actor: &str) -> Result<(), String> {
        let changed = self
            .conn
            .execute(
                "UPDATE post_comments SET deleted_at = ?1, body = ''
                 WHERE id = ?2 AND post_id = ?3 AND actor = ?4 AND deleted_at IS NULL",
                params![now_secs(), comment_id, post_id, actor],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err(invalid("评论不存在或无权删除"));
        }
        Ok(())
    }

    /// Builds the snapshot a requesting peer is allowed to see. Visibility is
    /// evaluated against the author's current state on every request, so
    /// switching a post to private immediately removes it from future pulls.
    pub fn snapshot_for(&self, viewer: &str) -> Result<Vec<MomentPost>, String> {
        Ok(self
            .list()?
            .into_iter()
            .filter(|post| Self::can_view(post, viewer))
            .collect())
    }

    /// Resolves the on-disk path of one image. The image must belong to the
    /// post (`post_images` row) and both ids must be plain path components, so
    /// a remote `ImageRequest` can never escape the attachments folder.
    pub fn image_path(&self, post_id: &str, image_id: &str) -> Result<PathBuf, String> {
        if !is_safe_component(post_id) || !is_safe_component(image_id) {
            return Err(invalid("图片编号无效"));
        }
        let owned = self
            .conn
            .query_row(
                "SELECT 1 FROM post_images WHERE id = ?1 AND post_id = ?2",
                params![image_id, post_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if owned.is_none() {
            return Err(invalid("图片不存在"));
        }
        Ok(self
            .data_dir
            .join("moments_attachments")
            .join(post_id)
            .join(image_id))
    }

    /// Local view preferences. Only the owner's own settings and read cursors
    /// live here — never another person's post content.
    pub fn get_meta(&self, key: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO meta(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn import_posts(&self, posts: &[MomentPost]) -> Result<(), String> {
        let tx = self.conn.unchecked_transaction().map_err(|e| e.to_string())?;
        for post in posts {
            // Ids double as path components (`moments_attachments/<post_id>/<image_id>`),
            // so an archive with traversal-shaped ids must be rejected up front.
            if !is_safe_component(&post.id) {
                return Err(invalid("归档中包含无效的动态编号"));
            }
            if post.images.iter().any(|image| !is_safe_component(&image.id)) {
                return Err(invalid("归档中包含无效的图片编号"));
            }
            if post.comments.iter().any(|comment| !is_safe_component(&comment.id)) {
                return Err(invalid("归档中包含无效的评论编号"));
            }
            tx.execute(
                "INSERT OR REPLACE INTO posts(id, author, text, visibility, groups_json, allowed_json, created_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    post.id,
                    post.author,
                    post.text,
                    post.visibility,
                    serde_json::to_string(&post.groups).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(&post.allowed).unwrap_or_else(|_| "[]".into()),
                    post.created_at,
                    post.deleted_at
                ],
            )
            .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM post_images WHERE post_id = ?1", params![post.id])
                .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM post_likes WHERE post_id = ?1", params![post.id])
                .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM post_comments WHERE post_id = ?1", params![post.id])
                .map_err(|e| e.to_string())?;
            for image in &post.images {
                tx.execute(
                    "INSERT INTO post_images(id, post_id, position, name, sha256, thumb) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![image.id, post.id, image.position, image.name, image.sha256, image.thumb],
                )
                .map_err(|e| e.to_string())?;
            }
            for like in &post.likes {
                tx.execute(
                    "INSERT OR REPLACE INTO post_likes(post_id, actor, created_at) VALUES (?1, ?2, ?3)",
                    params![post.id, like.actor, like.created_at],
                )
                .map_err(|e| e.to_string())?;
            }
            for comment in &post.comments {
                tx.execute(
                    "INSERT OR REPLACE INTO post_comments(id, post_id, actor, body, reply_to, created_at, deleted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![comment.id, post.id, comment.actor, comment.body, comment.reply_to, comment.created_at, comment.deleted_at],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// Exports the author's own moments as a JSON file (thumbnail data URLs
    /// are embedded so the archive is a single portable file).
    pub fn export_json(&self) -> Result<String, String> {
        let archive = MomentsArchive {
            format: 1,
            exporter: String::new(),
            exported_at: now_secs(),
            posts: self.list()?,
        };
        serde_json::to_string_pretty(&archive).map_err(|e| e.to_string())
    }

    pub fn import_json(&self, json: &str, current_fingerprint: &str) -> Result<usize, String> {
        let archive: MomentsArchive =
            serde_json::from_str(json).map_err(|e| format!("好友圈归档格式无效: {e}"))?;
        if archive.format != 1 {
            return Err(invalid("好友圈归档版本不受支持"));
        }
        // Identity binding: an archive may only be imported on the machine
        // whose fingerprint exported it. Same rule as the chat backup.
        if archive.exporter != current_fingerprint {
            return Err(invalid("归档身份指纹与当前身份不匹配，拒绝导入"));
        }
        if archive.posts.iter().any(|post| post.author != current_fingerprint) {
            return Err(invalid("归档中包含其他作者的内容，拒绝导入"));
        }
        let count = archive.posts.len();
        self.import_posts(&archive.posts)?;
        Ok(count)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct MomentsArchive {
    format: u32,
    exporter: String,
    exported_at: i64,
    posts: Vec<MomentPost>,
}

fn write_image_atomic(folder: &Path, image_id: &str, bytes: &[u8]) -> Result<(), String> {
    fs::create_dir_all(folder).map_err(|_| invalid("无法创建图片目录"))?;
    let final_path = folder.join(image_id);
    let temp_path = folder.join(format!("{image_id}.tmp"));
    fs::write(&temp_path, bytes).map_err(|_| invalid("图片写入失败"))?;
    let file = fs::OpenOptions::new()
        .write(true)
        .open(&temp_path)
        .map_err(|_| invalid("图片同步失败"))?;
    let _ = file.sync_all();
    fs::rename(&temp_path, &final_path).map_err(|_| invalid("图片落盘失败"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qbird-moments-{}-{}",
            name,
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn image() -> ImageInput {
        ImageInput {
            name: "a.jpg".into(),
            thumb: "data:image/jpeg;base64,AAAA".into(),
            data_url: "data:image/jpeg;base64,AQID".into(),
        }
    }

    #[test]
    fn create_and_list_keeps_image_order() {
        let dir = temp_dir("create");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "hello".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![image(), image(), image()],
                },
            )
            .unwrap();
        assert_eq!(post.images.len(), 3);
        assert_eq!(
            post.images.iter().map(|i| i.position).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        assert_eq!(store.list().unwrap().len(), 1);
        assert!(store
            .image_path(&post.id, &post.images[0].id)
            .unwrap()
            .exists());
    }

    #[test]
    fn image_path_rejects_traversal_and_foreign_images() {
        let dir = temp_dir("pathcheck");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![image()],
                },
            )
            .unwrap();
        let other = store
            .create(
                "alice",
                &NewMoment {
                    text: "y".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![image()],
                },
            )
            .unwrap();
        let own_id = post.images[0].id.clone();
        assert!(store.image_path(&post.id, &own_id).unwrap().exists());
        for bad in [
            "../../identity.bin",
            "../../../workspace.json",
            "..",
            r"..\..\identity.bin",
            &format!("{own_id}/x"),
            "sub/dir",
            "",
        ] {
            assert!(
                store.image_path(&post.id, bad).is_err(),
                "image id should be rejected: {bad:?}"
            );
        }
        assert!(store.image_path("../../..", &own_id).is_err());
        // An image id that exists but belongs to a different post.
        assert!(store.image_path(&post.id, &other.images[0].id).is_err());
        // A well-formed id that was never stored.
        assert!(store
            .image_path(&post.id, "00000000000000000000000000000000")
            .is_err());
    }

    #[test]
    fn import_rejects_path_traversal_ids() {
        let dir = temp_dir("import-traversal");
        let store = MomentsStore::open(&dir).unwrap();
        store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![image()],
                },
            )
            .unwrap();
        let mut archive: MomentsArchive =
            serde_json::from_str(&store.export_json().unwrap()).unwrap();
        archive.exporter = "alice".into();
        let mut bad_post = archive.posts[0].clone();
        bad_post.id = "../../../escaped".into();
        archive.posts.push(bad_post);
        let json = serde_json::to_string(&archive).unwrap();
        assert!(store.import_json(&json, "alice").is_err());

        let mut archive: MomentsArchive =
            serde_json::from_str(&store.export_json().unwrap()).unwrap();
        archive.exporter = "alice".into();
        archive.posts[0].images[0].id = "../../../escaped".into();
        let json = serde_json::to_string(&archive).unwrap();
        assert!(store.import_json(&json, "alice").is_err());
    }

    #[test]
    fn visibility_filters_viewers() {
        let dir = temp_dir("visibility");
        let store = MomentsStore::open(&dir).unwrap();
        let input = NewMoment {
            text: "x".into(),
            visibility: "specified".into(),
            groups: vec![],
            allowed: vec!["bob".into()],
            images: vec![],
        };
        let post = store.create("alice", &input).unwrap();
        assert!(MomentsStore::can_view(&post, "alice"));
        assert!(MomentsStore::can_view(&post, "bob"));
        assert!(!MomentsStore::can_view(&post, "carol"));

        store
            .set_visibility(&post.id, "private", &[], &[])
            .unwrap();
        let private = store.get(&post.id).unwrap().unwrap();
        assert!(!MomentsStore::can_view(&private, "bob"));
        assert!(MomentsStore::can_view(&private, "alice"));
    }

    #[test]
    fn snapshot_reflects_current_visibility() {
        let dir = temp_dir("snapshot");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "secret".into(),
                    visibility: "friends".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![],
                },
            )
            .unwrap();
        assert_eq!(store.snapshot_for("bob").unwrap().len(), 1);
        store.set_visibility(&post.id, "private", &[], &[]).unwrap();
        assert!(store.snapshot_for("bob").unwrap().is_empty());
    }

    #[test]
    fn likes_and_comments_are_idempotent() {
        let dir = temp_dir("likes");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![],
                },
            )
            .unwrap();
        store.set_like(&post.id, "bob", true).unwrap();
        store.set_like(&post.id, "bob", true).unwrap();
        store.add_comment(&post.id, "bob", "nice", "").unwrap();
        let post = store.get(&post.id).unwrap().unwrap();
        assert_eq!(post.likes.len(), 1);
        assert_eq!(post.comments.len(), 1);
        store.set_like(&post.id, "bob", false).unwrap();
        assert!(store.get(&post.id).unwrap().unwrap().likes.is_empty());
    }

    #[test]
    fn soft_delete_removes_from_timeline() {
        let dir = temp_dir("delete");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![],
                },
            )
            .unwrap();
        store.soft_delete(&post.id).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(store.get(&post.id).unwrap().is_none());
    }

    #[test]
    fn import_requires_matching_identity() {
        let dir = temp_dir("import");
        let store = MomentsStore::open(&dir).unwrap();
        store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![],
                },
            )
            .unwrap();
        let mut archive: MomentsArchive = serde_json::from_str(&store.export_json().unwrap()).unwrap();
        archive.exporter = "alice".into();
        let json = serde_json::to_string(&archive).unwrap();
        assert_eq!(store.import_json(&json, "alice").unwrap(), 1);
        assert!(store.import_json(&json, "bob").is_err());
    }

    #[test]
    fn rejects_too_many_images() {
        let dir = temp_dir("maximages");
        let store = MomentsStore::open(&dir).unwrap();
        let images = (0..10).map(|_| image()).collect();
        let result = store.create(
            "alice",
            &NewMoment {
                text: "".into(),
                visibility: "public".into(),
                groups: vec![],
                allowed: vec![],
                images,
            },
        );
        assert!(result.is_err());
    }

    #[test]
    fn comment_reply_targets_are_validated() {
        let dir = temp_dir("replies");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![],
                },
            )
            .unwrap();
        let first = store
            .add_comment(&post.id, "bob", "first", "")
            .unwrap();
        let reply = store
            .add_comment(&post.id, "carol", "second", &first.id)
            .unwrap();
        assert_eq!(reply.reply_to, first.id);
        // A reply to a non-existent comment degrades to a top-level comment.
        let bogus = store
            .add_comment(&post.id, "bob", "bogus", "no-such-comment")
            .unwrap();
        assert!(bogus.reply_to.is_empty());
        let comments = store.get(&post.id).unwrap().unwrap().comments;
        assert_eq!(comments.len(), 3);
        assert_eq!(comments[1].reply_to, first.id);
    }

    #[test]
    fn old_database_without_reply_column_migrates() {
        let dir = temp_dir("legacy");
        {
            let store = MomentsStore::open(&dir).unwrap();
            let post = store
                .create(
                    "alice",
                    &NewMoment {
                        text: "x".into(),
                        visibility: "public".into(),
                        groups: vec![],
                        allowed: vec![],
                        images: vec![],
                    },
                )
                .unwrap();
            store.add_comment(&post.id, "bob", "hi", "").unwrap();
        }
        // Drop the column to simulate a v1 database, then reopen: migrate must
        // re-add it without losing existing comments.
        {
            let conn = rusqlite::Connection::open(dir.join("moments.db")).unwrap();
            conn.execute_batch(
                "ALTER TABLE post_comments RENAME TO post_comments_v1;
                 CREATE TABLE post_comments (
                    id TEXT PRIMARY KEY,
                    post_id TEXT NOT NULL,
                    actor TEXT NOT NULL,
                    body TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                 );
                 INSERT INTO post_comments(id, post_id, actor, body, created_at)
                    SELECT id, post_id, actor, body, created_at FROM post_comments_v1;
                 DROP TABLE post_comments_v1;",
            )
            .unwrap();
        }
        let store = MomentsStore::open(&dir).unwrap();
        let posts = store.list().unwrap();
        assert_eq!(posts[0].comments.len(), 1);
        assert_eq!(posts[0].comments[0].body, "hi");
        let reply = store
            .add_comment(&posts[0].id, "carol", "reply", &posts[0].comments[0].id)
            .unwrap();
        assert_eq!(reply.reply_to, posts[0].comments[0].id);
    }

    #[test]
    fn deleted_comment_keeps_tombstone_for_replies() {
        let dir = temp_dir("delcomment");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "public".into(),
                    groups: vec![],
                    allowed: vec![],
                    images: vec![],
                },
            )
            .unwrap();
        let first = store.add_comment(&post.id, "bob", "original", "").unwrap();
        store
            .add_comment(&post.id, "carol", "reply", &first.id)
            .unwrap();
        // Only the author of a comment may delete it.
        assert!(store.delete_comment(&post.id, &first.id, "carol").is_err());
        store.delete_comment(&post.id, &first.id, "bob").unwrap();
        let comments = store.get(&post.id).unwrap().unwrap().comments;
        assert_eq!(comments.len(), 2);
        assert!(comments[0].deleted_at.is_some());
        assert!(comments[0].body.is_empty());
        // The reply still resolves its target id and can show a tombstone.
        assert_eq!(comments[1].reply_to, first.id);
    }

    #[test]
    fn group_visibility_matches_fingerprint_not_group_name() {
        let dir = temp_dir("groupvis");
        let store = MomentsStore::open(&dir).unwrap();
        let post = store
            .create(
                "alice",
                &NewMoment {
                    text: "x".into(),
                    visibility: "groups".into(),
                    // Command layer resolves names to fingerprints; the store
                    // stores and matches fingerprints only.
                    groups: vec!["fingerprint-bob".into()],
                    allowed: vec![],
                    images: vec![],
                },
            )
            .unwrap();
        assert!(MomentsStore::can_view(&post, "fingerprint-bob"));
        assert!(!MomentsStore::can_view(&post, "fingerprint-carol"));
        assert!(!MomentsStore::can_view(&post, "friends"));
        assert!(store.snapshot_for("fingerprint-bob").unwrap().len() == 1);
        assert!(store.snapshot_for("fingerprint-carol").unwrap().is_empty());
    }
}
