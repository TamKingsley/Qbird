//! Tauri command layer for QRoost (experimental shared directories).
//!
//! Shares and grants live in the main SQLite database (schema v39/v40). The
//! owner side serves listings and files over the existing authenticated chat
//! transport; the requester side asks a peer for its shares and browses,
//! downloads or uploads through the same connection. All filesystem checks use
//! `std::fs` so the module stays portable across platforms.

use crate::app_state::AppState;
use crate::protocol::QroostEntry;
use crate::storage::{QroostGrant, QroostReceivedCache, QroostShare};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, WebviewWindowBuilder};

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_secs() as i64).unwrap_or(0)
}

fn lock_store<'a>(state: &'a tauri::State<'_, AppState>) -> Result<std::sync::MutexGuard<'a, crate::storage::Store>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())
}

#[derive(Serialize)]
pub struct QroostGrantView {
    #[serde(flatten)]
    pub grant: QroostGrant,
    pub display_name: String,
}

#[derive(Serialize)]
pub struct QroostShareView {
    #[serde(flatten)]
    pub share: QroostShare,
    pub grants: Vec<QroostGrantView>,
}

#[derive(Serialize)]
pub struct QroostReceivedView {
    pub owner: String,
    pub owner_name: String,
    #[serde(flatten)]
    pub share: QroostReceivedCache,
}

#[derive(Serialize)]
pub struct QroostBrowseView {
    pub entries: Vec<QroostEntry>,
}

#[derive(Serialize)]
pub struct QroostDownloadView {
    pub size: u64,
    pub sha256: String,
    pub path: String,
}

#[tauri::command]
pub fn v1_qroost_list_shares(state: tauri::State<'_, AppState>) -> Result<Vec<QroostShareView>, String> {
    let store = lock_store(&state)?;
    let contacts = store.list_contacts().map_err(|_| "无法读取联系人".to_owned())?;
    let groups = store.list_groups(&state.identity.fingerprint()).map_err(|_| "无法读取群列表".to_owned())?;
    let mut views = Vec::new();
    for share in store.qroost_list_shares().map_err(|_| "无法读取共享列表".to_owned())? {
        let grants = store.qroost_grants(&share.id).map_err(|_| "无法读取授权".to_owned())?;
        let grants = grants.into_iter().map(|grant| {
            let display_name = if grant.principal_kind == "peer" {
                contacts.iter().find(|contact| contact.fingerprint == grant.principal)
                    .map(|contact| contact.remark.clone().filter(|name| !name.trim().is_empty())
                        .unwrap_or_else(|| contact.display_name.clone()))
                    .unwrap_or_else(|| "未知联系人".to_owned())
            } else {
                groups.iter().find(|group| group.id == grant.principal)
                    .map(|group| group.name.clone()).unwrap_or_else(|| "未知群".to_owned())
            };
            QroostGrantView { grant, display_name }
        }).collect();
        views.push(QroostShareView { share, grants });
    }
    Ok(views)
}

/// Creates a share for an existing local directory. The path stays on this
/// machine; only the display name is ever shared over the wire.
#[tauri::command]
pub fn v1_qroost_create_share(state: tauri::State<'_, AppState>, name: String, path: String) -> Result<QroostShare, String> {
    let path = path.trim();
    if path.is_empty() || path.len() > 240 || !Path::new(path).is_dir() {
        return Err("请选择一个存在的目录".into());
    }
    lock_store(&state)?.qroost_create_share(&name, path, now())
        .map_err(|_| "该目录已在共享中，或名称无效".to_owned())
}

