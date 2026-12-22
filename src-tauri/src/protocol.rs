//! Framing and application readiness only; always use inside an authenticated TLS channel.
use std::io::{self, Read, Write};
use serde::{Deserialize, Serialize};

const VERSION: u8 = 1;
const MAX_FRAME: usize = 200_000;
const MAX_BODY: usize = 32_768;
pub const MAX_MIXED_IMAGES: usize = 9;
pub const MAX_MIXED_PARTS: usize = MAX_MIXED_IMAGES * 2 + 1;
/// Upper bound shared by the offer, the stored transfer and the wire metadata.
pub const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_FILE_NAME: usize = 200;

/// One entry inside a merged-forward bundle. Attachments travel as separate
/// file offers linked by `bundle_id`, so only metadata is carried here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForwardEntry {
    pub sender_name: String,
    pub created_at: i64,
    pub body: String,
    pub kind: String,
    pub file_name: Option<String>,
    /// Small data URL generated on the sender so image/sticker entries keep
    /// their original bubble shape. Missing on legacy bundles.
    #[serde(default)]
    pub preview: Option<String>,
}

/// A chat-log card: the receiver stores one message plus these entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForwardBundle {
    pub title: String,
    pub entries: Vec<ForwardEntry>,
}

pub const MAX_FORWARD_ENTRIES: usize = 50;
/// Payload budget for one bundle. The frame wrapper (version tag and JSON
/// escaping) adds bytes on top, so this stays below `MAX_FRAME`; a payload that
/// passes `valid_forward` must also pass the size check in `write_frame`.
pub const MAX_FORWARD_WIRE: usize = 190_000;
/// Per-entry thumbnail cap. Keeps a whole bundle inside MAX_FRAME (200 KiB).
pub const MAX_FORWARD_PREVIEW_BYTES: usize = 32 * 1024;
/// Friend-circle snapshots carry several bounded thumbnails in one control
/// frame. They need a larger budget than a chat text body but must stay below
/// `MAX_FRAME` (the JSON wrapper adds escaping on top).
pub const MAX_MOMENTS_BODY: usize = 170_000;

/// One ordered text/image part in a mixed message bubble.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum MixedContentPart {
    Text { text: String },
    Image { message_id: String },
}

/// The full ordered content manifest shared by every image offer in a bubble.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MixedContent {
    pub parts: Vec<MixedContentPart>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum Payload {
    Ready {},
    Text {
        id: String, body: String, created_at: i64, logical: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_sender: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_preview: Option<String>,
    },
    Ack { id: String },
    /// A merged-forward chat-log card in a direct conversation.
    ForwardDirect {
        id: String, bundle_id: String, title: String, entries: Vec<ForwardEntry>,
        body: String, created_at: i64, logical: i64,
    },
    /// A merged-forward chat-log card in a group conversation.
    ForwardGroup {
        id: String, bundle_id: String, group_id: String, name: String, owner: String, members: Vec<String>,
        title: String, entries: Vec<ForwardEntry>, body: String, created_at: i64, logical: i64,
    },
    /// Metadata only; the bytes follow as raw chunk frames after an accepted offer.
    /// `batch_id`/`caption` group several images into one bubble with optional text.
    FileOffer {
        id: String, name: String, size: u64, sha256: String, created_at: i64, logical: i64,
        batch_id: Option<String>, caption: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_sender: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_preview: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mixed_content: Option<MixedContent>,
    },
    FileAccept { id: String, offset: u64 },
    FileReject { id: String, reason: String },
    FileComplete { id: String },
    /// One group message. `members` is the sender's local snapshot; receivers accept it
    /// only from the group owner, so a member cannot rewrite the roster. `reply_to`/`reply_preview`
    /// carry a short quote so the UI can show it before the original is paged in.
    GroupText {
        id: String, group_id: String, name: String, owner: String, members: Vec<String>,
        body: String, created_at: i64, logical: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_sender: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_preview: Option<String>,
        #[serde(default)] mentions: Vec<String>,
    },
    /// A group file message. Bytes follow the same accept / raw chunk / complete
    /// exchange as a direct file offer; the receiver only trusts the roster from the owner.
    GroupFileOffer {
        id: String, group_id: String, name: String, owner: String, members: Vec<String>,
        file_name: String, size: u64, sha256: String, created_at: i64, logical: i64,
        batch_id: Option<String>, caption: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_sender: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")] reply_preview: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mixed_content: Option<MixedContent>,
    },
    /// Owner handover, signed by the current owner like a roster update.
    GroupTransfer { id: String, group_id: String, name: String, owner: String, members: Vec<String> },
    /// The owner dissolved the group; members keep local history but leave the roster.
    GroupDissolve { id: String, group_id: String },
    /// The owner's group announcement; receivers accept it only from the current owner.
    GroupNotice { id: String, group_id: String, notice: String },
    /// The owner appointed or revoked an administrator. Sent only by the owner,
    /// so the roster snapshot does not have to carry per-member roles.
    GroupRole { id: String, group_id: String, member: String, role: String },
    /// Recent messages handed to new members by the inviter. Any active member
    /// may send it; the receiver applies it as history, never as live mail.
    GroupHistorySync {
        id: String, group_id: String, from: String, from_name: String,
        synced_at: i64, messages: Vec<HistoryItem>, truncated: bool,
    },
    /// Invite or member-list update; carries the same owner-controlled snapshot.
    GroupUpdate { id: String, group_id: String, name: String, owner: String, members: Vec<String> },
    /// The owner removed the receiver from the group.
    GroupRemove { id: String, group_id: String },
    /// A member left voluntarily and tells the owner.
    GroupLeave { id: String, group_id: String, member: String },
    /// Ask a confirmed contact which of its groups match a name query.
    GroupSearch { id: String, query: String },
    /// Answer to `GroupSearch`; the same `id` is echoed back.
    GroupSearchResult { id: String, groups: Vec<GroupDigest> },
    /// Ask the owner (a confirmed contact) to join one group.
    GroupJoinRequest { id: String, group_id: String, name: String },
    /// The owner refused the request; terminal for the applicant.
    GroupJoinReject { id: String, group_id: String },
    /// Ask the owner for the current group avatar; the owner answers or sends an empty image.
    GroupAvatarRequest { id: String, group_id: String },
    /// Base64 PNG chosen by the owner; an empty string means the group has no avatar.
    GroupAvatar { id: String, group_id: String, png: String },
    /// The response carries a byte length; bounded PNG bytes follow as raw chunks.
    ProfileAvatarRequest { id: String },
    ProfileAvatarResponse { id: String, size: u32 },
    /// Announces the sender's current profile nickname. Sent best-effort after
    /// a delivered message; receivers refresh the contact's display_name only.
    ProfileName { name: String },
    /// Withdraw a direct message inside the recall window; the receiver keeps a placeholder.
    RecallDirect { id: String, message_id: String },
    /// Withdraw a group message; the receiver checks membership and authorship itself.
    RecallGroup { id: String, group_id: String, message_id: String },
    /// Recall metadata can create a placeholder without transmitting the original body.
    RecallDirectPlaceholder { id: String, message_id: String, created_at: i64, logical: i64 },
    RecallGroupPlaceholder { id: String, group_id: String, message_id: String, created_at: i64, logical: i64 },
    /// One replicated collaborative-task event. `to` is the intended recipient
    /// fingerprint (routing/audit only); `event` is the serialized TaskEvent.
    /// Delivered as control data: it never enters chat history or unread counts.
    TaskEvent { id: String, to: String, event: String },
    /// One friend-circle control event. The author is the only writer; `to`
    /// is either the snapshot requester or a peer receiving an interaction.
    /// Header/metadata only (thumbnails are small data URLs), never chat history.
    MomentsEvent { id: String, to: String, event: String },
    /// QRoost: ask a peer which of its shares are granted to this requester.
    QroostShares { id: String },
    /// Reply to `QroostShares`; lists grants that apply to the requester.
    QroostSharesResult { id: String, shares: Vec<QroostShareInfo> },
    /// QRoost: list one relative directory inside a granted share.
    QroostBrowse { id: String, share_id: String, path: String },
    /// Reply to `QroostBrowse`; entry metadata only, no file bytes.
    QroostListing { id: String, share_id: String, path: String, entries: Vec<QroostEntry> },
    /// QRoost: request file bytes from a granted share starting at `offset`.
    QroostRead { id: String, share_id: String, path: String, offset: u64 },
    /// Reply to `QroostRead`: declared size and hash; raw chunks follow the frame.
    QroostFile { id: String, size: u64, sha256: String },
    /// QRoost: offer to write one file into a `readwrite` share. `base_sha256`
    /// is the hash the requester last read; the owner rejects on mismatch.
    QroostWrite {
        id: String, share_id: String, path: String, size: u64, sha256: String,
        base_sha256: Option<String>,
    },
    /// Owner accepted the write offer; raw chunks follow the frame.
    QroostWriteAccept { id: String },
    /// Owner refused the write offer.
    QroostWriteReject { id: String, reason: String },
    /// Terminal result of a write after the chunk stream was consumed.
    QroostWriteResult { id: String, ok: bool, reason: Option<String> },
    /// Owner -> granted peers: my share/grants changed; re-query `QroostShares`.
    QroostChanged { id: String },
    /// The sender removed the receiver from its contact list. `at` is the
    /// sender's removal time; the receiver uses it to mark the sender as a
    /// removed peer and surface a "removed you" banner. Control only: it never
    /// enters chat history or unread counts. The sender is learned from the
    /// authenticated TLS certificate, so the frame carries no claimed identity.
    ContactRemoved { id: String, at: i64 },
    /// Ephemeral "peer is typing" hint. Control only: never enters history,
    /// unread counts or notices; dropped freely when the peer is offline or
    /// the frame is lost (the receiver times the hint out after 3 s). For a
    /// direct chat `group_id` is empty; for a group chat `peer` is empty and
    /// `group_id` names the group. The sender is learned from the TLS
    /// certificate, so the frame carries no claimed identity.
    Typing { id: String, group_id: String },
}

