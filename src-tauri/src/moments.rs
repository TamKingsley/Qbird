//! Tauri command layer for the experimental friend-circle (moments) feature.
//!
//! Own posts are written to `moments_store::MomentsStore`; other people's posts
//! live only in the volatile cache inside `moments_sync`. This module never
//! touches the chat `Store` directly — contact lookups go through `AppState`.
//! Removing the feature means dropping this file, `moments_store.rs`,
//! `moments_sync.rs`, the frontend entry points and the thin main-app seams.

use crate::moments_store::{ImageInput, MomentPost, MomentsStore, NewMoment};
use crate::moments_sync::{self, MomentsEvent, Reaction};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

/// Managed state. `None` means moments.db could not be opened: the feature is
/// disabled but the rest of the chat app keeps running.
pub struct MomentsState(pub Option<Arc<Mutex<MomentsStore>>>);

fn store<'a>(
    state: &'a tauri::State<'_, MomentsState>,
) -> Result<std::sync::MutexGuard<'a, MomentsStore>, String> {
    let inner = state
        .0
        .as_ref()
        .ok_or_else(|| "好友圈存储不可用".to_owned())?;
    inner.lock().map_err(|_| "好友圈存储不可用".to_owned())
}

fn self_fingerprint(app_state: &tauri::State<'_, crate::app_state::AppState>) -> String {
    app_state.identity.fingerprint()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MomentsSettings {
    pub notify_mode: String,
    pub followed: Vec<String>,
}

#[tauri::command]
pub fn v1_moments_settings(
    state: tauri::State<'_, MomentsState>,
) -> Result<MomentsSettings, String> {
    let guard = store(&state)?;
    let notify_mode = guard
        .get_meta("notify_mode")?
        .unwrap_or_else(|| "all".into());
    let followed: Vec<String> = guard
        .get_meta("followed")?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    Ok(MomentsSettings {
        notify_mode,
        followed,
    })
}

#[tauri::command]
pub fn v1_moments_set_settings(
    state: tauri::State<'_, MomentsState>,
    notify_mode: String,
    followed: Vec<String>,
) -> Result<(), String> {
    if !matches!(notify_mode.as_str(), "all" | "followed" | "off") {
        return Err("提醒方式无效".into());
    }
    let guard = store(&state)?;
    guard.set_meta("notify_mode", &notify_mode)?;
    guard.set_meta(
        "followed",
        &serde_json::to_string(&followed).unwrap_or_else(|_| "[]".into()),
    )?;
    Ok(())
}

/// Own posts plus the volatile cache of friends' posts, newest first.
#[tauri::command]
pub fn v1_moments_list(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
) -> Result<Vec<MomentPost>, String> {
    let me = self_fingerprint(&app_state);
    let mut posts = store(&state)?.list()?;
    let mut all = posts.clone();
    all.extend(moments_sync::cached_posts());
    all.retain(|post| post.author == me || post.deleted_at.is_none());
    all.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    // `posts` is only used to keep the borrow obvious; the merged list is the
    // single shape the UI needs.
    let _ = &mut posts;
    Ok(all)
}

#[tauri::command]
pub fn v1_moments_publish(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    text: String,
    visibility: String,
    groups: Vec<String>,
    allowed: Vec<String>,
    images: Vec<ImageInput>,
) -> Result<MomentPost, String> {
    let me = self_fingerprint(&app_state);
    // Freeze group names to member fingerprints so visibility is enforced by
    // the same identity the P2P layer authenticates.
    let groups = if visibility == "groups" {
        resolve_group_fingerprints(&app_state, &groups)
    } else {
        groups
    };
    let input = NewMoment {
        text,
        visibility,
        groups,
        allowed,
        images,
    };
    let post = store(&state)?.create(&me, &input)?;
    // New posts propagate lazily: peers pull on open. No push of full content.
    Ok(post)
}

#[tauri::command]
pub fn v1_moments_set_visibility(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    id: String,
    visibility: String,
    groups: Vec<String>,
    allowed: Vec<String>,
) -> Result<(), String> {
    let groups = if visibility == "groups" {
        resolve_group_fingerprints(&app_state, &groups)
    } else {
        groups
    };
    store(&state)?.set_visibility(&id, &visibility, &groups, &allowed)?;
    // The author's new policy takes effect immediately: tell peers to drop
    // their cached copy so a stale snapshot cannot keep showing a now-private
    // post.
    moments_sync::broadcast_invalidate(&id);
    Ok(())
}

#[tauri::command]
pub fn v1_moments_delete(
    state: tauri::State<'_, MomentsState>,
    id: String,
) -> Result<(), String> {
    store(&state)?.soft_delete(&id)?;
    moments_sync::broadcast_invalidate(&id);
    Ok(())
}

/// React to a post. Own posts are written locally; a friend's post sends a
/// control event to its author, who validates permission and writes it there.
#[tauri::command]
pub fn v1_moments_react(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    post_id: String,
    action: Reaction,
) -> Result<(), String> {
    let me = self_fingerprint(&app_state);
    let author = {
        let guard = store(&state)?;
        guard
            .get(&post_id)?
            .map(|post| post.author)
            .or_else(|| {
                moments_sync::cached_posts()
                    .into_iter()
                    .find(|post| post.id == post_id)
                    .map(|post| post.author)
            })
            .ok_or_else(|| "动态不存在或已过期".to_owned())?
    };
    if author == me {
        let guard = store(&state)?;
        match &action {
            Reaction::Like => guard.set_like(&post_id, &me, true)?,
            Reaction::Unlike => guard.set_like(&post_id, &me, false)?,
            Reaction::Comment { body, reply_to } => {
                guard.add_comment(&post_id, &me, body, reply_to)?;
            }
        }
        moments_sync::broadcast_invalidate(&post_id);
        return Ok(());
    }
    let event = MomentsEvent::React { post_id, action };
    if !moments_sync::send(&author, &event) {
        return Err("发送互动失败，请稍后重试".into());
    }
    Ok(())
}

#[tauri::command]
pub fn v1_moments_delete_comment(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    post_id: String,
    comment_id: String,
) -> Result<(), String> {
    let me = self_fingerprint(&app_state);
    store(&state)?.delete_comment(&post_id, &comment_id, &me)?;
    moments_sync::broadcast_invalidate(&post_id);
    Ok(())
}

/// Pull a fresh snapshot from every confirmed contact. The author filters by
/// our fingerprint and the post's current visibility, so private posts never
/// arrive. Results land in the volatile cache only.
#[tauri::command]
pub fn v1_moments_refresh(
    app_state: tauri::State<'_, crate::app_state::AppState>,
) -> Result<usize, String> {
    let me = self_fingerprint(&app_state);
    let peers: Vec<String> = {
        let guard = state_store(&app_state)?;
        guard
            .list_contacts()
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter(|contact| contact.trust_state == "verified")
            .map(|contact| contact.fingerprint)
            .collect()
    };
    let mut reached = 0usize;
    for peer in peers {
        let event = MomentsEvent::Pull {
            viewer: me.clone(),
        };
        if moments_sync::send(&peer, &event) {
            reached += 1;
        }
    }
    Ok(reached)
}

fn state_store<'a>(
    app_state: &'a tauri::State<'_, crate::app_state::AppState>,
) -> Result<std::sync::MutexGuard<'a, crate::storage::Store>, String> {
    app_state
        .store
        .lock()
        .map_err(|_| "本地存储不可用".to_owned())
}

