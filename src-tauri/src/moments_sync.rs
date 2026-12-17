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
            .find(|post| post.id == post_id)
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
            if let Ok(mut guard) = cache().lock() {
                for posts in guard.values_mut() {
                    posts.retain(|post| post.id != post_id);
                }
            }
            let _ = image_cache()
                .lock()
                .map(|mut guard| guard.retain(|key, _| !key.starts_with(&format!("{post_id}/"))));
            notify_changed();
            true
        }
        MomentsEvent::ImageRequest { post_id, image_id } => {
            // Runs on the AUTHOR's machine. Only a confirmed contact that is
            // currently allowed to see the post may obtain a view-sized copy.
            let data_url = {
                let Some(store) = store_handle() else {
                    return false;
                };
                let Ok(guard) = store.lock() else {
                    return false;
                };
                let Ok(Some(post)) = guard.get(&post_id) else {
                    return false;
                };
                if post.author != self_id || !MomentsStore::can_view(&post, from_peer) {
                    return false;
                }
                let path = guard.image_path(&post_id, &image_id);
                match view_image_data_url(&path) {
                    Ok(url) => url,
                    Err(_) => return false,
                }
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
            // Only accept an image for a post we actually cache from that author.
            let belongs = cache()
                .lock()
                .ok()
                .and_then(|guard| guard.get(from_peer).cloned())
                .map(|posts| posts.iter().any(|p| p.id == post_id))
                .unwrap_or(false);
            if !belongs {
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
    let mime = image_mime(&bytes);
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

fn image_mime(bytes: &[u8]) -> &'static str {
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF89a" || &bytes[..6] == b"GIF87a") {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.len() >= 4 && &bytes[..4] == b"\x89PNG" {
        "image/png"
    } else if bytes.len() >= 3 && &bytes[..3] == b"\xff\xd8\xff" {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[4..12] == b"ftypheic" {
        "image/heic"
    } else {
        "image/jpeg"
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
    fn mime_detected_from_magic_bytes() {
        assert_eq!(image_mime(b"GIF89a........"), "image/gif");
        assert_eq!(image_mime(b"RIFF....WEBP.."), "image/webp");
        assert_eq!(image_mime(b"\x89PNG\r\n\x1a\n"), "image/png");
        assert_eq!(image_mime(b"\xff\xd8\xff\xe0...."), "image/jpeg");
        assert_eq!(image_mime(b"....ftypheic..."), "image/heic");
        assert_eq!(image_mime(b"unknown"), "image/jpeg");
    }
}