/// Decoded avatar budget shared by the wire, storage and UI (96 KiB).
pub const MAX_GROUP_AVATAR_BYTES: usize = 96 * 1024;
pub const MAX_GROUP_AVATAR_BASE64: usize = (MAX_GROUP_AVATAR_BYTES / 3 + 1) * 4;

/// What one peer claims about a group it belongs to. Never a trust signal by itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupDigest {
    pub id: String,
    pub name: String,
    pub owner: String,
    pub member_count: u32,
}

/// One share visible to the requester, as reported by the owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QroostShareInfo {
    pub share_id: String,
    pub name: String,
    pub permission: String,
    pub quota_bytes: i64,
    pub used_bytes: i64,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub group_name: Option<String>,
}

/// One directory entry inside a granted share. Paths are share-relative and
/// use `/` separators; the owner's real disk path is never exposed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QroostEntry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub size: u64,
    pub mtime: i64,
    /// Current file hash (files only); lets the UI offer conflict-safe overwrite.
    #[serde(default)]
    pub sha256: Option<String>,
}

/// A QRoost virtual path: empty for the share root, otherwise `/`-separated
/// segments with no `.`/`..`, no control characters and bounded length.
pub fn valid_qroost_path(path: &str) -> bool {
    if path.is_empty() { return true; }
    if path.len() > 512 || path.starts_with('/') || path.ends_with('/') { return false; }
    if path.chars().any(|c| c.is_control() || c == '\\' || c == ':') { return false; }
    path.split('/').all(|segment| {
        !segment.is_empty() && segment != "." && segment != ".." && segment.len() <= 200
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    version: u8,
    payload: Payload,
}

fn invalid(reason: &'static str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, reason) }

/// Trim an inviter's selected history to the wire budget. Over-long bodies are
/// cut on a UTF-8 boundary rather than dropped; `truncated` is surfaced in the
/// recipient's banner so the handover is never silently partial.
pub fn trim_history_for_wire(mut items: Vec<HistoryItem>) -> (Vec<HistoryItem>, bool) {
    let mut kept = Vec::new();
    let mut bytes = 0usize;
    let mut truncated = false;
    for mut item in items.drain(..) {
        if item.body.len() > MAX_BODY {
            let mut cut = MAX_BODY;
            while !item.body.is_char_boundary(cut) { cut -= 1; }
            item.body.truncate(cut);
            truncated = true;
        }
        let size = serde_json::to_vec(&item).map(|data| data.len()).unwrap_or(MAX_BODY);
        if bytes + size > MAX_HISTORY_WIRE {
            truncated = true;
            break;
        }
        bytes += size;
        kept.push(item);
    }
    (kept, truncated)
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub const MAX_GROUP_MEMBERS: usize = 256;
/// A history handover carries at most the newest twenty messages, and a
/// deliberately smaller wire budget than a frame so the trimmed copy still fits
/// inside the control outbox (65 KiB) and a single MAX_FRAME write.
pub const MAX_HISTORY_ITEMS: usize = 20;
pub const MAX_HISTORY_WIRE: usize = 60_000;

/// One stored message as handed over by the inviter. `sender` is a fingerprint;
/// `sender_name` is only a display hint and is never used for authorization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistoryItem {
    pub id: String,
    pub sender: String,
    pub sender_name: String,
    pub body: String,
    pub created_at: i64,
    pub logical: i64,
}

fn valid_group_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_members(owner: &str, members: &[String]) -> bool {
    !members.is_empty()
        && members.len() <= MAX_GROUP_MEMBERS
        && members.iter().all(|member| {
            member.len() == 64 && member.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        && members.iter().any(|member| member == owner)
}

fn valid_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_FILE_NAME
        && !name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
}

/// Reasons are fixed codes so a peer cannot inject display text into diagnostics.
pub fn valid_reject_reason(reason: &str) -> bool {
    matches!(reason, "untrusted" | "conflict" | "too_large" | "invalid" | "no_space" | "defer" | "declined")
}

pub const MAX_SEARCH_QUERY: usize = 64;
pub const MAX_SEARCH_RESULTS: usize = 64;

/// A batch id is a 32-character hex token; captions are bounded text.
pub const MAX_BATCH_CAPTION: usize = 8000;
const MAX_REPLY_PREVIEW: usize = 320;

fn valid_message_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn valid_quote(reply_to: Option<&str>, sender: Option<&str>, preview: Option<&str>) -> bool {
    reply_to.is_none_or(valid_message_id)
        && sender.is_none_or(|value| !value.is_empty() && value.chars().count() <= 128 && !value.chars().any(char::is_control))
        && preview.is_none_or(|value| value.chars().count() <= MAX_REPLY_PREVIEW
            && !value.chars().any(char::is_control))
        && reply_to.is_some() == preview.is_some()
        // Mirrors storage::valid_reply_metadata: a sender without a quote target is
        // malformed and must be rejected here too, or the receiver drops the frame.
        && (reply_to.is_some() || sender.is_none())
}

fn is_image_name(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, extension)| matches!(extension.to_ascii_lowercase().as_str(),
        "avif" | "bmp" | "gif" | "heic" | "heif" | "jpeg" | "jpg" | "png" | "tif" | "tiff" | "webp"))
}

fn valid_forward(title: &str, entries: &[ForwardEntry], body: &str, logical: i64, payload: &Payload) -> bool {
    !title.is_empty() && title.chars().count() <= 128
        && !entries.is_empty() && entries.len() <= MAX_FORWARD_ENTRIES
        && entries.iter().all(|entry| {
            !entry.sender_name.is_empty() && entry.sender_name.chars().count() <= 128
                && entry.created_at > 0 && !entry.body.is_empty() && entry.body.len() <= MAX_BODY
                && matches!(entry.kind.as_str(), "text" | "file")
                && entry.file_name.as_ref().is_none_or(|name| valid_file_name(name))
                && entry.preview.as_ref().is_none_or(|value| {
                    value.starts_with("data:image/")
                        && value.len() <= MAX_FORWARD_PREVIEW_BYTES
                        && !value.chars().any(|c| c.is_control())
                })
        })
        && !body.is_empty() && body.len() <= MAX_BODY && logical > 0
        && serde_json::to_vec(payload).is_ok_and(|bytes| bytes.len() <= MAX_FORWARD_WIRE)
}

fn valid_batch(batch_id: Option<&str>, caption: Option<&str>) -> bool {
    let batch_ok = match batch_id {
        None => true,
        Some(value) => value.len() == 32 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
    };
    let caption_ok = match caption {
        None => true,
        Some(value) => value.len() <= MAX_BATCH_CAPTION && !value.chars().any(|c| c.is_control() && c != '\n' && c != '\t'),
    };
    // Either both are present or neither is.
    batch_ok && caption_ok && batch_id.is_some() == caption.is_some()
}

/// Reject malformed or oversized manifests before they enter storage or rendering.
pub fn valid_mixed_content(content: &MixedContent) -> bool {
    if content.parts.is_empty() || content.parts.len() > MAX_MIXED_PARTS { return false; }
    let mut image_ids = std::collections::HashSet::new();
    let mut image_count = 0usize;
    let mut text_bytes = 0usize;
    for part in &content.parts {
        match part {
            MixedContentPart::Text { text } => {
                if text.is_empty() || text.chars().any(|c| c.is_control() && c != '\n' && c != '\t') { return false; }
                text_bytes = match text_bytes.checked_add(text.len()) { Some(size) if size <= MAX_BODY => size, _ => return false };
            }
            MixedContentPart::Image { message_id } => {
                if message_id.is_empty() || message_id.len() > 128
                    || !message_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    || !image_ids.insert(message_id.as_str()) {
                    return false;
                }
                image_count += 1;
                if image_count > MAX_MIXED_IMAGES { return false; }
            }
        }
    }
    image_count > 0
}

fn valid_mixed_offer(id: &str, batch_id: Option<&str>, caption: Option<&str>, content: Option<&MixedContent>) -> bool {
    let Some(content) = content else { return true; };
    batch_id.is_some() && caption.is_some() && valid_mixed_content(content)
        && content.parts.iter().any(|part| matches!(part, MixedContentPart::Image { message_id } if message_id == id))
}

fn valid_group_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 128 && !name.chars().any(char::is_control)
}

fn validate(payload: &Payload) -> io::Result<()> {
    let valid_id = |id: &str| !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    match payload {
        Payload::Ready {} => Ok(()),
        Payload::Text { id, body, logical, reply_to, reply_sender, reply_preview, .. }
            if valid_id(id) && !body.is_empty() && body.len() <= MAX_BODY && *logical > 0
                && valid_quote(reply_to.as_deref(), reply_sender.as_deref(), reply_preview.as_deref()) => Ok(()),
        Payload::Ack { id } if valid_id(id) => Ok(()),
        Payload::ForwardDirect { id, bundle_id, title, entries, body, logical, .. }
            if valid_id(id) && valid_id(bundle_id) && valid_forward(title, entries, body, *logical, payload) => Ok(()),
        Payload::ForwardGroup { id, bundle_id, group_id, name, owner, members, title, entries, body, logical, .. }
            if valid_id(id) && valid_id(bundle_id) && valid_group_id(group_id) && !name.is_empty() && name.len() <= 128
                && valid_members(owner, members) && valid_forward(title, entries, body, *logical, payload) => Ok(()),
        Payload::FileOffer { id, name, size, sha256, logical, batch_id, caption, reply_to, reply_sender, reply_preview, mixed_content, .. }
            if valid_id(id) && valid_file_name(name) && *size > 0 && *size <= MAX_FILE_BYTES && valid_sha256(sha256)
                && *logical > 0 && valid_batch(batch_id.as_deref(), caption.as_deref())
                && valid_quote(reply_to.as_deref(), reply_sender.as_deref(), reply_preview.as_deref())
                && (reply_to.is_none() || is_image_name(name))
                && valid_mixed_offer(id, batch_id.as_deref(), caption.as_deref(), mixed_content.as_ref()) => Ok(()),
        Payload::FileAccept { id, offset } if valid_id(id) && *offset <= MAX_FILE_BYTES => Ok(()),
        Payload::FileReject { id, reason } if valid_id(id) && valid_reject_reason(reason) => Ok(()),
        Payload::FileComplete { id } if valid_id(id) => Ok(()),
        Payload::GroupText { id, group_id, name, owner, members, body, logical, reply_to, reply_sender, reply_preview, mentions, .. }
            if valid_id(id) && valid_group_id(group_id) && !name.is_empty() && name.len() <= 128
                && valid_members(owner, members) && !body.is_empty() && body.len() <= MAX_BODY && *logical > 0
                && reply_to.as_deref().is_none_or(valid_id)
                && reply_sender.as_deref().is_none_or(|value| !value.is_empty() && value.chars().count() <= 128 && !value.chars().any(char::is_control))
                && reply_preview.as_deref().is_none_or(|value| value.chars().count() <= 320)
                && (reply_to.is_some() == reply_preview.is_some())
                && mentions.len() <= MAX_GROUP_MEMBERS
                && mentions.iter().all(|member| members.contains(member)) => Ok(()),
        Payload::GroupFileOffer { id, group_id, name, owner, members, file_name, size, sha256, logical, batch_id, caption, reply_to, reply_sender, reply_preview, mixed_content, .. }
            if valid_id(id) && valid_group_id(group_id) && !name.is_empty() && name.len() <= 128
                && valid_members(owner, members) && valid_file_name(file_name)
                && *size > 0 && *size <= MAX_FILE_BYTES && valid_sha256(sha256) && *logical > 0
                && valid_batch(batch_id.as_deref(), caption.as_deref())
                && valid_quote(reply_to.as_deref(), reply_sender.as_deref(), reply_preview.as_deref())
                && (reply_to.is_none() || is_image_name(file_name))
                && valid_mixed_offer(id, batch_id.as_deref(), caption.as_deref(), mixed_content.as_ref()) => Ok(()),
        Payload::GroupTransfer { id, group_id, name, owner, members }
            if valid_id(id) && valid_group_id(group_id) && !name.is_empty() && name.len() <= 128
                && valid_members(owner, members) => Ok(()),
        Payload::GroupDissolve { id, group_id } if valid_id(id) && valid_group_id(group_id) => Ok(()),
        Payload::GroupNotice { id, group_id, notice }
            if valid_id(id) && valid_group_id(group_id) && notice.chars().count() <= 2048
                && !notice.chars().any(|c| c.is_control() && c != '\n' && c != '\t') => Ok(()),
        Payload::GroupRole { id, group_id, member, role }
            if valid_id(id) && valid_group_id(group_id) && member.len() == 64
                && member.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && matches!(role.as_str(), "admin" | "member") => Ok(()),
        Payload::GroupHistorySync { id, group_id, from, from_name, synced_at, messages, .. }
            if valid_id(id) && valid_group_id(group_id) && crate::storage::valid_fingerprint_public(from)
                && valid_group_name(from_name) && *synced_at > 0
                && !messages.is_empty() && messages.len() <= MAX_HISTORY_ITEMS
                && messages.iter().all(|item| {
                    valid_id(&item.id) && crate::storage::valid_fingerprint_public(&item.sender)
                        && valid_group_name(&item.sender_name) && !item.body.is_empty()
                        && item.body.len() <= MAX_BODY && item.created_at > 0 && item.logical > 0
                })
                && serde_json::to_vec(payload).is_ok_and(|bytes| bytes.len() <= MAX_HISTORY_WIRE) => Ok(()),
        Payload::GroupUpdate { id, group_id, name, owner, members }
            if valid_id(id) && valid_group_id(group_id) && !name.is_empty() && name.len() <= 128
                && valid_members(owner, members) => Ok(()),
        Payload::GroupRemove { id, group_id } if valid_id(id) && valid_group_id(group_id) => Ok(()),
        Payload::RecallDirect { id, message_id } if valid_id(id) && valid_id(message_id) => Ok(()),
        Payload::RecallGroup { id, group_id, message_id }
            if valid_id(id) && valid_group_id(group_id) && valid_id(message_id) => Ok(()),
        Payload::RecallDirectPlaceholder { id, message_id, logical, .. }
            if valid_id(id) && valid_id(message_id) && *logical > 0 && *logical < i64::MAX => Ok(()),
        Payload::RecallGroupPlaceholder { id, group_id, message_id, logical, .. }
            if valid_id(id) && valid_group_id(group_id) && valid_id(message_id) && *logical > 0 && *logical < i64::MAX => Ok(()),
        Payload::GroupLeave { id, group_id, member }
            if valid_id(id) && valid_group_id(group_id)
                && member.len() == 64 && member.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) => Ok(()),
        Payload::GroupSearch { id, query }
            if valid_id(id) && !query.trim().is_empty() && query.len() <= MAX_SEARCH_QUERY
                && !query.chars().any(char::is_control) => Ok(()),
        Payload::GroupSearchResult { id, groups }
            if valid_id(id) && groups.len() <= MAX_SEARCH_RESULTS && groups.iter().all(|group| {
                valid_group_id(&group.id) && valid_group_name(&group.name)
                    && group.owner.len() == 64 && group.owner.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    && group.member_count <= MAX_GROUP_MEMBERS as u32
            }) => Ok(()),
        Payload::GroupJoinRequest { id, group_id, name }
            if valid_id(id) && valid_group_id(group_id) && valid_group_name(name) => Ok(()),
        Payload::GroupJoinReject { id, group_id } if valid_id(id) && valid_group_id(group_id) => Ok(()),
        Payload::GroupAvatarRequest { id, group_id } if valid_id(id) && valid_group_id(group_id) => Ok(()),
        Payload::GroupAvatar { id, group_id, png }
            if valid_id(id) && valid_group_id(group_id) && png.len() <= MAX_GROUP_AVATAR_BASE64
                && png.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')) => Ok(()),
        Payload::ProfileAvatarRequest { id } if valid_id(id) => Ok(()),
        Payload::ProfileAvatarResponse { id, size }
            if valid_id(id) && (*size as usize) <= crate::avatar::MAX_AVATAR_BYTES => Ok(()),
        Payload::ProfileName { name } if valid_group_name(name) => Ok(()),
        Payload::TaskEvent { id, to, event }
            if valid_id(id) && to.len() <= 64 && to.bytes().all(|b| b.is_ascii_alphanumeric())
                && !event.is_empty() && event.len() <= MAX_BODY => Ok(()),
        Payload::MomentsEvent { id, to, event }
            if valid_id(id) && crate::storage::valid_fingerprint_public(to)
                && !event.is_empty() && event.len() <= MAX_MOMENTS_BODY => Ok(()),
        Payload::ContactRemoved { id, at }
            if valid_id(id) && *at > 0 && *at < i64::MAX => Ok(()),
        Payload::Typing { id, group_id }
            if valid_id(id) && (group_id.is_empty() || valid_group_id(group_id)) => Ok(()),
        Payload::QroostShares { id } if valid_id(id) => Ok(()),
        Payload::QroostSharesResult { id, shares }
            if valid_id(id) && shares.len() <= 256 && shares.iter().all(|share| {
                valid_group_id(&share.share_id) && valid_group_name(&share.name)
                    && matches!(share.permission.as_str(), "read" | "readwrite")
                    && share.quota_bytes >= 0 && share.used_bytes >= 0
                    && share.group_id.as_deref().is_none_or(valid_group_id)
                    && share.group_name.as_deref().is_none_or(valid_group_name)
            }) => Ok(()),
        Payload::QroostBrowse { id, share_id, path }
            if valid_id(id) && valid_group_id(share_id) && valid_qroost_path(path) => Ok(()),
        Payload::QroostListing { id, share_id, path, entries }
            if valid_id(id) && valid_group_id(share_id) && valid_qroost_path(path)
                && entries.len() <= 4096 && entries.iter().all(|entry| {
                    valid_file_name(&entry.name) && valid_qroost_path(&entry.path)
                        && !entry.path.is_empty() && entry.mtime >= 0
                        && entry.sha256.as_deref().is_none_or(valid_sha256)
                }) => Ok(()),
        Payload::QroostRead { id, share_id, path, offset }
            if valid_id(id) && valid_group_id(share_id) && valid_qroost_path(path)
                && !path.is_empty() && *offset <= MAX_FILE_BYTES => Ok(()),
        Payload::QroostFile { id, size, sha256 }
            if valid_id(id) && *size > 0 && *size <= MAX_FILE_BYTES && valid_sha256(sha256) => Ok(()),
        Payload::QroostWrite { id, share_id, path, size, sha256, base_sha256 }
            if valid_id(id) && valid_group_id(share_id) && valid_qroost_path(path)
                && !path.is_empty() && *size > 0 && *size <= MAX_FILE_BYTES
                && valid_sha256(sha256)
                && base_sha256.as_deref().is_none_or(valid_sha256) => Ok(()),
        Payload::QroostWriteAccept { id } if valid_id(id) => Ok(()),
        Payload::QroostWriteReject { id, reason } if valid_id(id) && valid_reject_reason(reason) => Ok(()),
        Payload::QroostWriteResult { id, reason, .. }
            if valid_id(id) && reason.as_deref().is_none_or(valid_reject_reason) => Ok(()),
        Payload::QroostChanged { id } if valid_id(id) => Ok(()),
        _ => Err(invalid("invalid message payload")),
    }
}