/// Resolves selected group *names* to the fingerprints of the verified
/// contacts in those groups. Group labels are a local-only concept, so the
/// author freezes them into fingerprints at publish time: the viewer is then
/// matched by the identity the transport already authenticated.
fn resolve_group_fingerprints(
    app_state: &tauri::State<'_, crate::app_state::AppState>,
    groups: &[String],
) -> Vec<String> {
    if groups.is_empty() {
        return Vec::new();
    }
    let Ok(guard) = state_store(app_state) else {
        return Vec::new();
    };
    let Ok(contacts) = guard.list_contacts() else {
        return Vec::new();
    };
    contacts
        .into_iter()
        .filter(|c| c.trust_state == "verified")
        .filter(|c| {
            c.category
                .as_ref()
                .map(|cat| groups.iter().any(|g| g == cat))
                .unwrap_or(false)
        })
        .map(|c| c.fingerprint)
        .collect()
}

/// Marks the current cache as seen, clearing the sidebar badge.
#[tauri::command]
pub fn v1_moments_mark_seen(
    state: tauri::State<'_, MomentsState>,
) -> Result<(), String> {
    let seen = crate::moments_store::now_secs();
    store(&state)?.set_meta("last_seen", &seen.to_string())?;
    Ok(())
}

/// Path to an original image for a post we authored. Used by the standalone
/// window only after checking the post belongs to the local identity.
#[tauri::command]
pub fn v1_moments_image_path(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    post_id: String,
    image_id: String,
) -> Result<String, String> {
    let me = self_fingerprint(&app_state);
    let guard = store(&state)?;
    let Some(post) = guard.get(&post_id)? else {
        return Err("动态不存在".into());
    };
    if post.author != me {
        return Err("只能打开自己发布的原图".into());
    }
    guard
        .image_path(&post_id, &image_id)
        .map(|path| path.to_string_lossy().into_owned())
}

