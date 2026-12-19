//! Tauri command layer for QRoost (experimental shared directories).
//!
//! PR1 is the local model only: shares and grants live in the main SQLite
//! database (schema v39). Nothing here touches the network; the protocol,
//! browse and transfer layers arrive in later PRs. All filesystem checks use
//! `std::fs` so the module stays portable across platforms.

use crate::app_state::AppState;
use crate::storage::{QroostGrant, QroostShare};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_secs() as i64).unwrap_or(0)
}

#[tauri::command]
pub fn v1_qroost_list_shares(state: tauri::State<'_, AppState>) -> Result<Vec<QroostShare>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .qroost_list_shares().map_err(|_| "无法读取共享列表".to_owned())
}

/// Creates a share for an existing local directory. The path stays on this
/// machine; only the display name is ever shared over the wire.
#[tauri::command]
pub fn v1_qroost_create_share(state: tauri::State<'_, AppState>, name: String, path: String) -> Result<QroostShare, String> {
    let path = path.trim();
    if path.is_empty() || path.len() > 240 || !Path::new(path).is_dir() {
        return Err("请选择一个存在的目录".into());
    }
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .qroost_create_share(&name, path, now()).map_err(|_| "该目录已在共享中，或名称无效".to_owned())
}

#[tauri::command]
pub fn v1_qroost_update_share(state: tauri::State<'_, AppState>, id: String, name: String, active: bool)
    -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .qroost_update_share(&id, &name, active, now()).map_err(|_| "无法保存共享设置".to_owned())
}

#[tauri::command]
pub fn v1_qroost_delete_share(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .qroost_delete_share(&id).map_err(|_| "无法删除共享".to_owned())
}

#[tauri::command]
pub fn v1_qroost_grants(state: tauri::State<'_, AppState>, share_id: String) -> Result<Vec<QroostGrant>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .qroost_grants(&share_id).map_err(|_| "无法读取授权列表".to_owned())
}

/// Creates or updates one grant. Only verified contacts can receive a peer
/// grant; a group grant is accepted only when the current identity owns it.
#[tauri::command]
pub fn v1_qroost_set_grant(
    state: tauri::State<'_, AppState>, share_id: String, principal_kind: String, principal: String,
    permission: String, quota_bytes: i64,
) -> Result<QroostGrant, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .qroost_set_grant(&self_id, &share_id, &principal_kind, &principal, &permission, quota_bytes, now())
        .map_err(|_| "无法保存授权：对象必须是已确认联系人；群共享只能由群主创建".to_owned())
}

#[tauri::command]
pub fn v1_qroost_remove_grant(
    state: tauri::State<'_, AppState>, share_id: String, principal_kind: String, principal: String,
) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .qroost_remove_grant(&share_id, &principal_kind, &principal, now())
        .map_err(|_| "无法移除授权".to_owned())
}