pub fn write_frame(mut writer: impl Write, payload: &Payload) -> io::Result<()> {
    validate(payload)?;
    let data = serde_json::to_vec(&Frame { version: VERSION, payload: payload.clone() }).map_err(|_| invalid("encoding failed"))?;
    if data.is_empty() || data.len() > MAX_FRAME { return Err(invalid("frame too large")); }
    writer.write_all(&(data.len() as u32).to_be_bytes())?;
    writer.write_all(&data)?;
    writer.flush()
}

/// The underlying transport must enforce bounded read/write timeouts.
pub fn read_frame(mut reader: impl Read) -> io::Result<Payload> {
    let mut header = [0; 4];
    reader.read_exact(&mut header)?;
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 || length > MAX_FRAME { return Err(invalid("invalid frame length")); }
    let mut data = vec![0; length];
    reader.read_exact(&mut data)?;
    let frame: Frame = serde_json::from_slice(&data).map_err(|_| invalid("invalid frame"))?;
    if frame.version != VERSION { return Err(invalid("unsupported protocol version")); }
    validate(&frame.payload)?;
    Ok(frame.payload)
}

/// Construct only after TLS has authenticated a locally verified peer. Both sides
/// must exchange Ready before chat or ACK frames may be sent or processed.
#[derive(Default)]
pub struct ReadyGate {
    local_ready: bool,
    remote_ready: bool,
}