/// Reads a local image file into a data URL for the composer. The path comes
/// from the native file dialog on the frontend; a size cap keeps IPC bounded.
/// HEIC/HEIF is decoded to a bounded JPEG here with the pure-Rust heifer
/// decoder, so the webview never needs a WebAssembly codec.
#[tauri::command]
pub fn v1_moments_read_image(path: String) -> Result<String, String> {
    use std::path::Path;
    let bytes = std::fs::read(&path).map_err(|_| "无法读取图片".to_owned())?;
    if bytes.is_empty() || bytes.len() > 12 * 1024 * 1024 {
        return Err("图片过大或为空".into());
    }
    let ext = Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let is_heic = matches!(ext.as_str(), "heic" | "heif") || is_heic_bytes(&bytes);
    if is_heic {
        let jpeg = decode_heic_to_jpeg(&bytes)?;
        return Ok(format!("data:image/jpeg;base64,{}", crate::base64::encode(&jpeg)));
    }
    // Trust the extension for ordinary formats; magic-byte sniffing is done
    // when the bounded view image is produced.
    let mime = match ext.as_str() {
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "jpeg" | "jpg" => "image/jpeg",
        _ => "image/jpeg",
    };
    Ok(format!("data:{mime};base64,{}", crate::base64::encode(&bytes)))
}

fn is_heic_bytes(bytes: &[u8]) -> bool {
    bytes.len() > 12
        && &bytes[4..8] == b"ftyp"
        && matches!(&bytes[8..12], b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1")
}

/// Decodes a HEIC/HEIF image with the pure-Rust decoder and re-encodes it as
/// JPEG. Both dimensions and the encoded size are bounded so a huge phone photo
/// cannot cross IPC or bloat the post.
fn decode_heic_to_jpeg(bytes: &[u8]) -> Result<Vec<u8>, String> {
    const MAX_EDGE: u32 = 2048;
    const MAX_JPEG_BYTES: usize = 8 * 1024 * 1024;
    // Fall back to coded colors for HDR/unsupported ICC files instead of
    // rejecting photos that the old WebAssembly decoder accepted.
    let options = heifer::Options::new().with_fallback_to_coded_color(true);
    let decoded = heifer::decode_srgb_with_options(bytes, &options)
        .map_err(|_| "无法解码 HEIC 图片".to_owned())?;
    let (width, height) = (decoded.width, decoded.height);
    if width == 0 || height == 0 {
        return Err("HEIC 图片尺寸无效".into());
    }
    let rgb = decoded.to_rgb8();
    let mut img = image::RgbImage::from_raw(width, height, rgb)
        .ok_or_else(|| "HEIC 图片尺寸无效".to_owned())?;
    let longest = width.max(height);
    if longest > MAX_EDGE {
        let scale = MAX_EDGE as f64 / longest as f64;
        let new_w = ((width as f64 * scale).round() as u32).max(1);
        let new_h = ((height as f64 * scale).round() as u32).max(1);
        img = image::imageops::resize(&img, new_w, new_h, image::imageops::FilterType::Lanczos3);
    }
    let mut out = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90);
    encoder
        .encode_image(&img)
        .map_err(|_| "无法转换 HEIC 图片".to_owned())?;
    if out.is_empty() || out.len() > MAX_JPEG_BYTES {
        return Err("HEIC 图片过大".into());
    }
    Ok(out)
}