#[tauri::command]
pub fn v1_qroost_update_share(state: tauri::State<'_, AppState>, id: String, name: String, active: bool)
    -> Result<bool, String> {
    lock_store(&state)?.qroost_update_share(&id, &name, active, now())
        .map_err(|_| "无法保存共享设置".to_owned())
}

#[tauri::command]
pub fn v1_qroost_delete_share(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    lock_store(&state)?.qroost_delete_share(&id).map_err(|_| "无法删除共享".to_owned())
}

#[tauri::command]
pub fn v1_qroost_grants(state: tauri::State<'_, AppState>, share_id: String) -> Result<Vec<QroostGrant>, String> {
    lock_store(&state)?.qroost_grants(&share_id).map_err(|_| "无法读取授权列表".to_owned())
}

/// Creates or updates one grant. Only verified contacts can receive a peer
/// grant; a group grant is accepted only when the current identity owns it.
#[tauri::command]
pub fn v1_qroost_set_grant(
    state: tauri::State<'_, AppState>, share_id: String, principal_kind: String, principal: String,
    permission: String, quota_bytes: i64,
) -> Result<QroostGrant, String> {
    let self_id = state.identity.fingerprint();
    lock_store(&state)?.qroost_set_grant(&self_id, &share_id, &principal_kind, &principal, &permission, quota_bytes, now())
        .map_err(|_| "无法保存授权：对象必须是已确认联系人；群共享只能由群主创建".to_owned())
}

#[tauri::command]
pub fn v1_qroost_remove_grant(
    state: tauri::State<'_, AppState>, share_id: String, principal_kind: String, principal: String,
) -> Result<bool, String> {
    lock_store(&state)?.qroost_remove_grant(&share_id, &principal_kind, &principal, now())
        .map_err(|_| "无法移除授权".to_owned())
}

/// Opens (or focuses) the standalone QRoost window. Async because building a
/// webview blocks on the main-thread ready event.
#[tauri::command]
pub async fn v1_qroost_open_window(app: tauri::AppHandle) -> Result<(), String> {
    const LABEL: &str = "qroost";
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|error| error.to_string())?;
    const SIZE_KEY: &str = "ui_win_qroost";
    const DEF_W: f64 = 1000.0;
    const DEF_H: f64 = 720.0;
    const MIN_W: f64 = 760.0;
    const MIN_H: f64 = 520.0;
    let (saved_w, saved_h) = crate::app_state::saved_window_size(&app, SIZE_KEY).unwrap_or((DEF_W, DEF_H));
    let (win_w, win_h) = crate::app_state::fit_window_to_work_area(&app, saved_w, saved_h, MIN_W, MIN_H);
    let mut builder = WebviewWindowBuilder::new(&app, LABEL, tauri::WebviewUrl::App("qroost.html".into()))
        .title("QRoost · 共享目录")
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
    let window = builder.build().map_err(|error| {
        crate::log_error!("创建 QRoost 窗口失败: {error}");
        error.to_string()
    })?;
    let app_for_size = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Resized(size) = event {
            let scale = app_for_size.primary_monitor().ok().flatten()
                .map(|m| m.scale_factor()).unwrap_or(1.0);
            let lw = size.width as f64 / scale;
            let lh = size.height as f64 / scale;
            if lw >= MIN_W && lh >= MIN_H {
                crate::app_state::save_window_size(&app_for_size, SIZE_KEY, lw, lh);
            }
        }
    });
    Ok(())
}

/// Peer address for QRoost network calls, preferring the saved contact address.
fn peer_address(state: &tauri::State<'_, AppState>, peer: &str) -> Result<std::net::SocketAddr, String> {
    let raw = lock_store(state)?.contact_address(peer)
        .map_err(|_| "无法读取联系人地址".to_owned())?
        .ok_or_else(|| "对方暂无可用地址，请先在与对方的单聊中连接一次".to_owned())?;
    crate::address::parse_manual_address(&raw).map_err(str::to_owned)
}

/// Lists shares granted to this identity by verified contacts and caches them.
/// Offline or unreachable peers keep their previous cached entries.
#[tauri::command]
pub async fn v1_qroost_refresh_received(state: tauri::State<'_, AppState>) -> Result<Vec<QroostReceivedView>, String> {
    let identity = std::sync::Arc::clone(&state.identity);
    let store = std::sync::Arc::clone(&state.store);
    let peers: Vec<(String, String)> = {
        let db = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        let contacts = db.list_contacts().map_err(|_| "无法读取联系人".to_owned())?;
        let mut targets = Vec::new();
        for contact in contacts {
            if contact.trust_state != "verified" { continue; }
            if let Ok(Some(address)) = db.contact_address(&contact.fingerprint) {
                let name = contact.remark.filter(|name| !name.trim().is_empty()).unwrap_or(contact.display_name);
                targets.push((contact.fingerprint, format!("{}|{}", name, address)));
            }
        }
        targets
    };
    let mut ok_any = false;
    for (peer, packed) in peers {
        let Some((name, address)) = packed.split_once('|') else { continue; };
        let Ok(parsed) = crate::address::parse_manual_address(address) else { continue; };
        let result = tauri::async_runtime::spawn_blocking({
            let identity = std::sync::Arc::clone(&identity);
            let peer = peer.clone();
            move || crate::chat_transport::qroost_fetch_shares(&identity, &peer, parsed)
        }).await.map_err(|_| "共享列表任务异常".to_owned())?;
        if let Ok(shares) = result {
            let cache: Vec<(QroostReceivedCache, i64)> = shares.into_iter().map(|share| (
                QroostReceivedCache {
                    share_id: share.share_id, name: share.name, permission: share.permission,
                    quota_bytes: share.quota_bytes, used_bytes: share.used_bytes,
                    group_id: share.group_id, group_name: share.group_name, cached_at: now(),
                }, now(),
            )).collect();
            let _ = store.lock().map(|db| db.qroost_set_received(&peer, &cache));
            let _ = name;
            ok_any = true;
        }
    }
    let _ = ok_any;
    let db = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let contacts = db.list_contacts().map_err(|_| "无法读取联系人".to_owned())?;
    let received = db.qroost_received().map_err(|_| "无法读取收到的共享".to_owned())?;
    Ok(received.into_iter().map(|(owner, share)| {
        let owner_name = contacts.iter().find(|contact| contact.fingerprint == owner)
            .map(|contact| contact.remark.clone().filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| contact.display_name.clone()))
            .unwrap_or_else(|| "联系人".to_owned());
        QroostReceivedView { owner, owner_name, share }
    }).collect())
}

