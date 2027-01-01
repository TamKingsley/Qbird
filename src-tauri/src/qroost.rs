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
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, WebviewWindowBuilder};

/// Application handle for change notifications; set once during startup.
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

pub fn install(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

/// Tells any open QRoost window (or an inline panel) that received shares or
/// grants may have changed so the UI can refresh without a manual click.
pub fn notify_changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("qbird://qroost-changed", ());
    }
}

/// Best-effort push to every peer whose grant on any share could have changed.
/// Peers that are offline simply fail silently; they re-query on next connect.
fn broadcast_changed(app: &tauri::AppHandle, peers: &[String]) {
    if peers.is_empty() { return; }
    let Some(state) = app.try_state::<AppState>() else { return; };
    let identity = std::sync::Arc::clone(&state.identity);
    let store = std::sync::Arc::clone(&state.store);
    let targets: Vec<(String, std::net::SocketAddr)> = {
        let Ok(db) = store.lock() else { return; };
        peers.iter().filter_map(|peer| {
            let raw = db.contact_address(peer).ok().flatten()?;
            crate::address::parse_manual_address(&raw).ok().map(|address| (peer.clone(), address))
        }).collect()
    };
    if targets.is_empty() { return; }
    tauri::async_runtime::spawn_blocking(move || {
        for (peer, address) in targets {
            let _ = crate::chat_transport::qroost_notify_changed(&identity, &peer, address);
        }
    });
}

/// Peers affected by a change to one grant: the peer itself, or every active
/// member of the group (for group grants).
fn affected_peers(state: &tauri::State<'_, AppState>, kind: &str, principal: &str) -> Vec<String> {
    if kind == "peer" { return vec![principal.to_owned()]; }
    let Ok(db) = state.store.lock() else { return Vec::new(); };
    let self_id = state.identity.fingerprint();
    let mut peers = Vec::new();
    if let Ok(members) = db.list_group_members(principal) {
        for member in members {
            if member.active && member.member != self_id { peers.push(member.member); }
        }
    }
    peers
}

/// Every peer affected by a share-level change (pause/resume/delete): all
/// directly granted peers plus active members of granted groups.
fn share_peers(state: &tauri::State<'_, AppState>, share_id: &str) -> Vec<String> {
    let Ok(db) = state.store.lock() else { return Vec::new(); };
    let Ok(grants) = db.qroost_grants(share_id) else { return Vec::new(); };
    let self_id = state.identity.fingerprint();
    let mut peers = Vec::new();
    for grant in grants {
        if grant.principal_kind == "peer" {
            if grant.principal != self_id { peers.push(grant.principal); }
        } else if let Ok(members) = db.list_group_members(&grant.principal) {
            for member in members {
                if member.active && member.member != self_id { peers.push(member.member); }
            }
        }
    }
    peers.sort();
    peers.dedup();
    peers
}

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
pub async fn v1_qroost_update_share(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>, id: String, name: String, active: bool,
) -> Result<bool, String> {
    let saved = lock_store(&state)?.qroost_update_share(&id, &name, active, now())
        .map_err(|_| "无法保存共享设置".to_owned())?;
    if saved {
        // Pausing/resuming changes every granted peer's effective access.
        let peers = share_peers(&state, &id);
        broadcast_changed(&app, &peers);
        notify_changed();
    }
    Ok(saved)
}