impl ReadyGate {
    pub fn outbound(&mut self, payload: &Payload) -> io::Result<()> {
        validate(payload)?;
        match payload {
            Payload::Ready {} if !self.local_ready => { self.local_ready = true; Ok(()) }
            Payload::Ready {} => Err(invalid("duplicate ready")),
            _ if self.local_ready && self.remote_ready => Ok(()),
            _ => Err(invalid("peer not ready")),
        }
    }

    pub fn inbound(&mut self, payload: &Payload) -> io::Result<()> {
        validate(payload)?;
        match payload {
            Payload::Ready {} if !self.remote_ready => { self.remote_ready = true; Ok(()) }
            Payload::Ready {} => Err(invalid("duplicate ready")),
            _ if self.local_ready && self.remote_ready => Ok(()),
            _ => Err(invalid("peer not ready")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn history_sync_frames_roundtrip_and_reject_bad_payloads() {
        let item = HistoryItem {
            id: "history-1".into(), sender: "c".repeat(64), sender_name: "林小满".into(),
            body: "周五三点评审".into(), created_at: 100, logical: 7,
        };
        let payload = Payload::GroupHistorySync {
            id: "sync-1".into(), group_id: "a".repeat(32), from: "b".repeat(64),
            from_name: "陈默".into(), synced_at: 200, messages: vec![item], truncated: true,
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &payload).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), payload);

        // deny_unknown_fields applies to the variant as well as the frame.
        let bad = String::from_utf8(bytes[4..].to_vec()).unwrap().replace("\"truncated\":true", "\"truncated\":true,\"extra\":1");
        let mut framed = (bad.len() as u32).to_be_bytes().to_vec();
        framed.extend_from_slice(bad.as_bytes());
        assert!(read_frame(Cursor::new(framed)).is_err());

        // The cap is twenty entries: twenty-one never reaches the wire.
        let mut many = payload.clone();
        if let Payload::GroupHistorySync { messages, .. } = &mut many {
            while messages.len() <= MAX_HISTORY_ITEMS { messages.push(messages[0].clone()); }
        }
        assert!(write_frame(Vec::new(), &many).is_err());

        let mut bad_item = payload.clone();
        if let Payload::GroupHistorySync { messages, .. } = &mut bad_item {
            messages[0].body = "x".repeat(MAX_BODY + 1);
        }
        assert!(write_frame(Vec::new(), &bad_item).is_err());

        let mut bad_from = payload.clone();
        if let Payload::GroupHistorySync { from, .. } = &mut bad_from { from.push('!'); }
        assert!(write_frame(Vec::new(), &bad_from).is_err());
    }

    #[test]
    fn forward_cards_roundtrip_and_reject_invalid_bundles() {
        let entry = ForwardEntry {
            sender_name: "林小满".into(), created_at: 100, body: "周五三点评审".into(),
            kind: "text".into(), file_name: None, preview: None,
        };
        let payload = Payload::ForwardDirect {
            id: "f1".into(), bundle_id: "f1".into(), title: "聊天记录（1 条）".into(),
            entries: vec![entry.clone()], body: "聊天记录（1 条）".into(), created_at: 200, logical: 1,
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &payload).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), payload);

