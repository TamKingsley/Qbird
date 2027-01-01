//! Network half of the experimental friend-circle feature.
//!
//! Design (deliberately different from task replication): the author is the
//! single source of truth. A viewer asks the author for a snapshot over the
//! authenticated P2P channel; the author filters it by the viewer's identity
//! and the post's *current* visibility, so switching a post to private removes
//! it from every future pull. Reactions (like/comment) travel back to the
//! author, who validates visibility and writes to their own database.
//!
//! Other peers keep only a volatile in-memory cache — no `moments.db` rows and
//! no attachment files are ever written for someone else's posts. Restarting
//! the app clears the cache; the next pull repopulates it from the authors.
//!
//! Like `task_sync_net`, the module is isolated behind global handles so the
//! whole feature can be removed with two thin seams in the chat transport.

use crate::moments_store::{MomentPost, MomentsStore};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Manager};

static STORE: OnceLock<Arc<Mutex<MomentsStore>>> = OnceLock::new();
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static EVENT_SEQ: AtomicU64 = AtomicU64::new(0);

/// Volatile snapshot cache: author fingerprint -> posts they allowed us to see.
/// Never persisted, never shared with the chat database.
static CACHE: OnceLock<Mutex<HashMap<String, Vec<MomentPost>>>> = OnceLock::new();
/// Volatile, view-sized originals keyed by `post_id/image_id`. Filled only from
/// authenticated authors; never persisted. A viewer opens images from here.
static IMAGE_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<String, Vec<MomentPost>>> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn image_cache() -> &'static Mutex<HashMap<String, String>> {
    IMAGE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn image_key(post_id: &str, image_id: &str) -> String {
    format!("{post_id}/{image_id}")
}

/// Returns a cached view-sized image data URL, if we have fetched it.
pub fn cached_image(post_id: &str, image_id: &str) -> Option<String> {
    image_cache()
        .lock()
        .ok()
        .and_then(|guard| guard.get(&image_key(post_id, image_id)).cloned())
}

/// Asks the author of a post for a view-sized original of one image. The post
/// must be in our volatile cache so we know who to ask and that we were allowed
/// to see it in the first place.
pub fn request_image(post_id: &str, image_id: &str, self_id: &str) -> bool {
    let author = {
        let guard = match cache().lock() {
            Ok(guard) => guard,
            Err(_) => return false,
        };
        guard
            .values()
            .flatten()
            .find(|post| {
                post.id == post_id && post.images.iter().any(|image| image.id == image_id)
            })
            .map(|post| post.author.clone())
    };
    let Some(author) = author else {
        return false;
    };
    if author == self_id {
        return false;
    }
    send(
        &author,
        &MomentsEvent::ImageRequest {
            post_id: post_id.to_owned(),
            image_id: image_id.to_owned(),
        },
    )
}

pub fn install(store: Arc<Mutex<MomentsStore>>, app: tauri::AppHandle) {
    let _ = STORE.set(store);
    let _ = APP.set(app);
}

pub fn store_handle() -> Option<Arc<Mutex<MomentsStore>>> {
    STORE.get().cloned()
}

pub fn app_handle() -> Option<tauri::AppHandle> {
    APP.get().cloned()
}