#[tauri::command]
pub async fn v1_qroost_delete_share(app: tauri::AppHandle, state: tauri::State<'_, AppState>, id: String)
    -> Result<bool, String> {
    let peers = share_peers(&state, &id);
    let removed = lock_store(&state)?.qroost_delete_share(&id).map_err(|_| "无法删除共享".to_owned())?;
    if removed {
        broadcast_changed(&app, &peers);
        notify_changed();
    }
    Ok(removed)
}

/// Opens a share's local root directory in the system file manager so the
/// owner can manage its files directly. The path never leaves this machine.
#[tauri::command]
pub fn v1_qroost_open_share_dir(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    let share = lock_store(&state)?.qroost_share(&id).map_err(|_| "无法读取共享信息".to_owned())?
        .ok_or_else(|| "共享不存在".to_owned())?;
    let root = Path::new(&share.root_path);
    if !root.is_dir() {
        return Err("目录不存在，可能已被移动或删除".into());
    }
    crate::reveal::open_directory(root)
}

#[tauri::command]
pub fn v1_qroost_grants(state: tauri::State<'_, AppState>, share_id: String) -> Result<Vec<QroostGrant>, String> {
    lock_store(&state)?.qroost_grants(&share_id).map_err(|_| "无法读取授权列表".to_owned())
}

/// Creates or updates one grant. Only verified contacts can receive a peer
/// grant; a group grant is accepted only when the current identity owns it.
/// After the write, affected peers are told to refresh and local windows get
/// a change event.
#[tauri::command]
pub async fn v1_qroost_set_grant(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>, share_id: String, principal_kind: String, principal: String,
    permission: String, quota_bytes: i64,
) -> Result<QroostGrant, String> {
    let self_id = state.identity.fingerprint();
    let grant = lock_store(&state)?
        .qroost_set_grant(&self_id, &share_id, &principal_kind, &principal, &permission, quota_bytes, now())
        .map_err(|_| "无法保存授权：对象必须是已确认联系人；群共享只能由群主创建".to_owned())?;
    let peers = affected_peers(&state, &principal_kind, &principal);
    broadcast_changed(&app, &peers);
    notify_changed();
    Ok(grant)
}

#[tauri::command]
pub async fn v1_qroost_remove_grant(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>, share_id: String, principal_kind: String, principal: String,
) -> Result<bool, String> {
    let removed = lock_store(&state)?
        .qroost_remove_grant(&share_id, &principal_kind, &principal, now())
        .map_err(|_| "无法移除授权".to_owned())?;
    if removed {
        let peers = affected_peers(&state, &principal_kind, &principal);
        broadcast_changed(&app, &peers);
        notify_changed();
    }
    Ok(removed)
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

/// Verified contacts that have a saved address, as `(peer, address)` pairs.
/// Display names/remarks are deliberately not packed into this string: they
/// are arbitrary user text (may contain `|` or any separator) and play no part
/// in the network address.
fn verified_targets(
    contacts: &[crate::storage::Contact],
    mut address_of: impl FnMut(&str) -> Option<String>,
) -> Vec<(String, String)> {
    let mut targets = Vec::new();
    for contact in contacts {
        if contact.trust_state != "verified" { continue; }
        if let Some(address) = address_of(&contact.fingerprint) {
            targets.push((contact.fingerprint.clone(), address));
        }
    }
    targets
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
        verified_targets(&contacts, |fingerprint| match db.contact_address(fingerprint) {
            Ok(Some(address)) => Some(address),
            _ => None,
        })
    };
    let mut ok_any = false;
    for (peer, address) in peers {
        let Ok(parsed) = crate::address::parse_manual_address(&address) else { continue; };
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

/// Local mirror path for one file in a shared directory:
/// `<data>/qroost/<owner>/<share name>/<relative path>`.
fn local_target(data_dir: &Path, owner: &str, share_name: &str, path: &str) -> Result<PathBuf, String> {
    let safe_share = crate::files::sanitize_name(share_name).ok_or_else(|| "共享名称无效".to_owned())?;
    let mut target = data_dir.join("qroost").join(owner).join(safe_share);
    let segments: Vec<String> = path.split('/').map(|segment| {
        crate::files::sanitize_name(segment).ok_or_else(|| "文件名无效".to_owned())
    }).collect::<Result<_, _>>()?;
    for segment in &segments { target = target.join(segment); }
    Ok(target)
}

#[derive(Serialize)]
pub struct QroostOpenView {
    pub local_path: String,
    pub sha256: String,
    pub size: u64,
}

/// Downloads one file into `<data>/qroost/<owner>/<share>/<relative path>`,
/// reusing a sibling `.part` file only as scratch space and verifying the hash.
/// The verified copy is recorded so it can be opened and edited in place.
#[tauri::command]
pub async fn v1_qroost_download(state: tauri::State<'_, AppState>, owner: String, share_id: String,
    path: String, share_name: String) -> Result<QroostDownloadView, String> {
    download_file(&state, &owner, &share_id, &path, &share_name).await
}

/// Downloads one share file into the local mirror and records its hash. Shared
/// by `v1_qroost_download` and by the open-file path when the copy is stale.
async fn download_file(state: &tauri::State<'_, AppState>, owner: &str, share_id: &str,
    path: &str, share_name: &str) -> Result<QroostDownloadView, String> {
    if !crate::protocol::valid_qroost_path(path) || path.is_empty() { return Err("路径无效".into()); }
    crate::storage::valid_fingerprint_public(owner).then_some(()).ok_or_else(|| "身份指纹无效".to_owned())?;
    let address = peer_address(state, owner)?;
    let identity = std::sync::Arc::clone(&state.identity);
    let data_dir = lock_store(state)?.data_dir().to_path_buf();
    let target = local_target(&data_dir, owner, share_name, path)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建下载目录".to_owned())?;
    }
    let partial = target.with_file_name(format!(".{}.qroost-part", std::process::id()));
    let partial_for_task = partial.clone();
    let owner_owned = owner.to_owned();
    let share_owned = share_id.to_owned();
    let path_owned = path.to_owned();
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::chat_transport::qroost_download(&identity, &owner_owned, address, &share_owned, &path_owned, &partial_for_task)
    }).await.map_err(|_| "下载任务异常".to_owned())?;
    match result {
        Ok((size, sha256)) => {
            if target.exists() { let _ = std::fs::remove_file(&target); }
            std::fs::rename(&partial, &target).map_err(|_| "无法保存下载文件".to_owned())?;
            let local = target.to_string_lossy().into_owned();
            let _ = lock_store(state).map(|db| db.qroost_record_download(
                owner, share_id, path, &local, &sha256, size as i64, now()));
            Ok(QroostDownloadView { size, sha256, path: local })
        }
        Err(_) => {
            let _ = std::fs::remove_file(&partial);
            Err("下载失败：对方离线、文件已删除或校验不通过".into())
        }
    }
}