        // An empty bundle has nothing to show, so it never reaches the wire.
        let mut empty = payload.clone();
        if let Payload::ForwardDirect { entries, .. } = &mut empty { entries.clear(); }
        assert!(write_frame(Vec::new(), &empty).is_err());

        // Unknown entry kinds are rejected instead of being rendered as text.
        let mut bad_kind = payload.clone();
        if let Payload::ForwardDirect { entries, .. } = &mut bad_kind { entries[0].kind = "voice".into(); }
        assert!(write_frame(Vec::new(), &bad_kind).is_err());

        // A file entry without a usable name cannot be opened after forwarding.
        let mut bad_file = payload.clone();
        if let Payload::ForwardDirect { entries, .. } = &mut bad_file {
            entries[0].kind = "file".into();
            entries[0].file_name = Some("../escape".into());
        }
        assert!(write_frame(Vec::new(), &bad_file).is_err());

        // The bundle is capped so one card cannot flood the queue.
        let mut many = payload.clone();
        if let Payload::ForwardDirect { entries, .. } = &mut many {
            while entries.len() <= MAX_FORWARD_ENTRIES { entries.push(entry.clone()); }
        }
        assert!(write_frame(Vec::new(), &many).is_err());
    }

    #[test]
    fn forward_entry_preview_is_backward_compatible_and_bounded() {
        let legacy = r#"{"sender_name":"a","created_at":1,"body":"x","kind":"text","file_name":null}"#;
        let entry: ForwardEntry = serde_json::from_str(legacy).unwrap();
        assert_eq!(entry.preview, None);

        let mut valid = entry.clone();
        valid.preview = Some(format!("data:image/png;base64,{}", "A".repeat(64)));
        let payload = Payload::ForwardDirect {
            id: "f1".into(), bundle_id: "f1".into(), title: "聊天记录（1 条）".into(),
            entries: vec![valid.clone()], body: "聊天记录（1 条）".into(), created_at: 2, logical: 1,
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &payload).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), payload);

        let mut bad = payload;
        if let Payload::ForwardDirect { entries, .. } = &mut bad {
            entries[0].preview = Some("https://example.invalid/x.png".into());
        }
        assert!(write_frame(Vec::new(), &bad).is_err());
    }

    #[test]
    fn recall_placeholder_frames_roundtrip_and_reject_invalid_order() {
        for payload in [
            Payload::RecallDirectPlaceholder { id: "r1".into(), message_id: "m1".into(), created_at: 42, logical: 3 },
            Payload::RecallGroupPlaceholder { id: "r2".into(), group_id: "a".repeat(32), message_id: "m2".into(), created_at: 43, logical: 4 },
        ] {
            let mut bytes = Vec::new();
            write_frame(&mut bytes, &payload).unwrap();
            assert_eq!(read_frame(Cursor::new(bytes)).unwrap(), payload);
        }
        assert!(write_frame(Vec::new(), &Payload::RecallDirectPlaceholder { id: "r1".into(), message_id: "m1".into(), created_at: 1, logical: 0 }).is_err());
        assert!(write_frame(Vec::new(), &Payload::RecallDirectPlaceholder { id: "r1".into(), message_id: "m1".into(), created_at: 1, logical: i64::MAX }).is_err());
    }

    #[test]
    fn frames_roundtrip_and_enforce_length_version_and_fields() {
        let text = Payload::Text { id: "message-123".into(), body: "你好\nworld".into(), created_at: 42, logical: 1,
            reply_to: None, reply_sender: None, reply_preview: None };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &text).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), text);
        assert!(read_frame(Cursor::new([0xff, 0xff, 0xff, 0xff])).is_err());
        assert!(read_frame(Cursor::new([0, 0, 0, 0])).is_err());
        assert!(read_frame(Cursor::new(&bytes[..bytes.len() - 1])).is_err());
        let raw = br#"{"version":2,"payload":{"type":"Ready"}}"#;
        let mut invalid_version = (raw.len() as u32).to_be_bytes().to_vec();
        invalid_version.extend_from_slice(raw);
        assert!(read_frame(Cursor::new(invalid_version)).is_err());
        let raw = br#"{"version":1,"payload":{"type":"Ready","injected":true}}"#;
        let mut extra = (raw.len() as u32).to_be_bytes().to_vec();
        extra.extend_from_slice(raw);
        assert!(read_frame(Cursor::new(extra)).is_err());
        assert!(write_frame(Vec::new(), &Payload::Text { id: "1".into(), body: "x".repeat(MAX_BODY + 1), created_at: 1, logical: 1,
            reply_to: None, reply_sender: None, reply_preview: None }).is_err());
        assert!(write_frame(Vec::new(), &Payload::Text { id: "1".into(), body: "hello".into(), created_at: 1, logical: 0,
            reply_to: None, reply_sender: None, reply_preview: None }).is_err());
        assert!(write_frame(Vec::new(), &Payload::Ack { id: "bad id".into() }).is_err());
    }

    #[test]
    fn file_frames_enforce_metadata_bounds() {
        let offer = Payload::FileOffer {
            id: "m1".into(), name: "报告.pdf".into(), size: 1024, sha256: "a".repeat(64), created_at: 1, logical: 1,
            batch_id: Some("b".repeat(32)), caption: Some("看图".into()), reply_to: None, reply_sender: None, reply_preview: None,
            mixed_content: None,
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &offer).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), offer);
        let invalid_offers = [
            Payload::FileOffer { id: "m1".into(), name: "../etc".into(), size: 1, sha256: "a".repeat(64), created_at: 1, logical: 1, batch_id: None, caption: None, reply_to: None, reply_sender: None, reply_preview: None, mixed_content: None },
            Payload::FileOffer { id: "m1".into(), name: "a".into(), size: 0, sha256: "a".repeat(64), created_at: 1, logical: 1, batch_id: None, caption: None, reply_to: None, reply_sender: None, reply_preview: None, mixed_content: None },
            Payload::FileOffer { id: "m1".into(), name: "a".into(), size: MAX_FILE_BYTES + 1, sha256: "a".repeat(64), created_at: 1, logical: 1, batch_id: None, caption: None, reply_to: None, reply_sender: None, reply_preview: None, mixed_content: None },
            Payload::FileOffer { id: "m1".into(), name: "a".into(), size: 1, sha256: "g".repeat(64), created_at: 1, logical: 1, batch_id: None, caption: None, reply_to: None, reply_sender: None, reply_preview: None, mixed_content: None },
            Payload::FileOffer { id: "m1".into(), name: "a".into(), size: 1, sha256: "a".repeat(64), created_at: 1, logical: 0, batch_id: None, caption: None, reply_to: None, reply_sender: None, reply_preview: None, mixed_content: None },
            Payload::FileOffer { id: "m1".into(), name: "a".into(), size: 1, sha256: "a".repeat(64), created_at: 1, logical: 1, batch_id: Some("short".into()), caption: None, reply_to: None, reply_sender: None, reply_preview: None, mixed_content: None },
        ];
        for payload in invalid_offers { assert!(write_frame(Vec::new(), &payload).is_err()); }
        assert!(write_frame(Vec::new(), &Payload::FileAccept { id: "m1".into(), offset: MAX_FILE_BYTES + 1 }).is_err());
        assert!(write_frame(Vec::new(), &Payload::FileReject { id: "m1".into(), reason: "crafted text".into() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::FileReject { id: "m1".into(), reason: "no_space".into() }).is_ok());
    }

    #[test]
    fn mixed_content_manifest_roundtrips_and_rejects_invalid_associations() {
        let manifest = MixedContent { parts: vec![
            MixedContentPart::Text { text: "before".into() },
            MixedContentPart::Image { message_id: "image-1".into() },
            MixedContentPart::Text { text: "between".into() },
            MixedContentPart::Image { message_id: "image-2".into() },
            MixedContentPart::Text { text: "after".into() },
        ] };
        let offer = Payload::FileOffer {
            id: "image-1".into(), name: "a.png".into(), size: 1, sha256: "a".repeat(64), created_at: 1, logical: 1,
            batch_id: Some("b".repeat(32)), caption: Some("beforebetweenafter".into()), reply_to: None, reply_sender: None, reply_preview: None, mixed_content: Some(manifest.clone()),
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &offer).unwrap();
        assert_eq!(read_frame(Cursor::new(bytes)).unwrap(), offer);
        assert!(valid_mixed_content(&manifest));

        let invalid_manifests = [
            MixedContent { parts: vec![] },
            MixedContent { parts: vec![MixedContentPart::Text { text: "text only".into() }] },
            MixedContent { parts: vec![MixedContentPart::Image { message_id: "image-1".into() }, MixedContentPart::Image { message_id: "image-1".into() }] },
            MixedContent { parts: vec![MixedContentPart::Text { text: "\u{1}".into() }, MixedContentPart::Image { message_id: "image-1".into() }] },
        ];
        for content in invalid_manifests { assert!(!valid_mixed_content(&content)); }

        let mut missing_batch = offer.clone();
        if let Payload::FileOffer { batch_id, caption, .. } = &mut missing_batch { *batch_id = None; *caption = None; }
        assert!(write_frame(Vec::new(), &missing_batch).is_err());
        let mut unrelated_id = offer;
        if let Payload::FileOffer { id, .. } = &mut unrelated_id { *id = "image-3".into(); }
        assert!(write_frame(Vec::new(), &unrelated_id).is_err());
    }

    #[test]
    fn profile_avatar_frames_enforce_size_and_roundtrip() {
        for payload in [
            Payload::ProfileAvatarRequest { id: "avatar-1".into() },
            Payload::ProfileAvatarResponse { id: "avatar-1".into(), size: crate::avatar::MAX_AVATAR_BYTES as u32 },
            Payload::ProfileAvatarResponse { id: "avatar-1".into(), size: 0 },
        ] {
            let mut bytes = Vec::new();
            write_frame(&mut bytes, &payload).unwrap();
            assert_eq!(read_frame(Cursor::new(bytes)).unwrap(), payload);
        }
        assert!(write_frame(Vec::new(), &Payload::ProfileAvatarResponse {
            id: "avatar-1".into(), size: crate::avatar::MAX_AVATAR_BYTES as u32 + 1,
        }).is_err());
    }

    #[test]
    fn both_ready_messages_are_required_before_application_data() {
        let mut gate = ReadyGate::default();
        let text = Payload::Text { id: "m1".into(), body: "hello".into(), created_at: 1, logical: 1,
            reply_to: None, reply_sender: None, reply_preview: None };
        assert!(gate.outbound(&text).is_err());
        assert!(gate.inbound(&text).is_err());
        gate.outbound(&Payload::Ready {}).unwrap();
        assert!(gate.outbound(&text).is_err());
        gate.inbound(&Payload::Ready {}).unwrap();
        assert!(gate.inbound(&Payload::Ready {}).is_err());
        assert!(gate.outbound(&text).is_ok());
        assert!(gate.inbound(&Payload::Ack { id: "m1".into() }).is_ok());
    }

    #[test]
    fn group_file_offer_roundtrips_and_validates() {
        let offer = Payload::GroupFileOffer {
            id: "m1".into(), group_id: "a".repeat(32), name: "team".into(),
            owner: "b".repeat(64), members: vec!["b".repeat(64)],
            file_name: "a.txt".into(), size: 5, sha256: "c".repeat(64), created_at: 1, logical: 1,
            batch_id: None, caption: None, reply_to: None, reply_sender: None, reply_preview: None, mixed_content: None,
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &offer).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), offer);
        let mut bad = offer.clone();
        if let Payload::GroupFileOffer { size, .. } = &mut bad { *size = 0; }
        assert!(write_frame(Vec::new(), &bad).is_err());
        let mut bad_name = offer.clone();
        if let Payload::GroupFileOffer { file_name, .. } = &mut bad_name { *file_name = "../x".into(); }
        assert!(write_frame(Vec::new(), &bad_name).is_err());
    }

    #[test]
    fn group_search_and_join_frames_roundtrip_and_validate() {
        let search = Payload::GroupSearch { id: "search-1".into(), query: "小".into() };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &search).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), search);
        assert!(write_frame(Vec::new(), &Payload::GroupSearch { id: "search-1".into(), query: "  ".into() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::GroupSearch { id: "search-1".into(), query: "x".repeat(MAX_SEARCH_QUERY + 1) }).is_err());

        let digest = GroupDigest { id: "1".repeat(32), name: "团队".into(), owner: "a".repeat(64), member_count: 3 };
        let result = Payload::GroupSearchResult { id: "search-1".into(), groups: vec![digest.clone()] };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &result).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), result);
        let mut bad_digest = digest.clone();
        bad_digest.owner = "short".into();
        assert!(write_frame(Vec::new(), &Payload::GroupSearchResult { id: "search-1".into(), groups: vec![bad_digest] }).is_err());
        let too_many: Vec<GroupDigest> = (0..=MAX_SEARCH_RESULTS).map(|_| digest.clone()).collect();
        assert!(write_frame(Vec::new(), &Payload::GroupSearchResult { id: "search-1".into(), groups: too_many }).is_err());

        let request = Payload::GroupJoinRequest { id: "join-1".into(), group_id: "2".repeat(32), name: "团队".into() };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &request).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), request);
        assert!(write_frame(Vec::new(), &Payload::GroupJoinRequest { id: "join-1".into(), group_id: "short".into(), name: "团队".into() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::GroupJoinRequest { id: "join-1".into(), group_id: "2".repeat(32), name: "  ".into() }).is_err());
        let avatar = Payload::GroupAvatar { id: "avatar-1".into(), group_id: "2".repeat(32), png: "iVBORw0KGgo=".into() };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &avatar).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), avatar);
        assert!(write_frame(Vec::new(), &Payload::GroupAvatar { id: "avatar-1".into(), group_id: "2".repeat(32), png: "not base64!".into() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::GroupAvatarRequest { id: "avatar-1".into(), group_id: "short".into() }).is_err());
        let reject = Payload::GroupJoinReject { id: "join-1".into(), group_id: "2".repeat(32) };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &reject).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), reject);
    }

    #[test]
    fn group_frames_enforce_group_id_ownership_and_member_bounds() {
        let owner = "a".repeat(64);
        let member = "b".repeat(64);
        let group_id = "1".repeat(32);
        let text = Payload::GroupText {
            id: "m1".into(), group_id: group_id.clone(), name: "Team".into(), owner: owner.clone(),
            members: vec![owner.clone(), member.clone()], body: "hi".into(), created_at: 1, logical: 1,
            reply_to: None, reply_sender: None, reply_preview: None, mentions: Vec::new(),
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &text).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), text);

        let base = |members: Vec<String>| Payload::GroupText {
            id: "m1".into(), group_id: group_id.clone(), name: "Team".into(), owner: owner.clone(),
            members, body: "hi".into(), created_at: 1, logical: 1,
            reply_to: None, reply_sender: None, reply_preview: None, mentions: Vec::new(),
        };
        // The owner must appear in the member snapshot.
        assert!(write_frame(Vec::new(), &base(vec![member.clone()])).is_err());
        // Duplicate or malformed fingerprints are rejected by receive, empty list here.
        assert!(write_frame(Vec::new(), &base(vec![])).is_err());
        // Group ids are exactly 32 hex characters.
        let mut short = text.clone();
        if let Payload::GroupText { group_id, .. } = &mut short { *group_id = "short".into(); }
        assert!(write_frame(Vec::new(), &short).is_err());
        // Too many members exceeds the frame contract.
        let crowd: Vec<String> = (0..=MAX_GROUP_MEMBERS).map(|i| format!("{:064x}", i)).collect();
        assert!(write_frame(Vec::new(), &base(crowd)).is_err());

        let update = Payload::GroupUpdate { id: "u1".into(), group_id: group_id.clone(), name: "Team".into(), owner: owner.clone(), members: vec![owner.clone(), member.clone()] };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &update).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), update);

        assert!(write_frame(Vec::new(), &Payload::GroupRemove { id: "r1".into(), group_id: group_id.clone() }).is_ok());
        assert!(write_frame(Vec::new(), &Payload::GroupRemove { id: "r1".into(), group_id: "x".repeat(31) }).is_err());
        assert!(write_frame(Vec::new(), &Payload::GroupLeave { id: "l1".into(), group_id: group_id.clone(), member: member.clone() }).is_ok());
        assert!(write_frame(Vec::new(), &Payload::GroupLeave { id: "l1".into(), group_id, member: "not-a-fingerprint".into() }).is_err());

        // Quotes must pair an id with a preview, and mentions must stay inside the roster.
        let reply = Payload::GroupText {
            id: "m2".into(), group_id: "1".repeat(32), name: "Team".into(), owner: owner.clone(),
            members: vec![owner.clone(), member.clone()], body: "reply".into(), created_at: 2, logical: 2,
            reply_to: Some("m1".into()), reply_sender: Some("Owner".into()), reply_preview: Some("hi".into()),
            mentions: vec![member.clone()],
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &reply).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), reply);
        let mut missing_preview = reply.clone();
        if let Payload::GroupText { reply_preview, .. } = &mut missing_preview { *reply_preview = None; }
        assert!(write_frame(Vec::new(), &missing_preview).is_err());
        let mut outsider = reply.clone();
        if let Payload::GroupText { mentions, .. } = &mut outsider { *mentions = vec!["c".repeat(64)]; }
        assert!(write_frame(Vec::new(), &outsider).is_err());

        let transfer = Payload::GroupTransfer {
            id: "t1".into(), group_id: "1".repeat(32), name: "Team".into(), owner: member.clone(),
            members: vec![owner.clone(), member.clone()],
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &transfer).unwrap();
        assert_eq!(read_frame(Cursor::new(&bytes)).unwrap(), transfer);
        assert!(write_frame(Vec::new(), &Payload::GroupDissolve { id: "d1".into(), group_id: "short".into() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::GroupDissolve { id: "d1".into(), group_id: "1".repeat(32) }).is_ok());
    }

    #[test]
    fn quote_metadata_is_bounded_and_backward_compatible() {
        // No quote: the reply fields must stay out of the frame, so a peer that
        // predates quoting (deny_unknown_fields) can still read ordinary text.
        let plain = Payload::Text { id: "m1".into(), body: "hi".into(), created_at: 1, logical: 1,
            reply_to: None, reply_sender: None, reply_preview: None };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &plain).unwrap();
        let wire = String::from_utf8_lossy(&bytes);
        assert!(!wire.contains("reply_to"), "unused quote fields leaked into the frame");

        // A quote with both an id and a preview is accepted.
        let quoted = Payload::Text { id: "m2".into(), body: "re".into(), created_at: 1, logical: 2,
            reply_to: Some("m1".into()), reply_sender: Some("Alice".into()),
            reply_preview: Some("hi".into()) };
        assert!(write_frame(Vec::new(), &quoted).is_ok());

        // Oversized previews and a sender without a target are rejected.
        assert!(write_frame(Vec::new(), &Payload::Text { id: "m3".into(), body: "re".into(), created_at: 1, logical: 3,
            reply_to: Some("m1".into()), reply_sender: None,
            reply_preview: Some("p".repeat(MAX_REPLY_PREVIEW + 1)) }).is_err());
        assert!(write_frame(Vec::new(), &Payload::Text { id: "m4".into(), body: "re".into(), created_at: 1, logical: 4,
            reply_to: None, reply_sender: Some("Alice".into()), reply_preview: None }).is_err());
    }

    #[test]
    fn task_event_roundtrip_and_limits() {
        let event = Payload::TaskEvent {
            id: "evt-1".into(),
            to: "a".repeat(64),
            event: r#"{"op":"comment_add","task_id":"t1"}"#.into(),
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &event).unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), event);

        // Empty event body, oversized body, and non-hex recipient are rejected.
        assert!(write_frame(Vec::new(), &Payload::TaskEvent {
            id: "e".into(), to: String::new(), event: String::new() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::TaskEvent {
            id: "e".into(), to: "a".repeat(64), event: "x".repeat(MAX_BODY + 1) }).is_err());
        assert!(write_frame(Vec::new(), &Payload::TaskEvent {
            id: "e".into(), to: "not-hex!".into(), event: "{}".into() }).is_err());
    }

    #[test]
    fn moments_event_roundtrip_and_limits() {
        let event = Payload::MomentsEvent {
            id: "evt-1".into(),
            to: "a".repeat(64),
            event: r#"{"kind":"pull","viewer":"a"}"#.into(),
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &event).unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), event);

        // A snapshot-sized body up to the dedicated budget is accepted.
        let big = Payload::MomentsEvent {
            id: "evt-2".into(),
            to: "b".repeat(64),
            event: "x".repeat(MAX_MOMENTS_BODY),
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &big).unwrap();
        // Beyond the dedicated budget it is rejected.
        assert!(write_frame(Vec::new(), &Payload::MomentsEvent {
            id: "e".into(), to: "b".repeat(64),
            event: "x".repeat(MAX_MOMENTS_BODY + 1) }).is_err());
        assert!(write_frame(Vec::new(), &Payload::MomentsEvent {
            id: "e".into(), to: String::new(), event: "{}".into() }).is_err());
    }

    #[test]
    fn contact_removed_roundtrip_and_limits() {
        let frame = Payload::ContactRemoved { id: "rm-1".into(), at: 1_700_000_000 };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &frame).unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), frame);
        // Non-positive or overflowing timestamps and empty ids are rejected.
        assert!(write_frame(Vec::new(), &Payload::ContactRemoved { id: "e".into(), at: 0 }).is_err());
        assert!(write_frame(Vec::new(), &Payload::ContactRemoved { id: "e".into(), at: i64::MAX }).is_err());
        assert!(write_frame(Vec::new(), &Payload::ContactRemoved { id: String::new(), at: 1 }).is_err());
    }

    #[test]
    fn typing_roundtrip_accepts_direct_and_group_and_rejects_bad_ids() {
        // Direct chat: empty group_id; group chat: a valid 32-hex group id.
        for frame in [
            Payload::Typing { id: "ty-1".into(), group_id: String::new() },
            Payload::Typing { id: "ty-2".into(), group_id: "a".repeat(32) },
        ] {
            let mut bytes = Vec::new();
            write_frame(&mut bytes, &frame).unwrap();
            assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), frame);
        }
        // Empty frame id and malformed group ids are rejected.
        assert!(write_frame(Vec::new(), &Payload::Typing { id: String::new(), group_id: String::new() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::Typing { id: "ty".into(), group_id: "not-a-group".into() }).is_err());
    }

    #[test]
    fn qroost_frames_roundtrip_and_reject_unsafe_paths() {
        let share_id = "a".repeat(32);
        let hash = "b".repeat(64);
        let listing = Payload::QroostListing {
            id: "qr-1".into(), share_id: share_id.clone(), path: "docs".into(),
            entries: vec![
                QroostEntry { name: "笔记.txt".into(), path: "docs/笔记.txt".into(), dir: false, size: 12, mtime: 100, sha256: Some(hash.clone()) },
                QroostEntry { name: "子目录".into(), path: "docs/子目录".into(), dir: true, size: 0, mtime: 100, sha256: None },
            ],
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &listing).unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), listing);

        let write = Payload::QroostWrite {
            id: "qr-w1".into(), share_id: share_id.clone(), path: "docs/new.txt".into(),
            size: 12, sha256: hash.clone(), base_sha256: None,
        };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &write).unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), write);

        // Traversal, absolute and control-character paths never reach the wire.
        for path in ["../secret", "/etc/passwd", "a//b", "a/./b", "a\\b", "c:secret", "a/\u{7}b"] {
            assert!(!valid_qroost_path(path), "path {path:?} should be rejected");
            assert!(write_frame(Vec::new(), &Payload::QroostBrowse {
                id: "qr-2".into(), share_id: share_id.clone(), path: path.into() }).is_err());
        }
        assert!(valid_qroost_path(""), "root path is allowed");
        assert!(valid_qroost_path("docs/子目录/a.txt"));

        // Oversized entries / bad hashes / bad permissions are rejected.
        assert!(write_frame(Vec::new(), &Payload::QroostFile { id: "qr-3".into(), size: 0, sha256: hash.clone() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::QroostFile { id: "qr-3".into(), size: MAX_FILE_BYTES + 1, sha256: hash.clone() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::QroostWriteReject { id: "qr-4".into(), reason: "nope".into() }).is_err());
        assert!(write_frame(Vec::new(), &Payload::QroostSharesResult {
            id: "qr-5".into(),
            shares: vec![QroostShareInfo {
                share_id: "short".into(), name: "x".into(), permission: "read".into(),
                quota_bytes: 0, used_bytes: 0, group_id: None, group_name: None,
            }],
        }).is_err());

        // Change notifications round-trip and still require a valid id.
        let changed = Payload::QroostChanged { id: "qr-changed-1".into() };
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &changed).unwrap();
        assert_eq!(read_frame(&mut bytes.as_slice()).unwrap(), changed);
        assert!(write_frame(Vec::new(), &Payload::QroostChanged { id: String::new() }).is_err());
    }
}