/// The event envelope carried inside `Payload::MomentsEvent.event`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MomentsEvent {
    /// Viewer asks an author for the posts currently visible to the viewer.
    Pull { viewer: String },
    /// Author -> viewer: filtered snapshot (metadata + bounded thumbnails).
    Snapshot { author: String, posts: Vec<MomentPost> },
    /// Viewer -> author: like/unlike or comment on one of the author's posts.
    React {
        post_id: String,
        action: Reaction,
    },
    /// Author -> viewers: a post changed; drop cached copy and re-pull.
    Invalidate { post_id: String },
    /// Viewer -> author: ask for a view-sized original of one image. The author
    /// streams back a bounded data URL so viewers can open the full picture
    /// (or play an animation) without ever writing a file to disk.
    ImageRequest { post_id: String, image_id: String },
    /// Author -> viewer: a bounded, view-sized image data URL.
    ImageResponse { post_id: String, image_id: String, data_url: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Reaction {
    Like,
    Unlike,
    Comment {
        body: String,
        // Frontend sends camelCase `replyTo`; accept both so a reply link can
        // never be silently dropped by a casing mismatch.
        #[serde(default, alias = "replyTo")]
        reply_to: String,
    },
}

/// Serializes + queues an event for one peer, then tries to deliver at once.
/// Failures are non-fatal: the caller's local state is already committed and
/// the peer re-pulls on the next open, so a dropped notice only delays a refresh.
pub fn send(peer: &str, event: &MomentsEvent) -> bool {
    let Ok(json) = serde_json::to_string(event) else {
        return false;
    };
    let Some(app) = APP.get() else {
        return false;
    };
    let Some(state) = app.try_state::<crate::app_state::AppState>() else {
        return false;
    };
    let address = {
        let Ok(guard) = state.store.lock() else {
            return false;
        };
        match guard.contact_address(peer) {
            Ok(Some(addr)) => addr,
            _ => return false,
        }
    };
    let Ok(address) = crate::address::parse_manual_address(&address) else {
        return false;
    };
    send_to_address(&state.identity, peer, address, &json).is_ok()
}

fn send_to_address(
    identity: &crate::identity::Identity,
    peer: &str,
    address: SocketAddr,
    json: &str,
) -> Result<(), String> {
    // Monotonic control id; a global counter makes concurrent events to the
    // same peer uniquely Ack-able regardless of timing or payload size.
    let id = format!("m{}", EVENT_SEQ.fetch_add(1, Ordering::Relaxed));
    crate::chat_transport::send_moments_event(identity, peer, address, &id, json)
        .map_err(|error| error.to_string())
}

/// Broadcasts an invalidate to every confirmed contact. Cheap control frames;
/// receivers simply drop their cached copy and pull again when they next open.
pub fn broadcast_invalidate(post_id: &str) {
    let Some(app) = APP.get() else {
        return;
    };
    let Some(state) = app.try_state::<crate::app_state::AppState>() else {
        return;
    };
    let peers = {
        let Ok(guard) = state.store.lock() else {
            return;
        };
        guard
            .list_contacts()
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c.trust_state == "verified")
            .map(|c| c.fingerprint)
            .collect::<Vec<_>>()
    };
    let event = MomentsEvent::Invalidate {
        post_id: post_id.to_owned(),
    };
    for peer in peers {
        send(&peer, &event);
    }
    notify_changed();
}

/// True when a new moment/reaction should raise the (soft) sidebar badge,
/// based purely on local preferences stored in our own database.
fn should_badge(author: &str, is_reaction: bool) -> bool {
    let Some(store) = store_handle() else {
        return false;
    };
    let Ok(guard) = store.lock() else {
        return false;
    };
    let mode = guard.get_meta("notify_mode").ok().flatten().unwrap_or_else(|| "all".into());
    if mode == "off" || author.is_empty() {
        return false;
    }
    // Direct interactions with our own posts always badge unless fully muted;
    // other authors are filtered by the followed list in "followed" mode.
    if mode == "followed" && !is_reaction {
        let followed: Vec<String> = guard
            .get_meta("followed")
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        return followed.iter().any(|fp| fp == author);
    }
    true
}