/// Opens one shared file with the system default program. If the local copy is
/// missing, or the owner's version changed since it was last downloaded, it is
/// fetched first; if the user has local edits the local copy opens as-is.
#[tauri::command]
pub async fn v1_qroost_open_file(state: tauri::State<'_, AppState>, owner: String, share_id: String,
    path: String, share_name: String, remote_sha256: Option<String>) -> Result<QroostOpenView, String> {
    if !crate::protocol::valid_qroost_path(&path) || path.is_empty() { return Err("路径无效".into()); }
    crate::storage::valid_fingerprint_public(&owner).then_some(()).ok_or_else(|| "身份指纹无效".to_owned())?;
    let data_dir = lock_store(&state)?.data_dir().to_path_buf();
    let target = local_target(&data_dir, &owner, &share_name, &path)?;
    let record = lock_store(&state)?.qroost_download(&owner, &share_id, &path).map_err(|_| "无法读取本地记录".to_owned())?;
    let local_sha = if target.is_file() { crate::files::sha256_file(&target).ok() } else { None };
    let stale = match (&local_sha, &record, &remote_sha256) {
        // No local copy yet -> download.
        (None, _, _) => true,
        // Local copy matches the last downloaded base but the owner has a newer
        // version -> refresh it. Local edits (sha != base) are never overwritten.
        (Some(local), Some((_, base, _)), Some(remote)) => local == base && remote != base,
        _ => false,
    };
    if stale {
        download_file(&state, &owner, &share_id, &path, &share_name).await?;
    }
    let metadata = std::fs::metadata(&target).map_err(|_| "本地文件不存在".to_owned())?;
    let sha256 = crate::files::sha256_file(&target).map_err(|_| "无法读取本地文件".to_owned())?;
    crate::app_state::open_path(&target)?;
    Ok(QroostOpenView { local_path: target.to_string_lossy().into_owned(), sha256, size: metadata.len() })
}