/// Converts a pasted/dropped HEIC/HEIF blob into a JPEG data URL. Mirrors the
/// file-dialog path so the composer supports HEIC without any web codec.
#[tauri::command]
pub fn v1_moments_convert_heic(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.is_empty() || bytes.len() > 12 * 1024 * 1024 {
        return Err("图片过大或为空".into());
    }
    if !is_heic_bytes(&bytes) {
        return Err("仅支持 HEIC/HEIF 图片".into());
    }
    let jpeg = decode_heic_to_jpeg(&bytes)?;
    Ok(format!("data:image/jpeg;base64,{}", crate::base64::encode(&jpeg)))
}

/// Opens a full image from one of our own posts, bounded to one control frame.
/// FE uses this for the author's own images; other people's images come from
/// the volatile cache filled by `ImageResponse`.
#[tauri::command]
pub fn v1_moments_original_image(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    post_id: String,
    image_id: String,
) -> Result<String, String> {
    let me = self_fingerprint(&app_state);
    let guarded = {
        let guard = store(&state)?;
        let post = guard.get(&post_id)?;
        if post.as_ref().map(|p| p.author.clone()) != Some(me.clone()) {
            return Err("只能打开自己发布的原图".into());
        }
        guard.image_path(&post_id, &image_id)?
    };
    moments_sync::read_bounded_image(&guarded)
}

/// Returns a view-sized image previously fetched from the author, if any.
#[tauri::command]
pub fn v1_moments_cached_image(post_id: String, image_id: String) -> Option<String> {
    moments_sync::cached_image(&post_id, &image_id)
}

/// Asks the author for a view-sized copy of an image we are allowed to see.
#[tauri::command]
pub fn v1_moments_request_image(
    app_state: tauri::State<'_, crate::app_state::AppState>,
    post_id: String,
    image_id: String,
) -> Result<(), String> {
    let me = self_fingerprint(&app_state);
    if moments_sync::request_image(&post_id, &image_id, &me) {
        Ok(())
    } else {
        Err("作者暂时不在线，已显示缩略图".into())
    }
}

fn archive_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| "无法定位数据目录".to_owned())?
        .join(name))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MomentsArchiveInfo {
    pub format: u32,
    pub exporter: String,
    pub exported_at: i64,
    pub post_count: usize,
    pub matches_identity: bool,
}

/// Exports own moments to a JSON archive bound to the current identity
/// fingerprint. Thumbnails are embedded; original image files are not.
#[tauri::command]
pub fn v1_moments_export(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    app: tauri::AppHandle,
    path: Option<String>,
) -> Result<String, String> {
    let me = self_fingerprint(&app_state);
    let guard = store(&state)?;
    let mut json = guard.export_json()?;
    // Inject the exporter fingerprint into the envelope before writing.
    let mut value: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| e.to_string())?;
    value["exporter"] = serde_json::Value::String(me.clone());
    json = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
    let destination = match path {
        Some(path) => PathBuf::from(path),
        None => archive_path(&app, "moments-archive.json")?,
    };
    std::fs::write(&destination, json).map_err(|_| "归档写入失败".to_owned())?;
    Ok(destination.to_string_lossy().into_owned())
}