/// Applies an incoming event. Runs in the inbound transport loop; any failure
/// is logged and acknowledged so a malformed peer cannot stall the channel.
pub fn handle_incoming(json: &str, from_peer: &str, self_id: &str) -> bool {
    let event: MomentsEvent = match serde_json::from_str(json) {
        Ok(event) => event,
        Err(_) => return false,
    };
    match event {
        MomentsEvent::Pull { viewer } => {
            // This runs on the AUTHOR's machine. `from_peer` is the TLS-
            // authenticated requester (already checked as a confirmed contact
            // by the transport). The claimed `viewer` must match that identity,
            // so a peer cannot request somebody else's filtered snapshot.
            if viewer != from_peer || viewer == self_id {
                return false;
            }
            let Some(store) = store_handle() else {
                return false;
            };
            // Filter with the authenticated peer, against our current policy.
            let mut posts = {
                let Ok(guard) = store.lock() else {
                    return false;
                };
                guard.snapshot_for(from_peer).unwrap_or_default()
            };
            // Newest first; drop older posts until the snapshot fits one frame.
            // Visibility is unchanged, the peer simply receives a recent page
            // and can ask again for more later.
            trim_snapshot(&mut posts, crate::protocol::MAX_MOMENTS_BODY / 2);
            let snapshot = MomentsEvent::Snapshot {
                author: self_id.to_owned(),
                posts,
            };
            send(from_peer, &snapshot)
        }
        MomentsEvent::Snapshot { author, posts } => {
            // A snapshot is only accepted from the TLS-authenticated peer it
            // claims to be, never from ourself, and only from a confirmed contact.
            if author.is_empty() || author != from_peer || author == self_id {
                return false;
            }
            if !is_verified(&author) {
                return false;
            }
            // The whole snapshot belongs to `author`'s bucket. Drop any post
            // that claims a different author (impersonating a third contact)
            // or carries malformed/oversized fields.
            let posts = sanitize_snapshot_posts(&author, posts);
            let new_count = {
                let previous = cache()
                    .lock()
                    .ok()
                    .and_then(|guard| guard.get(&author).cloned())
                    .unwrap_or_default();
                let fresh = posts
                    .iter()
                    .filter(|post| !previous.iter().any(|old| old.id == post.id))
                    .count();
                if let Ok(mut guard) = cache().lock() {
                    guard.insert(author.clone(), posts);
                }
                fresh
            };
            if new_count > 0 && should_badge(&author, false) {
                raise_badge();
            }
            notify_changed();
            true
        }
        MomentsEvent::React { post_id, action } => {
            // Reactions must be written by the author of the post only. A peer
            // that no longer has permission to view the post is rejected.
            let Some(store) = store_handle() else {
                return false;
            };
            let ok = {
                let Ok(guard) = store.lock() else {
                    return false;
                };
                let Some(post) = guard.get(&post_id).ok().flatten() else {
                    return false;
                };
                if !MomentsStore::can_view(&post, from_peer) {
                    return false;
                }
                match action {
                    Reaction::Like => guard.set_like(&post_id, from_peer, true).is_ok(),
                    Reaction::Unlike => guard.set_like(&post_id, from_peer, false).is_ok(),
                    Reaction::Comment { body, reply_to } => guard
                        .add_comment(&post_id, from_peer, &body, &reply_to)
                        .is_ok(),
                }
            };
            if ok {
                broadcast_invalidate(&post_id);
                if should_badge(from_peer, true) {
                    raise_badge();
                }
            }
            ok
        }
        MomentsEvent::Invalidate { post_id } => {
            // Only the verified author of a cached post may invalidate it; an
            // arbitrary peer must not be able to keep wiping another author's
            // cache (and force repeated pulls).
            if from_peer.is_empty() || from_peer == self_id || !is_verified(from_peer) {
                return false;
            }
            if invalidate_cached_post(from_peer, &post_id) {
                notify_changed();
            }
            true
        }
        MomentsEvent::ImageRequest { post_id, image_id } => {
            // Runs on the AUTHOR's machine. Only a confirmed contact that is
            // currently allowed to see the post may obtain a view-sized copy
            // of an image that actually belongs to it.
            let Some(data_url) = ({
                let Some(store) = store_handle() else {
                    return false;
                };
                let Ok(guard) = store.lock() else {
                    return false;
                };
                serve_image_request(&guard, self_id, from_peer, &post_id, &image_id)
            }) else {
                return false;
            };
            send(
                from_peer,
                &MomentsEvent::ImageResponse {
                    post_id,
                    image_id,
                    data_url,
                },
            )
        }
        MomentsEvent::ImageResponse {
            post_id,
            image_id,
            data_url,
        } => {
            if from_peer.is_empty() || from_peer == self_id || !is_verified(from_peer) {
                return false;
            }
            // Only accept an image that belongs to a post we actually cache
            // from that author, and only if it looks like a bounded image
            // data URL — never stash arbitrary strings from a peer.
            if !cached_image_target(from_peer, &post_id, &image_id)
                || !valid_image_data_url(&data_url)
            {
                return false;
            }
            if let Ok(mut guard) = image_cache().lock() {
                guard.insert(image_key(&post_id, &image_id), data_url);
            }
            emit_image(&post_id, &image_id);
            true
        }
    }
}