#[tauri::command]
pub async fn v1_qroost_browse(state: tauri::State<'_, AppState>, owner: String, share_id: String, path: String)
    -> Result<QroostBrowseView, String> {
    if !crate::protocol::valid_qroost_path(&path) { return Err("路径无效".into()); }
    let address = peer_address(&state, &owner)?;
    let identity = std::sync::Arc::clone(&state.identity);
    let entries = tauri::async_runtime::spawn_blocking(move || {
        crate::chat_transport::qroost_browse(&identity, &owner, address, &share_id, &path)
    }).await.map_err(|_| "浏览任务异常".to_owned())?
        .map_err(|_| "对方离线或无法连接，稍后可重试".to_owned())?;
    Ok(QroostBrowseView { entries })
}

/// Downloads one file into `<data>/qroost/<owner>/<share>/<relative path>`,
/// reusing a sibling `.part` file only as scratch space and verifying the hash.
#[tauri::command]
pub async fn v1_qroost_download(state: tauri::State<'_, AppState>, owner: String, share_id: String,
    path: String, share_name: String) -> Result<QroostDownloadView, String> {
    if !crate::protocol::valid_qroost_path(&path) || path.is_empty() { return Err("路径无效".into()); }
    let address = peer_address(&state, &owner)?;
    let identity = std::sync::Arc::clone(&state.identity);
    let safe_share = crate::files::sanitize_name(&share_name).ok_or_else(|| "共享名称无效".to_owned())?;
    let segments: Vec<String> = path.split('/').map(|segment| {
        crate::files::sanitize_name(segment).ok_or_else(|| "文件名无效".to_owned())
    }).collect::<Result<_, _>>()?;
    let base_dir = {
        let db = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        db.data_dir().join("qroost").join(&owner).join(&safe_share)
    };
    let mut target = base_dir;
    for (index, segment) in segments.iter().enumerate() {
        target = target.join(segment);
        if index + 1 < segments.len() {
            std::fs::create_dir_all(&target).map_err(|_| "无法创建下载目录".to_owned())?;
        }
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建下载目录".to_owned())?;
    }
    let partial = target.with_file_name(format!(".{}.qroost-part", std::process::id()));
    let partial_for_task = partial.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::chat_transport::qroost_download(&identity, &owner, address, &share_id, &path, &partial_for_task)
    }).await.map_err(|_| "下载任务异常".to_owned())?;
    match result {
        Ok((size, sha256)) => {
            if target.exists() { let _ = std::fs::remove_file(&target); }
            std::fs::rename(&partial, &target).map_err(|_| "无法保存下载文件".to_owned())?;
            Ok(QroostDownloadView { size, sha256, path: target.to_string_lossy().into_owned() })
        }
        Err(_) => {
            let _ = std::fs::remove_file(&partial);
            Err("下载失败：对方离线、文件已删除或校验不通过".into())
        }
    }
}

/// Uploads a local file into a `readwrite` share on the owner. `base_sha256`
/// is the hash of the version the user last read (or `None` for a new file);
/// the owner rejects on conflict, quota exhaustion or missing permission.
#[tauri::command]
pub async fn v1_qroost_upload(state: tauri::State<'_, AppState>, owner: String, share_id: String,
    path: String, source: String, base_sha256: Option<String>) -> Result<(), String> {
    if !crate::protocol::valid_qroost_path(&path) || path.is_empty() { return Err("路径无效".into()); }
    if !Path::new(&source).is_file() { return Err("源文件不存在".into()); }
    let address = peer_address(&state, &owner)?;
    let identity = std::sync::Arc::clone(&state.identity);
    let source_path = PathBuf::from(source);
    let base = base_sha256.filter(|value| !value.trim().is_empty());
    tauri::async_runtime::spawn_blocking(move || {
        crate::chat_transport::qroost_upload(&identity, &owner, address, &share_id, &path, &source_path, base.as_deref())
    }).await.map_err(|_| "上传任务异常".to_owned())?
        .map_err(|error| error.to_string())
}