/// Inspects an archive without importing it, so the UI can show the bound
/// fingerprint and ask for confirmation before any data is touched.
#[tauri::command]
pub fn v1_moments_inspect_archive(
    app_state: tauri::State<'_, crate::app_state::AppState>,
    path: String,
) -> Result<MomentsArchiveInfo, String> {
    let me = self_fingerprint(&app_state);
    let raw = std::fs::read_to_string(&path).map_err(|_| "无法读取归档".to_owned())?;
    let value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|_| "归档格式无效".to_owned())?;
    let format = value.get("format").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let exporter = value
        .get("exporter")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_owned();
    let exported_at = value
        .get("exportedAt")
        .or_else(|| value.get("exported_at"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let post_count = value
        .get("posts")
        .and_then(|v| v.as_array())
        .map(|v| v.len())
        .unwrap_or(0);
    Ok(MomentsArchiveInfo {
        format,
        exporter: exporter.clone(),
        exported_at,
        post_count,
        matches_identity: exporter == me,
    })
}

/// Imports an archive only when its exporter fingerprint matches this identity.
#[tauri::command]
pub fn v1_moments_import_archive(
    state: tauri::State<'_, MomentsState>,
    app_state: tauri::State<'_, crate::app_state::AppState>,
    path: String,
) -> Result<usize, String> {
    let me = self_fingerprint(&app_state);
    let raw = std::fs::read_to_string(&path).map_err(|_| "无法读取归档".to_owned())?;
    let count = store(&state)?.import_json(&raw, &me)?;
    notify_changed(&app_state);
    Ok(count)
}

fn notify_changed(app_state: &tauri::State<'_, crate::app_state::AppState>) {
    // Best effort: an import refresh is cosmetic; if no app handle is cached
    // the UI re-renders on its next pull anyway.
    if let Some(app) = moments_sync::app_handle() {
        let _ = app.emit("qbird://moments-changed", ());
    }
    let _ = app_state;
}

/// Opens (or focuses) the standalone moments window. Async because building a
/// webview blocks on the main-thread ready event.
#[tauri::command]
pub async fn v1_moments_open_window(app: tauri::AppHandle) -> Result<(), String> {
    const LABEL: &str = "moments";
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|error| error.to_string())?;
    const SIZE_KEY: &str = "ui_win_moments";
    const DEF_W: f64 = 1000.0;
    const DEF_H: f64 = 760.0;
    const MIN_W: f64 = 720.0;
    const MIN_H: f64 = 520.0;
    let (saved_w, saved_h) =
        crate::app_state::saved_window_size(&app, SIZE_KEY).unwrap_or((DEF_W, DEF_H));
    let (win_w, win_h) =
        crate::app_state::fit_window_to_work_area(&app, saved_w, saved_h, MIN_W, MIN_H);
    let mut builder = WebviewWindowBuilder::new(
        &app,
        LABEL,
        tauri::WebviewUrl::App("moments.html".into()),
    )
    .title("好友圈")
    .inner_size(win_w, win_h)
    .min_inner_size(MIN_W, MIN_H)
    .icon(icon)
    .map_err(|error| error.to_string())?;
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(position), Ok(size)) = (main.outer_position(), main.outer_size()) {
            let x = (position.x as f64) + ((size.width as f64) - win_w) / 2.0;
            let y = (position.y as f64) + ((size.height as f64) - win_h) / 2.0;
            builder = builder.position(x.max(0.0), y.max(0.0));
        }
    }
    let window = builder
        .build()
        .map_err(|error| {
            crate::log_error!("创建好友圈窗口失败: {error}");
            error.to_string()
        })?;
    let app_for_size = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Resized(size) = event {
            let scale = app_for_size
                .primary_monitor()
                .ok()
                .flatten()
                .map(|m| m.scale_factor())
                .unwrap_or(1.0);
            let lw = size.width as f64 / scale;
            let lh = size.height as f64 / scale;
            if lw >= MIN_W && lh >= MIN_H {
                crate::app_state::save_window_size(&app_for_size, SIZE_KEY, lw, lh);
            }
        }
    });
    Ok(())
}

use tauri::WebviewWindowBuilder;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heic_detection_requires_an_image_brand() {
        assert!(is_heic_bytes(b"....ftypheic...."));
        assert!(is_heic_bytes(b"....ftypmif1...."));
        assert!(!is_heic_bytes(b"....ftypisom...."));
        assert!(!is_heic_bytes(b"too short"));
    }

    #[test]
    fn corrupt_heic_is_rejected_without_panicking() {
        let mut bytes = b"....ftypheic".to_vec();
        bytes.extend_from_slice(&[0; 64]);
        assert!(decode_heic_to_jpeg(&bytes).is_err());
    }

    #[test]
    fn convert_command_rejects_non_heic_bytes() {
        assert!(v1_moments_convert_heic(b"\x89PNG\r\n\x1a\n".to_vec()).is_err());
    }
}