/// Max raw bytes for a view-sized image before base64 (4/3 expansion) plus the
/// JSON envelope would exceed the 170 KiB MomentsEvent body budget.
const VIEW_IMAGE_BYTES: usize = 96 * 1024;

/// Upper bound for a received `ImageResponse` data URL. Covers the 96 KiB raw
/// budget after base64 expansion, the MIME prefix, and a little headroom.
const MAX_IMAGE_DATA_URL: usize = 192 * 1024;

/// Resolves a viewer's `ImageRequest` on the author's machine. Returns the
/// bounded data URL only when the post is ours, visible to that peer, and the
/// image id is a real attachment of this post (never a traversal path).
fn serve_image_request(
    store: &MomentsStore,
    self_id: &str,
    from_peer: &str,
    post_id: &str,
    image_id: &str,
) -> Option<String> {
    if self_id.is_empty() || from_peer.is_empty() || from_peer == self_id {
        return None;
    }
    let post = store.get(post_id).ok().flatten()?;
    if post.author != self_id || !MomentsStore::can_view(&post, from_peer) {
        return None;
    }
    if !post.images.iter().any(|image| image.id == image_id) {
        return None;
    }
    let path = store.image_path(post_id, image_id).ok()?;
    view_image_data_url(&path).ok()
}

/// True only when `post_id`/`image_id` identify an image of a post we cached
/// from `from_peer`. Used to reject unsolicited `ImageResponse` frames.
fn cached_image_target(from_peer: &str, post_id: &str, image_id: &str) -> bool {
    cache()
        .lock()
        .ok()
        .and_then(|guard| guard.get(from_peer).cloned())
        .map(|posts| {
            posts.iter().any(|post| {
                post.id == post_id && post.images.iter().any(|image| image.id == image_id)
            })
        })
        .unwrap_or(false)
}

fn valid_image_data_url(data_url: &str) -> bool {
    data_url.starts_with("data:image/") && data_url.len() <= MAX_IMAGE_DATA_URL
}

/// Reads a local original and returns a bounded data URL. Small images (and
/// animations) are forwarded verbatim with their real MIME; large stills are
/// rescaled and JPEG-encoded until they fit. The stored file has no extension,
/// so the MIME is detected from magic bytes.
pub fn read_bounded_image(path: &std::path::Path) -> Result<String, String> {
    view_image_data_url(path)
}

fn view_image_data_url(path: &std::path::Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|_| "image missing".to_owned())?;
    if bytes.is_empty() {
        return Err("image empty".into());
    }
    let Some(mime) = image_mime(&bytes) else {
        return Err("not an image".into());
    };
    if bytes.len() <= VIEW_IMAGE_BYTES {
        return Ok(format!("data:{mime};base64,{}", crate::base64::encode(&bytes)));
    }
    // Large animations cannot be re-encoded without losing the animation. An
    // oversized frame would be rejected by the wire, so return an error and
    // let the viewer keep the (animated) thumbnail instead.
    if mime == "image/gif" || mime == "image/webp" {
        if bytes.len() <= VIEW_IMAGE_BYTES * 5 / 4 {
            return Ok(format!("data:{mime};base64,{}", crate::base64::encode(&bytes)));
        }
        return Err("animated image too large".into());
    }
    let mut img = image::load_from_memory(&bytes).map_err(|e| e.to_string())?;
    for max_side in [1600u32, 1200, 900, 640] {
        let (w, h) = (img.width(), img.height());
        let longest = w.max(h);
        if longest > max_side {
            img = img.thumbnail(max_side, max_side);
        }
        let mut buf = std::io::Cursor::new(Vec::new());
        img.write_to(&mut buf, image::ImageFormat::Jpeg)
            .map_err(|e| e.to_string())?;
        if buf.get_ref().len() <= VIEW_IMAGE_BYTES {
            return Ok(format!(
                "data:image/jpeg;base64,{}",
                crate::base64::encode(buf.get_ref())
            ));
        }
    }
    Err("image too large".into())
}