/// Sends the local edited copy back to the owner (`readwrite` shares only).
/// `base_sha256` is the hash recorded at download time, so an owner-side edit
/// conflict is rejected instead of silently overwritten.
#[tauri::command]
pub async fn v1_qroost_upload_local(state: tauri::State<'_, AppState>, owner: String, share_id: String,
    path: String, share_name: String) -> Result<QroostDownloadView, String> {
    if !crate::protocol::valid_qroost_path(&path) || path.is_empty() { return Err("路径无效".into()); }
    crate::storage::valid_fingerprint_public(&owner).then_some(()).ok_or_else(|| "身份指纹无效".to_owned())?;
    let data_dir = lock_store(&state)?.data_dir().to_path_buf();
    let target = local_target(&data_dir, &owner, &share_name, &path)?;
    if !target.is_file() { return Err("本地副本不存在，请先打开文件".into()); }
    let record = lock_store(&state)?.qroost_download(&owner, &share_id, &path).map_err(|_| "无法读取本地记录".to_owned())?;
    let base_sha = record.as_ref().map(|(_, sha, _)| sha.clone());
    let local_sha = crate::files::sha256_file(&target).map_err(|_| "无法读取本地文件".to_owned())?;
    if base_sha.as_deref() == Some(local_sha.as_str()) {
        return Err("文件没有修改".into());
    }
    let address = peer_address(&state, &owner)?;
    let identity = std::sync::Arc::clone(&state.identity);
    let source = target.clone();
    let base = base_sha.clone();
    let owner_for_net = owner.clone();
    let share_for_net = share_id.clone();
    let path_for_net = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::chat_transport::qroost_upload(
            &identity, &owner_for_net, address, &share_for_net, &path_for_net, &source, base.as_deref(),
        )
    }).await.map_err(|_| "上传任务异常".to_owned())?
        .map_err(|error| error.to_string())?;
    let size = std::fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0);
    let local = target.to_string_lossy().into_owned();
    let _ = lock_store(&state).map(|db| db.qroost_record_download(
        &owner, &share_id, &path, &local, &local_sha, size as i64, now()));
    Ok(QroostDownloadView { size, sha256: local_sha, path: local })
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

#[cfg(test)]
mod tests {
    use super::*;

    fn contact(fingerprint: &str, name: &str, remark: Option<&str>, trust_state: &str) -> crate::storage::Contact {
        crate::storage::Contact {
            fingerprint: fingerprint.into(),
            display_name: name.into(),
            trust_state: trust_state.into(),
            username: None,
            remark: remark.map(str::to_owned),
            category: None,
        }
    }

    #[test]
    fn refresh_targets_do_not_depend_on_contact_names() {
        // Regression: names containing '|' used to corrupt the packed
        // `name|address` string and drop the contact from the refresh list.
        let contacts = vec![
            contact("peer-a", "A|B", Some("阿|明"), "verified"),
            contact("peer-b", "Bob", None, "verified"),
            contact("peer-c", "Carol", None, "pending"),
        ];
        let targets = verified_targets(&contacts, |fp| match fp {
            "peer-a" => Some("192.0.2.10:51000".into()),
            "peer-b" => Some("192.0.2.11:51000".into()),
            "peer-c" => Some("192.0.2.12:51000".into()),
            _ => None,
        });
        assert_eq!(
            targets,
            vec![
                ("peer-a".to_owned(), "192.0.2.10:51000".to_owned()),
                ("peer-b".to_owned(), "192.0.2.11:51000".to_owned()),
            ]
        );
        // Every produced address still parses as a socket address.
        for (_, address) in &targets {
            assert!(crate::address::parse_manual_address(address).is_ok());
        }
    }
}