/// Sniffs a real image type from magic bytes. `None` means the bytes are not a
/// supported image and must never be forwarded as a `data:image/...` URL.
fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF89a" || &bytes[..6] == b"GIF87a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.len() >= 4 && &bytes[..4] == b"\x89PNG" {
        Some("image/png")
    } else if bytes.len() >= 3 && &bytes[..3] == b"\xff\xd8\xff" {
        Some("image/jpeg")
    } else if bytes.len() >= 12 && &bytes[4..12] == b"ftypheic" {
        Some("image/heic")
    } else {
        None
    }
}

fn emit_image(post_id: &str, image_id: &str) {
    if let Some(app) = APP.get() {
        let data_url = image_cache()
            .lock()
            .ok()
            .and_then(|guard| guard.get(&image_key(post_id, image_id)).cloned())
            .unwrap_or_default();
        let payload = serde_json::json!({
            "postId": post_id,
            "imageId": image_id,
            "dataUrl": data_url,
        });
        let _ = app.emit("qbird://moments-image", payload);
    }
}

/// Upper bound for one thumbnail data URL in a received snapshot: base64 of
/// `MAX_THUMB_BYTES` plus the MIME prefix and a little headroom.
const MAX_THUMB_DATA_URL: usize = 40 * 1024;

/// Keeps only the posts that really belong to the snapshot's authenticated
/// author and are structurally sound. A peer must not be able to show a post
/// under another contact's name (the UI picks avatar/name from `post.author`),
/// carry traversal-shaped ids, or smuggle non-image `thumb` URLs into `<img>`.
fn sanitize_snapshot_posts(author: &str, posts: Vec<MomentPost>) -> Vec<MomentPost> {
    use crate::moments_store::{is_safe_component, MAX_IMAGES, MAX_TEXT};
    posts
        .into_iter()
        .filter(|post| {
            post.author == author
                && is_safe_component(&post.id)
                && post.text.chars().count() <= MAX_TEXT
                && post.images.len() <= MAX_IMAGES
                && post.images.iter().all(|image| {
                    is_safe_component(&image.id)
                        && (image.thumb.is_empty()
                            || (image.thumb.starts_with("data:image/")
                                && image.thumb.len() <= MAX_THUMB_DATA_URL))
                })
                && post.likes.iter().all(|like| is_safe_component(&like.actor))
                && post
                    .comments
                    .iter()
                    .all(|comment| is_safe_component(&comment.id) && is_safe_component(&comment.actor))
        })
        .collect()
}

/// Shrinks a snapshot to a byte budget by removing the oldest posts (the array
/// is newest-first). A single oversized image thumb is replaced with an empty
/// thumbnail rather than dropping the whole post, so text stays visible.
fn trim_snapshot(posts: &mut Vec<MomentPost>, budget: usize) {
    let size = |items: &[MomentPost]| -> usize {
        serde_json::to_vec(items).map(|v| v.len()).unwrap_or(usize::MAX)
    };
    while posts.len() > 1 && size(posts) > budget {
        posts.pop();
    }
    let still_too_big = size(posts) > budget;
    if still_too_big {
        if let Some(first) = posts.first_mut() {
            for image in &mut first.images {
                image.thumb.clear();
            }
        }
    }
}

fn is_verified(peer: &str) -> bool {
    let Some(app) = APP.get() else {
        return false;
    };
    let Some(state) = app.try_state::<crate::app_state::AppState>() else {
        return false;
    };
    let Ok(guard) = state.store.lock() else {
        return false;
    };
    guard.is_verified(peer).unwrap_or(false)
}

/// Drops one post from the cache bucket owned by `author` and any cached image
/// of it. Other authors' buckets are untouched, so an invalidate from peer A
/// can never evict a post authored by B. Returns whether a cached post was
/// actually removed.
fn invalidate_cached_post(author: &str, post_id: &str) -> bool {
    let removed = cache()
        .lock()
        .ok()
        .map(|mut guard| match guard.get_mut(author) {
            Some(posts) => {
                let before = posts.len();
                posts.retain(|post| post.id != post_id);
                posts.len() != before
            }
            None => false,
        })
        .unwrap_or(false);
    if removed {
        let prefix = format!("{post_id}/");
        if let Ok(mut guard) = image_cache().lock() {
            guard.retain(|key, _| !key.starts_with(&prefix));
        }
    }
    removed
}

/// Returns a copy of the volatile cache for the UI (never touches disk).
pub fn cached_posts() -> Vec<MomentPost> {
    let mut out = Vec::new();
    if let Ok(guard) = cache().lock() {
        for posts in guard.values() {
            out.extend(posts.iter().cloned());
        }
    }
    out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    out
}

/// Clears cached data — called on logout-style flows and tests.
pub fn clear_cache() {
    if let Ok(mut guard) = cache().lock() {
        guard.clear();
    }
}

fn notify_changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("qbird://moments-changed", ());
    }
}

fn raise_badge() {
    if let Some(app) = APP.get() {
        let _ = app.emit("qbird://moments-badge", ());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_roundtrip_preserves_kinds() {
        let event = MomentsEvent::React {
            post_id: "abc".into(),
            action: Reaction::Comment {
                body: "hi".into(),
                reply_to: String::new(),
            },
        };
        let json = serde_json::to_string(&event).unwrap();
        let parsed: MomentsEvent = serde_json::from_str(&json).unwrap();
        match parsed {
            MomentsEvent::React { post_id, action: Reaction::Comment { body, .. } } => {
                assert_eq!(post_id, "abc");
                assert_eq!(body, "hi");
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn invalid_payload_is_rejected() {
        assert!(!handle_incoming("not json", "peer", "self"));
    }

    #[test]
    fn image_events_roundtrip() {
        let event = MomentsEvent::ImageResponse {
            post_id: "p1".into(),
            image_id: "i1".into(),
            data_url: "data:image/jpeg;base64,AAAA".into(),
        };
        let json = serde_json::to_string(&event).unwrap();
        let parsed: MomentsEvent = serde_json::from_str(&json).unwrap();
        match parsed {
            MomentsEvent::ImageResponse {
                post_id,
                image_id,
                data_url,
            } => {
                assert_eq!(post_id, "p1");
                assert_eq!(image_id, "i1");
                assert!(data_url.starts_with("data:image/jpeg"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn comment_reply_accepts_frontend_camel_case() {
        // This is the exact JSON the frontend sends via v1_moments_react.
        let json = r#"{"type":"comment","body":"ok","replyTo":"c1"}"#;
        let action: Reaction = serde_json::from_str(json).unwrap();
        match action {
            Reaction::Comment { body, reply_to } => {
                assert_eq!(body, "ok");
                assert_eq!(reply_to, "c1");
            }
            other => panic!("unexpected action: {other:?}"),
        }
        // snake_case remains accepted for older callers/archives.
        let legacy = r#"{"type":"comment","body":"ok","reply_to":"c2"}"#;
        match serde_json::from_str::<Reaction>(legacy).unwrap() {
            Reaction::Comment { reply_to, .. } => assert_eq!(reply_to, "c2"),
            other => panic!("unexpected action: {other:?}"),
        }
    }

    #[test]
    fn invalidate_only_affects_the_sending_author() {
        let author = "author-invalidate-test";
        let other = "other-invalidate-test";
        let post = |id: &str| MomentPost {
            id: id.into(),
            author: author.into(),
            text: "x".into(),
            visibility: "public".into(),
            groups: vec![],
            allowed: vec![],
            images: vec![],
            likes: vec![],
            comments: vec![],
            created_at: 1,
            deleted_at: None,
        };
        {
            let mut guard = cache().lock().unwrap();
            guard.insert(author.into(), vec![post("p-keep"), post("p-drop")]);
            guard.insert(other.into(), vec![post("p-drop")]);
        }
        image_cache()
            .lock()
            .unwrap()
            .insert("p-drop/thumb".into(), "data:image/png;base64,AAAA".into());

        // A different peer cannot evict someone else's cached post.
        assert!(!invalidate_cached_post(other, "p-keep"));
        let guard = cache().lock().unwrap();
        assert_eq!(guard.get(author).unwrap().len(), 2);
        drop(guard);

        // The owning author can drop exactly their post; other buckets remain.
        assert!(invalidate_cached_post(author, "p-drop"));
        let guard = cache().lock().unwrap();
        let mine = guard.get(author).cloned().unwrap_or_default();
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].id, "p-keep");
        assert_eq!(guard.get(other).unwrap().len(), 1);
        drop(guard);
        assert!(image_cache().lock().unwrap().get("p-drop/thumb").is_none());

        // Nothing left to drop on a second call.
        assert!(!invalidate_cached_post(author, "p-drop"));

        if let Ok(mut guard) = cache().lock() {
            guard.remove(author);
            guard.remove(other);
        }
    }

    #[test]
    fn mime_detected_from_magic_bytes() {
        assert_eq!(image_mime(b"GIF89a........"), Some("image/gif"));
        assert_eq!(image_mime(b"RIFF....WEBP.."), Some("image/webp"));
        assert_eq!(image_mime(b"\x89PNG\r\n\x1a\n"), Some("image/png"));
        assert_eq!(image_mime(b"\xff\xd8\xff\xe0...."), Some("image/jpeg"));
        assert_eq!(image_mime(b"....ftypheic..."), Some("image/heic"));
        assert_eq!(image_mime(b"unknown"), None);
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qbird-moments-sync-{}-{}",
            name,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn png_input() -> crate::moments_store::ImageInput {
        let bytes = b"\x89PNG\r\n\x1a\nTINY";
        crate::moments_store::ImageInput {
            name: "a.png".into(),
            thumb: "data:image/png;base64,AAAA".into(),
            data_url: format!("data:image/png;base64,{}", crate::base64::encode(bytes)),
        }
    }

    fn public_post(images: Vec<crate::moments_store::ImageInput>) -> crate::moments_store::NewMoment {
        crate::moments_store::NewMoment {
            text: "hi".into(),
            visibility: "public".into(),
            groups: vec![],
            allowed: vec![],
            images,
        }
    }

    #[test]
    fn serve_image_request_only_serves_real_attachments() {
        let dir = temp_dir("serve");
        let store = MomentsStore::open(&dir).unwrap();
        // A PNG-headed file outside the attachments folder: a traversal that
        // bypassed id validation would happily forward it.
        std::fs::write(dir.join("identity.bin"), b"\x89PNG\r\n\x1a\nSECRET").unwrap();

        let post = store.create("alice", &public_post(vec![png_input()])).unwrap();
        let other = store.create("alice", &public_post(vec![png_input()])).unwrap();
        let image_id = post.images[0].id.clone();

        let url = serve_image_request(&store, "alice", "bob", &post.id, &image_id)
            .expect("legitimate image is served");
        assert!(url.starts_with("data:image/png;base64,"));

        // Traversal-shaped image ids and post ids are rejected.
        assert!(serve_image_request(
            &store,
            "alice",
            "bob",
            &post.id,
            "../../identity.bin"
        )
        .is_none());
        assert!(serve_image_request(
            &store,
            "alice",
            "bob",
            "../../moments_attachments",
            "identity.bin"
        )
        .is_none());
        assert!(serve_image_request(&store, "alice", "bob", "../../..", "identity.bin").is_none());

        // An image id belonging to another post is rejected.
        assert!(serve_image_request(
            &store,
            "alice",
            "bob",
            &post.id,
            &other.images[0].id
        )
        .is_none());

        // Not our post, or a self-request: rejected.
        assert!(serve_image_request(&store, "carol", "bob", &post.id, &image_id).is_none());
        assert!(serve_image_request(&store, "alice", "alice", &post.id, &image_id).is_none());
        assert!(serve_image_request(&store, "alice", "", &post.id, &image_id).is_none());
    }

    #[test]
    fn view_image_rejects_non_image_bytes() {
        let dir = temp_dir("nonimage");
        let path = dir.join("fake");
        std::fs::write(&path, b"not an image at all").unwrap();
        assert!(view_image_data_url(&path).is_err());
        // A stored attachment that is not an image is never forwarded.
        let store = MomentsStore::open(&dir).unwrap();
        let input = crate::moments_store::ImageInput {
            name: "x.txt".into(),
            thumb: "data:image/png;base64,AAAA".into(),
            data_url: format!("data:image/png;base64,{}", crate::base64::encode(b"plain text")),
        };
        let post = store.create("alice", &public_post(vec![input])).unwrap();
        assert!(serve_image_request(
            &store,
            "alice",
            "bob",
            &post.id,
            &post.images[0].id
        )
        .is_none());
    }

    #[test]
    fn only_bounded_image_responses_are_accepted() {
        assert!(valid_image_data_url("data:image/png;base64,AAAA"));
        assert!(!valid_image_data_url("data:text/html;base64,AAAA"));
        assert!(!valid_image_data_url("javascript:alert(1)"));
        assert!(!valid_image_data_url(&format!(
            "data:image/png;base64,{}",
            "A".repeat(MAX_IMAGE_DATA_URL)
        )));
    }

    #[test]
    fn cached_image_must_belong_to_a_cached_post() {
        let store = MomentsStore::open(&temp_dir("target")).unwrap();
        let post = store.create("carol-sync-test", &public_post(vec![png_input()])).unwrap();
        let peer = "carol-sync-test";
        {
            let mut guard = cache().lock().unwrap();
            guard.insert(peer.to_owned(), vec![post.clone()]);
        }
        assert!(cached_image_target(peer, &post.id, &post.images[0].id));
        assert!(!cached_image_target(peer, &post.id, "deadbeef"));
        assert!(!cached_image_target(peer, "other-post", &post.images[0].id));
        assert!(!cached_image_target("someone-else", &post.id, &post.images[0].id));
        if let Ok(mut guard) = cache().lock() {
            guard.remove(peer);
        }
    }

    fn snapshot_post(id: &str, author: &str) -> MomentPost {
        MomentPost {
            id: id.into(),
            author: author.into(),
            text: "hello".into(),
            visibility: "friends".into(),
            groups: vec![],
            allowed: vec![],
            images: vec![],
            likes: vec![],
            comments: vec![],
            created_at: 1,
            deleted_at: None,
        }
    }

    #[test]
    fn snapshot_posts_must_belong_to_the_sending_author() {
        // Regression: a verified friend could plant a post authored by a third
        // contact; the UI renders avatar/name from `post.author`.
        let mine = snapshot_post("abc123", "alice");
        let spoofed = snapshot_post("def456", "carol");
        let kept = sanitize_snapshot_posts("alice", vec![mine.clone(), spoofed]);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, mine.id);
        assert!(kept.iter().all(|post| post.author == "alice"));
    }

    #[test]
    fn snapshot_posts_drop_malformed_ids_and_unsafe_thumbs() {
        let mut image_bad = snapshot_post("post-img", "alice");
        image_bad.images.push(crate::moments_store::PostImage {
            id: "../escape".into(),
            position: 0,
            name: "x.png".into(),
            sha256: String::new(),
            thumb: "data:image/jpeg;base64,AAAA".into(),
        });
        let mut thumb_js = snapshot_post("post-thumb", "alice");
        thumb_js.images.push(crate::moments_store::PostImage {
            id: "img1".into(),
            position: 0,
            name: "x.jpg".into(),
            sha256: String::new(),
            thumb: "javascript:alert(1)".into(),
        });
        let mut traversal = snapshot_post("../post", "alice");
        traversal.id = "../post".into();
        let mut too_many = snapshot_post("post-many", "alice");
        for i in 0..(crate::moments_store::MAX_IMAGES + 1) {
            too_many.images.push(crate::moments_store::PostImage {
                id: format!("img{i}"),
                position: i as i32,
                name: "x.png".into(),
                sha256: String::new(),
                thumb: "data:image/jpeg;base64,AAAA".into(),
            });
        }
        let mut bad_actor = snapshot_post("post-actor", "alice");
        bad_actor.likes.push(crate::moments_store::MomentLike {
            actor: "bad actor".into(),
            created_at: 1,
        });
        let mut bad_comment = snapshot_post("post-comment", "alice");
        bad_comment.comments.push(crate::moments_store::MomentComment {
            id: "../c1".into(),
            actor: "bob".into(),
            body: "hi".into(),
            reply_to: String::new(),
            created_at: 1,
            deleted_at: None,
        });
        let good = snapshot_post("post-good", "alice");

        let kept = sanitize_snapshot_posts(
            "alice",
            vec![image_bad, thumb_js, traversal, too_many, bad_actor, bad_comment, good],
        );
        assert_eq!(kept.len(), 1, "only the well-formed post survives");
        assert_eq!(kept[0].id, "post-good");
    }
}
