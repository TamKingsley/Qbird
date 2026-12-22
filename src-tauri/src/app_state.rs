use std::{fs, io, net::SocketAddr, path::{Path, PathBuf}, sync::{Arc, Mutex, atomic::{AtomicBool, AtomicU64, Ordering}}, time::Duration};
use tauri::{Emitter, Manager};
use crate::{discovery::Discovery, identity::Identity, probe_service::{ProbeRequest, ProbeService}, storage::Store};

type InitResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub struct AppState {
    pub identity: Arc<Identity>,
    pub store: Arc<Mutex<Store>>,
    discovery: Mutex<Option<Discovery>>,
    probe_service: Mutex<Option<ProbeService>>,
    retry_queue: Mutex<Option<crate::retry_queue::RetryQueue>>,
    outbound_probe: Arc<AtomicBool>,
    outbound_chat: Arc<AtomicBool>,
    last_outbound_fingerprint: Arc<Mutex<Option<String>>>,
    /// Application lock state; set at startup when a lock password exists.
    locked: AtomicBool,
    /// Data directory for local-only assets such as the profile avatar.
    data_dir: Arc<PathBuf>,
    /// Pending full-screen capture shown by the capture overlay window.
    capture: Mutex<Option<PendingCapture>>,
    /// Monotonic capture id so the reused overlay can tell a fresh shot from one
    /// it has already displayed.
    capture_seq: AtomicU64,
    /// Whether the running listener also serves chat, not probes only. Kept beside
    /// `probe_service` because `ProbeService` itself does not expose the mode.
    chat_listener: AtomicBool,
}

#[tauri::command]
pub fn v1_set_contact_address(state: tauri::State<'_, AppState>, peer: String, address: String) -> Result<(), String> {
    crate::address::parse_manual_address(&address).map_err(str::to_owned)?;
    let saved = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_contact_address(&peer, &address).map_err(|_| "无法保存联系人地址".to_owned())?;
    if saved { Ok(()) } else { Err("联系人尚未确认".into()) }
}

#[tauri::command]
pub fn v1_contact_address(state: tauri::State<'_, AppState>, peer: String) -> Result<Option<String>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .contact_address(&peer).map_err(|_| "无法读取联系人地址".to_owned())
}

#[tauri::command]
pub async fn v1_deliver_direct(state: tauri::State<'_, AppState>, peer: String, address: String, id: String) -> Result<(), String> {
    let address = crate::address::parse_manual_address(&address).map_err(str::to_owned)?;
    if state.outbound_chat.swap(true, Ordering::AcqRel) { return Err("已有消息正在发送，请稍后重试".into()); }
    let guard = ProbeGuard(Arc::clone(&state.outbound_chat));
    let identity = Arc::clone(&state.identity);
    let store = Arc::clone(&state.store);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        crate::chat_transport::send_one(&identity, &store, &peer, address, &id)
            .map_err(|_| "发送未确认：对方可能离线、地址错误或身份不匹配；消息仍保存在本机，可重试".to_owned())
    }).await.map_err(|_| "发送任务异常；消息仍保存在本机，可重试".to_owned())?
}

/// Ephemeral typing hint. Fire-and-forget: the frontend throttles calls to one
/// per ~2 s and ignores failures (an offline peer simply shows no hint). For a
/// group chat `group_id` names the group and the hint fans out to every other
/// active member that has a known address; for a direct chat `peer` is set.
#[tauri::command]
pub fn v1_send_typing(
    state: tauri::State<'_, AppState>,
    peer: Option<String>,
    group_id: Option<String>,
) -> Result<(), String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    if SystemRandom::new().fill(&mut bytes).is_err() { return Ok(()); }
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let identity = Arc::clone(&state.identity);
    let store = Arc::clone(&state.store);
    let self_id = identity.fingerprint();
    let group = group_id.filter(|g| !g.is_empty());
    if let Some(group_id) = group {
        if !crate::storage::valid_group_id_public(&group_id) { return Ok(()); }
        std::thread::spawn(move || {
            let Ok(guard) = store.lock() else { return };
            // Active members only; the hint never leaks to people outside the group.
            let Ok(members) = guard.list_group_members(&group_id) else { return };
            let mut targets: Vec<(String, std::net::SocketAddr)> = Vec::new();
            for member in members {
                if !member.active || member.member == self_id { continue; }
                if let Ok(Some(address)) = guard.contact_address(&member.member) {
                    if let Ok(parsed) = address.parse::<std::net::SocketAddr>() {
                        targets.push((member.member, parsed));
                    }
                }
            }
            drop(guard);
            for (member, address) in targets {
                let _ = crate::chat_transport::send_typing(&identity, &member, address, &id, &group_id);
            }
        });
        return Ok(());
    }
    let Some(peer) = peer.filter(|p| !p.is_empty()) else { return Ok(()); };
    if !crate::storage::valid_fingerprint_public(&peer) { return Ok(()); }
    std::thread::spawn(move || {
        let address = {
            let Ok(guard) = store.lock() else { return };
            match guard.contact_address(&peer) {
                Ok(Some(address)) => address.parse::<std::net::SocketAddr>().ok(),
                _ => None,
            }
        };
        let Some(address) = address else { return };
        let _ = crate::chat_transport::send_typing(&identity, &peer, address, &id, "");
    });
    Ok(())
}

/// Sends an ephemeral window shake to a verified contact. The send-side cooldown
/// lives in the shake module; offline peers never queue a retry.
#[tauri::command]
pub async fn v1_send_shake(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
    peer: String,
    address: String,
) -> Result<(), String> {
    if peer.len() != 64 || !peer.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err("联系人标识无效".into());
    }
    if !crate::shake::allow_send(&peer) {
        return Err("震屏太频繁，请 10 秒后再试".into());
    }
    let address = crate::address::parse_manual_address(&address).map_err(str::to_owned)?;
    if state.outbound_chat.swap(true, Ordering::AcqRel) {
        return Err("已有消息正在发送，请稍后重试".into());
    }
    let guard = ProbeGuard(Arc::clone(&state.outbound_chat));
    let identity = Arc::clone(&state.identity);
    let store = Arc::clone(&state.store);
    let self_id = identity.fingerprint();
    let send_peer = peer.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        crate::chat_transport::send_shake(&identity, &store, &send_peer, address)
            .map_err(|_| "震屏未送达：对方可能离线或地址不正确".to_owned())
    })
    .await
    .map_err(|_| "震屏任务异常".to_owned())?;
    if result.is_ok() {
        // Local feedback only: the shake itself is not written to history.
        let _ = app.emit_to("main", "qbird://shake-sent", serde_json::json!({ "peer": peer, "self": self_id }));
    }
    result
}

/// Attempts the saved address right away for every message still pending, so the
/// user gets feedback on the spot instead of waiting for the retry worker.
#[tauri::command]
pub async fn v1_flush_direct(state: tauri::State<'_, AppState>, peer: String) -> Result<u32, String> {
    let (address, pending) = {
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        let address = store.contact_address(&peer).map_err(|_| "无法读取联系人地址".to_owned())?
            .ok_or_else(|| "尚未保存对方地址无法发送".to_owned())?;
        let pending = store.pending_direct(&peer, 20).map_err(|_| "无法读取待发送消息".to_owned())?;
        (address, pending)
    };
    if pending.is_empty() { return Ok(0); }
    let address = crate::address::parse_manual_address(&address).map_err(str::to_owned)?;
    if state.outbound_chat.swap(true, Ordering::AcqRel) { return Err("已有消息正在发送，请稍后重试".into()); }
    let guard = ProbeGuard(Arc::clone(&state.outbound_chat));
    let identity = Arc::clone(&state.identity);
    let store = Arc::clone(&state.store);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let mut sent = 0u32;
        for message in pending {
            if crate::chat_transport::send_one(&identity, &store, &peer, address, &message.id).is_err() { break; }
            sent += 1;
        }
        if sent == 0 {
            return Err("发送未确认：对方可能离线、地址错误或未启动聊天服务；消息仍保存在本机，可稍后重试".to_owned());
        }
        Ok(sent)
    }).await.map_err(|_| "发送任务异常；消息仍保存在本机，可重试".to_owned())?
}

/// Tells a contact we added it, so a single add can become mutual. Best effort: the peer
/// may be offline, may have automatic acceptance off, or may already know us.
fn notify_contact_async(identity: Arc<Identity>, store: Arc<Mutex<Store>>, peer: &str, address: Option<String>, profile_override: Option<(String, Option<String>)>) {
    let address = address.or_else(|| store.lock().ok().and_then(|store| store.contact_address(peer).ok().flatten()));
    let Some(parsed) = address.and_then(|value| crate::address::parse_manual_address(&value).ok()) else { return };
    let announce = store.lock().ok().and_then(|store| store.get_profile().ok())
        .map(|profile| crate::probe::ContactAnnounce {
            nickname: profile_override.as_ref().map(|value| value.0.clone()).unwrap_or(profile.nickname),
            username: profile_override.and_then(|value| value.1).or_else(|| Some(profile.username).filter(|value| !value.is_empty())),
            kind: None,
            address: None,
            reason: None,
            request_id: None,
        });
    if let Some(announce) = announce {
        let peer = peer.to_owned();
        std::thread::spawn(move || { let _ = crate::probe::announce_contact_pinned(&identity, parsed, &announce, &peer); });
    }
}

#[tauri::command]
pub fn v1_open_direct(state: tauri::State<'_, AppState>, peer: String) -> Result<(), String> {
    let opened = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.open_direct(&peer).map_err(|_| "无法打开会话".to_owned())?;
    if !opened { return Err("联系人尚未确认".into()); }
    // Retry the mutual-add notice when the chat is opened; it is idempotent.
    notify_contact_async(Arc::clone(&state.identity), Arc::clone(&state.store), &peer, None, None);
    Ok(())
}

#[tauri::command]
pub fn v1_announce_contact(state: tauri::State<'_, AppState>, peer: String) -> Result<(), String> {
    notify_contact_async(Arc::clone(&state.identity), Arc::clone(&state.store), &peer, None, None);
    Ok(())
}

#[tauri::command]
pub fn v1_hide_direct(state: tauri::State<'_, AppState>, peer: String) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.hide_direct(&peer).map_err(|_| "无法隐藏会话".to_owned())
}

#[tauri::command]
pub fn v1_list_direct(state: tauri::State<'_, AppState>, peer: String, limit: u32, before: Option<crate::storage::DirectCursor>) -> Result<Vec<crate::storage::DirectMessage>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.list_direct(&peer, limit, before.as_ref()).map_err(|_| "无法读取单聊记录".to_owned())
}

#[tauri::command]
pub fn v1_queue_direct(state: tauri::State<'_, AppState>, peer: String, body: String, reply_to: Option<String>) -> Result<crate::storage::DirectMessage, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| "系统时间无效".to_owned())?.as_secs();
    let created_at = i64::try_from(now).map_err(|_| "系统时间无效".to_owned())?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.queue_direct_with_reply(&state.identity.fingerprint(), &peer, &body, created_at, reply_to.as_deref())
        .map_err(|_| "联系人未确认，或消息为空、过长或无法保存".to_owned())
}

/// Queue a merged-forward chat-log card in a direct conversation.
/// The card is a normal text message; entries are stored alongside it and
/// attached to the wire frame at send time, so queue/retry/ack stay unchanged.
#[tauri::command]
pub fn v1_queue_forward_direct(
    state: tauri::State<'_, AppState>, peer: String, title: String,
    entries: Vec<crate::protocol::ForwardEntry>,
) -> Result<crate::storage::DirectMessage, String> {
    if entries.is_empty() || entries.len() > crate::protocol::MAX_FORWARD_ENTRIES {
        return Err("转发的消息数量无效".to_owned());
    }
    let created_at = unix_now()?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let message = store.queue_direct(&state.identity.fingerprint(), &peer, &title, created_at)
        .map_err(|_| "联系人未确认，或消息无法保存".to_owned())?;
    store.store_forward_entries(&message.id, &entries)
        .map_err(|_| "无法保存聊天记录".to_owned())?;
    Ok(message)
}

/// Queue a merged-forward chat-log card in a group conversation.
#[tauri::command]
pub fn v1_queue_forward_group(
    state: tauri::State<'_, AppState>, group_id: String, title: String,
    entries: Vec<crate::protocol::ForwardEntry>,
) -> Result<crate::storage::GroupMessage, String> {
    if entries.is_empty() || entries.len() > crate::protocol::MAX_FORWARD_ENTRIES {
        return Err("转发的消息数量无效".to_owned());
    }
    let created_at = unix_now()?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let message = store.queue_group(&state.identity.fingerprint(), &group_id, &title, None, &[], created_at)
        .map_err(|_| "消息无法保存，或你已不在该群中".to_owned())?;
    store.store_forward_entries(&message.id, &entries)
        .map_err(|_| "无法保存聊天记录".to_owned())?;
    Ok(message)
}

/// Message ids that carry a merged-forward bundle.
#[tauri::command]
pub fn v1_forward_message_ids(state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_forward_message_ids().map_err(|_| "无法读取聊天记录列表".to_owned())
}

/// Read the entries behind a chat-log card for the detail dialog.
#[tauri::command]
pub fn v1_forward_entries(state: tauri::State<'_, AppState>, message_id: String)
    -> Result<Vec<crate::protocol::ForwardEntry>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_forward_entries(&message_id).map_err(|_| "无法读取聊天记录".to_owned())
}

/// Queue a file picked by the user. Hashing happens off the UI thread; the
/// source file is referenced in place and re-verified on every attempt.
#[tauri::command]
pub async fn v1_queue_direct_file(state: tauri::State<'_, AppState>, peer: String, path: String) -> Result<crate::storage::DirectMessage, String> {
    let store = Arc::clone(&state.store);
    let sender = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        if path.len() > 4096 { return Err("文件路径无效".to_owned()); }
        let source = std::path::PathBuf::from(&path);
        let name = source.file_name().and_then(|name| name.to_str()).ok_or_else(|| "无法读取文件名".to_owned())?.to_owned();
        let size = crate::files::file_size(&source).map_err(|_| "无法读取文件：请确认它是本地普通文件".to_owned())?;
        if size == 0 { return Err("暂不支持空文件".to_owned()); }
        if size > crate::protocol::MAX_FILE_BYTES { return Err("文件超过 512 MiB 限制".to_owned()); }
        let sha256 = crate::files::sha256_file(&source).map_err(|_| "无法计算文件校验值".to_owned())?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| "系统时间无效".to_owned())?.as_secs();
        let created_at = i64::try_from(now).map_err(|_| "系统时间无效".to_owned())?;
        store.lock().map_err(|_| "本地存储不可用".to_owned())?
            .queue_direct_file(&sender, &peer, &name, size, &sha256, &source, created_at)
            .map_err(|_| "联系人未确认，或文件名、大小无效".to_owned())
    }).await.map_err(|_| "文件入队任务异常".to_owned())?
}

#[tauri::command]
pub fn v1_file_progress(state: tauri::State<'_, AppState>, peer: String) -> Result<Vec<crate::storage::FileProgress>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.list_file_progress(&peer)
        .map_err(|_| "无法读取文件传输状态".to_owned())
}

/// Queue a recorded voice clip. The frontend records a webm/opus blob and passes
/// its bytes; we persist it under a reserved `voice-<ms>ms.webm` name so both
/// sides recognize it, then reuse the ordinary direct-file queue and transfer.
/// The source file lives in the app data dir and is kept until the transfer
/// completes, matching how picked files are referenced in place.
#[tauri::command]
pub async fn v1_queue_voice(
    state: tauri::State<'_, AppState>,
    peer: String,
    duration_ms: u64,
    bytes: Vec<u8>,
) -> Result<crate::storage::DirectMessage, String> {
    use std::io::Write;

    if duration_ms == 0 || duration_ms > crate::voice::MAX_VOICE_MS {
        return Err("录音时长无效".to_owned());
    }
    if bytes.is_empty() || bytes.len() as u64 > crate::voice::MAX_VOICE_BYTES {
        return Err("录音文件为空或超过 8 MiB".to_owned());
    }
    // Reject a mislabeled payload before it ever enters the transfer queue.
    if !bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return Err("录音格式无效（需要 WebM）".to_owned());
    }
    let store = Arc::clone(&state.store);
    let sender = state.identity.fingerprint();
    let data_dir = Arc::clone(&state.data_dir);
    tauri::async_runtime::spawn_blocking(move || {
        let name = format!("voice-{}ms.webm", duration_ms);
        let dir = data_dir.join("voice");
        std::fs::create_dir_all(&dir).map_err(|_| "无法创建录音目录".to_owned())?;
        // Unique per clip; the file name (not the folder) carries the marker.
        let nonce = format!("{:016x}", std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).map_err(|_| "系统时间无效".to_owned())?
            .as_nanos() as u64);
        let source = dir.join(format!("{}-{}-{}", sender.chars().take(8).collect::<String>(), nonce, name));
        {
            let mut file = std::fs::File::create(&source).map_err(|_| "无法写入录音".to_owned())?;
            file.write_all(&bytes).map_err(|_| "无法写入录音".to_owned())?;
            file.sync_all().map_err(|_| "无法写入录音".to_owned())?;
        }
        let size = bytes.len() as u64;
        let sha256 = crate::files::sha256_file(&source).map_err(|_| "无法计算录音校验值".to_owned())?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "系统时间无效".to_owned())?.as_secs();
        let created_at = i64::try_from(now).map_err(|_| "系统时间无效".to_owned())?;
        store.lock().map_err(|_| "本地存储不可用".to_owned())?
            .queue_direct_file(&sender, &peer, &name, size, &sha256, &source, created_at)
            .map_err(|_| "联系人未确认，或录音无效".to_owned())
    }).await.map_err(|_| "录音入队任务异常".to_owned())?
}

/// Raw bytes of a finished voice attachment for the inline player. Name and size
/// are re-checked so a renamed file can never be played as a voice clip.
#[tauri::command]
pub fn v1_voice_bytes(state: tauri::State<'_, AppState>, message_id: String)
    -> Result<Option<Vec<u8>>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取录音".to_owned())? else {
        return Ok(None);
    };
    crate::voice::read_bytes(&path, &name).map_err(|_| "无法读取录音".to_owned())
}

#[derive(serde::Serialize)]
pub struct AttachmentPreview {
    pub name: String,
    pub data_url: String,
}

/// A completed local attachment resolved for forwarding. The path comes from the
/// database only; the frontend passes the message id, never a filesystem path.
#[derive(serde::Serialize)]
pub struct AttachmentSource {
    pub name: String,
    pub path: String,
}

/// Only completed image attachments up to the preview limit are returned; the
/// bytes are bounded so the UI never receives an unbounded payload.
#[tauri::command]
pub fn v1_read_attachment(state: tauri::State<'_, AppState>, message_id: String) -> Result<Option<AttachmentPreview>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else { return Ok(None); };
    if !crate::files::is_image(&name) { return Ok(None); }
    let size = crate::files::file_size(&path).map_err(|_| "无法读取附件".to_owned())?;
    if size == 0 || size > crate::files::MAX_PREVIEW_BYTES { return Ok(None); }
    let data = std::fs::read(&path).map_err(|_| "无法读取附件".to_owned())?;
    let extension = std::path::Path::new(&name).extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif",
        "webp" => "image/webp", "bmp" => "image/bmp", _ => return Ok(None),
    };
    Ok(Some(AttachmentPreview { name: name.to_string(), data_url: format!("data:{mime};base64,{}", crate::files::base64_encode(&data)) }))
}

#[derive(serde::Serialize)]
pub struct TextPreview {
    pub name: String,
    pub kind: String,
    pub text: String,
}

/// Bounded text preview for TXT / Markdown / HTML attachments. Images use the
/// data-URL command; other types return `None` so the UI can say preview is unsupported.
#[tauri::command]
pub fn v1_read_text_attachment(state: tauri::State<'_, AppState>, message_id: String) -> Result<Option<TextPreview>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else { return Ok(None); };
    let kind = crate::files::preview_kind(&name);
    if !matches!(kind, "text" | "markdown" | "html") { return Ok(None); }
    let Some(text) = crate::files::read_text_preview(&path).map_err(|_| "无法读取附件".to_owned())? else { return Ok(None); };
    Ok(Some(TextPreview { name, kind: kind.to_owned(), text }))
}

/// Group text preview for active members only; mirrors the direct chat command so
/// restored workspace tabs can reload text without the original message object.
#[tauri::command]
pub fn v1_read_group_text_attachment(state: tauri::State<'_, AppState>, group_id: String, message_id: String)
    -> Result<Option<TextPreview>, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else { return Ok(None); };
    let kind = crate::files::preview_kind(&name);
    if !matches!(kind, "text" | "markdown" | "html") { return Ok(None); }
    let Some(text) = crate::files::read_text_preview(&path).map_err(|_| "无法读取群文件".to_owned())? else { return Ok(None); };
    Ok(Some(TextPreview { name, kind: kind.to_owned(), text }))
}

/// Upper bound for the serialized workspace (12 tabs, long URLs). Kept out of the
/// settings table because that table caps values at 4 KiB.
const MAX_WORKSPACE_STATE_BYTES: usize = 64 * 1024;

/// Returns the persisted tab layout as opaque JSON; the frontend owns the schema.
#[tauri::command]
pub fn v1_workspace_state(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    let path = state.data_dir.join("workspace.json");
    match std::fs::read(&path) {
        Ok(bytes) if !bytes.is_empty() && bytes.len() <= MAX_WORKSPACE_STATE_BYTES => {
            Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
        }
        Ok(_) => Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("无法读取工作区状态".into()),
    }
}

/// Writes the tab layout with a temp file + rename so a crash cannot leave a
/// half-written layout behind. An empty payload removes the file.
#[tauri::command]
pub fn v1_set_workspace_state(state: tauri::State<'_, AppState>, payload: String) -> Result<(), String> {
    if payload.len() > MAX_WORKSPACE_STATE_BYTES { return Err("工作区状态过大".into()); }
    let dir = state.data_dir.as_ref();
    std::fs::create_dir_all(dir).map_err(|_| "无法保存工作区状态".to_owned())?;
    let path = dir.join("workspace.json");
    if payload.trim().is_empty() {
        match std::fs::remove_file(&path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err("无法保存工作区状态".into()),
        }
    }
    let temp = dir.join("workspace.json.tmp");
    std::fs::write(&temp, payload.as_bytes()).map_err(|_| "无法保存工作区状态".to_owned())?;
    std::fs::rename(&temp, &path).map_err(|_| "无法保存工作区状态".to_owned())
}

/// Completed group image preview for active members only.
#[tauri::command]
pub fn v1_read_group_attachment(state: tauri::State<'_, AppState>, group_id: String, message_id: String)
    -> Result<Option<AttachmentPreview>, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else { return Ok(None); };
    if !crate::files::is_image(&name) { return Ok(None); }
    let size = crate::files::file_size(&path).map_err(|_| "无法读取群文件".to_owned())?;
    if size == 0 || size > crate::files::MAX_PREVIEW_BYTES { return Ok(None); }
    let data = std::fs::read(&path).map_err(|_| "无法读取群文件".to_owned())?;
    let extension = std::path::Path::new(&name).extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif",
        "webp" => "image/webp", "bmp" => "image/bmp", _ => return Ok(None),
    };
    Ok(Some(AttachmentPreview { name: name.to_string(), data_url: format!("data:{mime};base64,{}", crate::files::base64_encode(&data)) }))
}

#[tauri::command]
pub fn v1_reveal_group_attachment(state: tauri::State<'_, AppState>, group_id: String, message_id: String) -> Result<(), String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((_, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else {
        return Err("文件尚未接收完成或已被移动".into());
    };
    crate::reveal::reveal_path(&path)
}

/// Bounded JPEG thumbnail carried inside a merged-forward bundle. The bytes
/// never come from UI input; the path is resolved from the local database.
fn forward_thumbnail(name: &str, path: &std::path::Path) -> Result<Option<String>, String> {
    if !crate::files::is_image(name) { return Ok(None); }
    let bytes = std::fs::read(path).map_err(|_| "无法读取图片".to_owned())?;
    let decoded = image::load_from_memory(&bytes).map_err(|_| "无法解码图片".to_owned())?;
    let thumb = decoded.thumbnail(160, 160);
    let mut encoded = Vec::new();
    thumb
        .write_to(&mut std::io::Cursor::new(&mut encoded), image::ImageFormat::Jpeg)
        .map_err(|_| "无法生成缩略图".to_owned())?;
    let data_url = format!("data:image/jpeg;base64,{}", crate::files::base64_encode(&encoded));
    if data_url.len() > crate::protocol::MAX_FORWARD_PREVIEW_BYTES { return Ok(None); }
    Ok(Some(data_url))
}

/// Thumbnail for a completed direct-chat image/sticker entry.
#[tauri::command]
pub fn v1_forward_thumbnail(state: tauri::State<'_, AppState>, message_id: String)
    -> Result<Option<String>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.attachment_path(&message_id)
        .map_err(|_| "无法读取附件".to_owned())? else { return Ok(None); };
    forward_thumbnail(&name, &path)
}

/// Thumbnail for a completed group-chat image/sticker entry.
#[tauri::command]
pub fn v1_group_forward_thumbnail(
    state: tauri::State<'_, AppState>, group_id: String, message_id: String,
) -> Result<Option<String>, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else { return Ok(None); };
    forward_thumbnail(&name, &path)
}

/// Resolves a completed local attachment to the path used when forwarding it.
/// Only the database path is returned; the UI never supplies a filesystem path.
#[tauri::command]
pub fn v1_attachment_for_forward(state: tauri::State<'_, AppState>, message_id: String)
    -> Result<Option<AttachmentSource>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else {
        return Ok(None);
    };
    Ok(Some(AttachmentSource { name, path: path.to_string_lossy().into_owned() }))
}

/// Group variant of `v1_attachment_for_forward`; membership is checked by storage.
#[tauri::command]
pub fn v1_group_attachment_for_forward(state: tauri::State<'_, AppState>, group_id: String, message_id: String)
    -> Result<Option<AttachmentSource>, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else { return Ok(None); };
    Ok(Some(AttachmentSource { name, path: path.to_string_lossy().into_owned() }))
}

/// Opens the system file manager with the received/sent attachment selected.
/// The path always comes from the local database, never from UI input.
#[tauri::command]
pub fn v1_reveal_attachment(state: tauri::State<'_, AppState>, message_id: String) -> Result<(), String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((_, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else {
        return Err("附件尚未完成传输或已被移动".into());
    };
    crate::reveal::reveal_path(&path)
}

/// Opens a completed attachment with the system default program. The path always
/// comes from the local database, never from UI input, but it still derives from a
/// peer-supplied file name, so it must never pass through the command interpreter:
/// `cmd /C start` would treat `&`, `%` or `^` inside the name as shell syntax.
pub(crate) fn open_path(path: &std::path::Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let verb: Vec<u16> = "open\0".encode_utf16().collect();
        let file: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        // ShellExecuteW returns a value greater than 32 on success and never runs a shell.
        let result = unsafe {
            ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL)
        };
        if (result as isize) <= 32 {
            return Err("无法用默认程序打开文件".to_owned());
        }
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(path).spawn().map_err(|_| "无法用默认程序打开文件".to_owned())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(path).spawn().map_err(|_| "无法用默认程序打开文件".to_owned())?;
    }
    Ok(())
}

#[tauri::command]
pub fn v1_open_attachment(state: tauri::State<'_, AppState>, message_id: String) -> Result<(), String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((_, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else {
        return Err("文件尚未接收完成或已被移动".into());
    };
    drop(store);
    open_path(&path)
}

#[tauri::command]
pub fn v1_open_group_attachment(state: tauri::State<'_, AppState>, group_id: String, message_id: String) -> Result<(), String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((_, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else {
        return Err("文件尚未接收完成或已被移动".into());
    };
    drop(store);
    open_path(&path)
}

#[tauri::command]
pub fn v1_storage_usage(state: tauri::State<'_, AppState>) -> Result<crate::storage::StorageUsage, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .storage_status().map_err(|_| "无法读取存储占用".to_owned())
}

#[tauri::command]
pub fn v1_set_storage_quota(state: tauri::State<'_, AppState>, bytes: u64) -> Result<crate::storage::StorageUsage, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if !store.set_storage_quota(bytes).map_err(|_| "无法保存存储配额".to_owned())? {
        return Err(format!("配额需在 {} MiB 到 {} GiB 之间", crate::storage::MIN_STORAGE_QUOTA / (1024 * 1024), crate::storage::MAX_STORAGE_QUOTA / (1024 * 1024 * 1024)));
    }
    store.storage_status().map_err(|_| "无法读取存储占用".to_owned())
}

#[tauri::command]
pub async fn v1_create_backup(state: tauri::State<'_, AppState>, password: String, path: String, include_chat: bool)
    -> Result<crate::backup::BackupInfo, String> {
    if path.chars().count() > 4096 { return Err("备份路径无效".into()); }
    let store = Arc::clone(&state.store);
    let fingerprint = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        let store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        crate::backup::create(&password, &fingerprint, &store, std::path::Path::new(&path), include_chat)
    }).await.map_err(|_| "备份任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_inspect_backup(state: tauri::State<'_, AppState>, password: String, path: String) -> Result<crate::backup::BackupInfo, String> {
    let fingerprint = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        crate::backup::inspect(&password, &fingerprint, std::path::Path::new(&path))
    }).await.map_err(|_| "读取备份任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_restore_backup(state: tauri::State<'_, AppState>, password: String, path: String, overwrite: bool)
    -> Result<crate::storage::RestoreReport, String> {
    let store = Arc::clone(&state.store);
    let fingerprint = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        let mut store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        crate::backup::restore(&password, &fingerprint, std::path::Path::new(&path), &mut store, overwrite)
    }).await.map_err(|_| "恢复任务异常".to_owned())?
}

// ---- user archive: identity + data migration -------------------------------

#[tauri::command]
pub async fn v1_export_user_archive(
    state: tauri::State<'_, AppState>, password: String, path: String, include_chat: bool,
) -> Result<crate::user_archive::UserArchiveManifest, String> {
    if path.chars().count() > 4096 { return Err("归档路径无效".into()); }
    let store = Arc::clone(&state.store);
    let identity = Arc::clone(&state.identity);
    tauri::async_runtime::spawn_blocking(move || {
        let store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        crate::user_archive::export(&password, &store, &identity, std::path::Path::new(&path), include_chat)
    }).await.map_err(|_| "导出用户归档任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_inspect_user_archive(
    password: String, path: String,
) -> Result<crate::user_archive::UserArchiveManifest, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::user_archive::inspect(&password, std::path::Path::new(&path))
    }).await.map_err(|_| "读取用户归档任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_import_user_archive(
    state: tauri::State<'_, AppState>, app: tauri::AppHandle, password: String, path: String,
) -> Result<(), String> {
    let store = Arc::clone(&state.store);
    let now = unix_now()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        crate::user_archive::import(&password, std::path::Path::new(&path), &mut store, now).map(|_| ())
    }).await.map_err(|_| "导入用户归档任务异常".to_owned())?;
    if result.is_ok() {
        // `AppState.identity` still holds the old key in memory; a restart reloads
        // the restored `identity.bin` before any message is sent under a stale id.
        crate::log_info!("用户归档导入成功，重启以启用还原的身份");
        app.restart();
    }
    result
}

// ---- standalone data archives: notes/reminders and tasks ------------------

#[tauri::command]
pub async fn v1_data_archive_export(
    password: String, path: String, kind: String, exporter: String, payload: String,
) -> Result<(), String> {
    if path.chars().count() > 4096 { return Err("备份路径无效".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        crate::data_archive::export(&password, std::path::Path::new(&path), &kind, &exporter, &payload)
    }).await.map_err(|_| "备份任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_data_archive_import(
    state: tauri::State<'_, AppState>, password: String, path: String, kind: String,
) -> Result<crate::data_archive::DataArchiveInfo, String> {
    if path.chars().count() > 4096 { return Err("备份路径无效".into()); }
    let fingerprint = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        crate::data_archive::import(&password, std::path::Path::new(&path), &kind, &fingerprint)
    }).await.map_err(|_| "恢复任务异常".to_owned())?
}

#[derive(serde::Serialize)]
pub struct ProbeStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub requests: Vec<ProbeRequest>,
}

#[tauri::command]
pub async fn v1_start_probe_service(app: tauri::AppHandle, port: u16) -> Result<(), String> {
    if port == 0 { return Err("端口须为 1–65535".into()); }
    tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().start_listener(port, false))
        .await.map_err(|_| "探测服务任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_start_chat_service(app: tauri::AppHandle, port: u16) -> Result<(), String> {
    if port == 0 { return Err("端口须为 1–65535".into()); }
    tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().start_listener(port, true))
        .await.map_err(|_| "聊天服务任务异常".to_owned())?
}

impl AppState {
    /// Data directory, exposed for the plugin protocol handler which runs outside
    /// the command layer and therefore has no `State` accessor of its own.
    pub fn plugin_data_dir(&self) -> std::path::PathBuf { (*self.data_dir).clone() }

    fn start_listener(&self, port: u16, chat: bool) -> Result<(), String> {
        // Port 0 is internal only: bind any free port when the preferred one is taken.
        let mut slot = self.probe_service.lock().map_err(|_| "探测服务不可用".to_owned())?;
        if slot.is_some() {
            // Launch-time auto listening makes repeated "start" calls normal: treat the
            // same mode as success, but never silently switch chat/probe modes.
            return if self.chat_listener.load(Ordering::Acquire) == chat { Ok(()) }
                else { Err("已有监听在运行，请先停止再切换模式".into()) };
        }
        let service = if chat {
            ProbeService::start_with_chat(Arc::clone(&self.identity), port, Arc::clone(&self.store))
        } else {
            let announce = {
                let store = self.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
                let profile = store.get_profile().map_err(|_| "无法读取个人资料".to_owned())?;
                crate::probe_service::LanAnnounce { nickname: profile.nickname, username: profile.username }
            };
            ProbeService::start_announcing(Arc::clone(&self.identity), port, announce, Arc::clone(&self.store))
        };
        let service = service.map_err(|error| {
            crate::log_error!("监听启动失败(port={port}): {error}");
            format!("无法启动服务（端口 {port} 可能被占用，或网络发现不可用）: {error}")
        })?;
        let mut retry = self.retry_queue.lock().map_err(|_| "消息重试服务不可用".to_owned())?;
        if chat {
            *retry = Some(crate::retry_queue::RetryQueue::start(Arc::clone(&self.identity), Arc::clone(&self.store), Arc::clone(&self.outbound_chat))
                .map_err(|_| "无法启动消息重试服务".to_owned())?);
        }
        *slot = Some(service);
        self.chat_listener.store(chat, Ordering::Release);
        Ok(())
    }

    /// One long-lived mDNS browser shared by the LAN list, diagnostics and presence.
    fn ensure_discovery(&self) -> Result<(), String> {
        let mut discovery = self.discovery.lock().map_err(|_| "局域网发现不可用".to_owned())?;
        if discovery.is_none() {
            *discovery = Some(Discovery::browse().map_err(|_| "无法启动局域网发现，请检查网络和防火墙".to_owned())?);
        }
        Ok(())
    }

    /// Restarts a listener whose worker stopped unexpectedly. A listener the user
    /// stopped manually has no service slot, so it is never resurrected silently.
    fn restart_dead_listener(&self) -> bool {
        let (port, chat) = {
            let Ok(mut slot) = self.probe_service.lock() else { return false };
            match slot.as_ref() {
                Some(service) if !service.is_running() => {
                    let port = service.port();
                    let chat = self.chat_listener.load(Ordering::Acquire);
                    slot.take();
                    (port, chat)
                }
                _ => return false,
            }
        };
        self.start_listener(port, chat).is_ok()
    }

    fn stop_listener(&self) -> Result<(), String> {
        // Hold the lifecycle lock until both workers have stopped, so a concurrent
        // start cannot overlap with an old listener or retry worker.
        let mut service = self.probe_service.lock().map_err(|_| "探测服务不可用".to_owned())?;
        let mut retry = self.retry_queue.lock().map_err(|_| "消息重试服务不可用".to_owned())?;
        drop(retry.take());
        drop(service.take());
        self.chat_listener.store(false, Ordering::Release);
        Ok(())
    }
}

#[tauri::command]
pub async fn v1_stop_probe_service(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().stop_listener())
        .await.map_err(|_| "停止服务任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_probe_status(app: tauri::AppHandle) -> Result<ProbeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let slot = state.probe_service.lock().map_err(|_| "探测服务不可用".to_owned())?;
        match slot.as_ref() {
            Some(service) => Ok(ProbeStatus { running: service.is_running(), port: Some(service.port()), requests: service.requests().map_err(str::to_owned)? }),
            None => Ok(ProbeStatus { running: false, port: None, requests: vec![] }),
        }
    }).await.map_err(|_| "读取服务状态任务异常".to_owned())?
}

/// Read-only snapshot for the debug panel: listener, discovery, addresses and
/// counts. It never probes peers or changes any state.
#[tauri::command]
pub async fn v1_network_diagnostics(app: tauri::AppHandle) -> Result<crate::diagnostics::NetworkReport, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().network_report())
        .await.map_err(|_| "网络检测任务异常".to_owned())?
}

impl AppState {
    fn network_report(&self) -> Result<crate::diagnostics::NetworkReport, String> {
        use crate::diagnostics::{local_ipv4_addresses, port_available, NetworkReport};
        let (service_running, service_port) = {
            let slot = self.probe_service.lock().map_err(|_| "探测服务不可用".to_owned())?;
            match slot.as_ref() {
                Some(service) => (service.is_running(), Some(service.port())),
                None => (false, None),
            }
        };
        let chat_enabled = service_running && self.chat_listener.load(Ordering::Acquire);
        let (discovery_started, lan_candidates) = {
            let discovery = self.discovery.lock().map_err(|_| "局域网发现不可用".to_owned())?;
            let started = discovery.is_some();
            let count = discovery.as_ref().and_then(|discovery| discovery.candidates().ok()).map(|items| items.len()).unwrap_or(0);
            (started, count)
        };
        let (default_port, contacts) = {
            let store = self.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
            let port = read_network(&store)?.default_port;
            let contacts = store.list_contacts().map(|items| items.len()).unwrap_or(0);
            (port, contacts)
        };
        let default_port_available = port_available(default_port);
        let local_ipv4 = local_ipv4_addresses();
        let mut notes = Vec::new();
        if !service_running {
            notes.push("聊天服务未启动：局域网用户暂时无法向你发起连接。".to_owned());
        } else if !chat_enabled {
            notes.push("当前监听只接受身份探测，未启用聊天接收。".to_owned());
        }
        if !default_port_available && !(service_running && service_port == Some(default_port)) {
            notes.push(format!("默认端口 {default_port} 已被其他程序占用，启动监听会失败。"));
        }
        if local_ipv4.is_empty() {
            notes.push("未能读取本机 IPv4 地址，请检查网络连接或适配器状态。".to_owned());
        }
        if !discovery_started {
            notes.push("局域网发现尚未启动，可打开「局域网用户」页或使用重建发现。".to_owned());
        } else if lan_candidates == 0 {
            notes.push("已启动发现，但暂未收到同网段广播；可能是无人在线或组播被防火墙拦截。".to_owned());
        }
        Ok(NetworkReport {
            platform: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
            hostname: crate::diagnostics::hostname(),
            local_ipv4,
            service_running,
            chat_enabled,
            service_port,
            default_port,
            default_port_available,
            discovery_started,
            lan_candidates,
            contacts,
            notes,
        })
    }

    /// Restarts the local chat listener on the port it was using, falling back to
    /// the saved default if the old port cannot be bound again.
    fn restart_chat_listener(&self) -> crate::diagnostics::RepairStep {
        use crate::diagnostics::RepairStep;
        let (running_port, saved_port) = {
            let port = self.probe_service.lock().ok().and_then(|slot| slot.as_ref().map(|service| service.port()));
            let saved = self.store.lock().ok().and_then(|store| read_network(&store).ok()).map(|settings| settings.default_port)
                .unwrap_or(DEFAULT_LISTEN_PORT);
            (port, saved)
        };
        let mut target = running_port.unwrap_or(saved_port);
        if let Err(error) = self.stop_listener() {
            return RepairStep { step: "重启聊天服务".into(), ok: false, detail: format!("无法停止现有监听：{error}") };
        }
        match self.start_listener(target, true) {
            Ok(()) => RepairStep { step: "重启聊天服务".into(), ok: true, detail: format!("已在端口 {target} 重新监听") },
            Err(first) if target != saved_port => {
                target = saved_port;
                match self.start_listener(target, true) {
                    Ok(()) => RepairStep { step: "重启聊天服务".into(), ok: true, detail: format!("原端口不可用（{first}），已改用默认端口 {target}") },
                    Err(second) => RepairStep { step: "重启聊天服务".into(), ok: false, detail: format!("重启失败，服务已停止；原端口：{first}；默认端口：{second}") },
                }
            }
            Err(error) => RepairStep { step: "重启聊天服务".into(), ok: false, detail: format!("重启失败，服务已停止：{error}") },
        }
    }

    /// Drops the current browse daemon and starts a fresh mDNS browse. Advertised
    /// service records owned by the chat listener are left untouched.
    fn rebuild_discovery(&self) -> crate::diagnostics::RepairStep {
        use crate::diagnostics::RepairStep;
        let mut slot = match self.discovery.lock() {
            Ok(slot) => slot,
            Err(_) => return RepairStep { step: "重建局域网发现".into(), ok: false, detail: "局域网发现不可用".into() },
        };
        *slot = None;
        match Discovery::browse() {
            Ok(discovery) => {
                let count = discovery.candidates().map(|items| items.len()).unwrap_or(0);
                *slot = Some(discovery);
                RepairStep { step: "重建局域网发现".into(), ok: true, detail: format!("已重新浏览 mDNS，当前候选 {count} 个") }
            }
            Err(_) => RepairStep { step: "重建局域网发现".into(), ok: false, detail: "无法启动局域网发现，请检查网络和防火墙".into() },
        }
    }
}

/// Bounded repair: only restarts the local listener and/or rebuilds mDNS discovery.
/// Identity, contacts, messages and the saved default port are never changed.
#[tauri::command]
pub async fn v1_network_repair(app: tauri::AppHandle, action: String) -> Result<crate::diagnostics::RepairReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut report = crate::diagnostics::RepairReport::new();
        let restart = action == "restart" || action == "all";
        let rediscover = action == "rediscover" || action == "all";
        if !restart && !rediscover { return Err("未知的修复操作".into()); }
        if restart { report.steps.push(state.restart_chat_listener()); }
        if rediscover { report.steps.push(state.rebuild_discovery()); }
        Ok(report)
    }).await.map_err(|_| "网络修复任务异常".to_owned())?
}

/// Read-only storage snapshot: data directory, database, attachment quota and the
/// free space of every receive directory.
#[tauri::command]
pub async fn v1_space_diagnostics(app: tauri::AppHandle) -> Result<crate::diagnostics::SpaceReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        Ok(crate::diagnostics::space_report(&state.data_dir, &store))
    }).await.map_err(|_| "空间检测任务异常".to_owned())?
}

/// Where this install migrated legacy data from, if any; consumed once so the
/// notice shows exactly one time after a fresh install.
#[tauri::command]
pub fn v1_migration_notice(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    let marker = state.data_dir.join("migration-source.txt");
    if !marker.is_file() { return Ok(None); }
    match std::fs::read_to_string(&marker) {
        Ok(text) => { let _ = std::fs::remove_file(&marker); Ok(Some(text.trim().to_owned())) }
        Err(_) => Ok(None),
    }
}

/// Chat display preferences: timestamp granularity for message bubbles.
#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
pub struct ChatDisplaySettings { pub show_seconds: bool }

#[tauri::command]
pub fn v1_chat_display_settings(state: tauri::State<'_, AppState>) -> Result<ChatDisplaySettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let show_seconds = store.get_setting("chat_show_seconds").map_err(|_| "无法读取显示设置".to_owned())?.as_deref() == Some("1");
    Ok(ChatDisplaySettings { show_seconds })
}

#[tauri::command]
pub fn v1_set_chat_display(state: tauri::State<'_, AppState>, show_seconds: bool) -> Result<ChatDisplaySettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("chat_show_seconds", Some(if show_seconds { "1" } else { "0" })).map_err(|_| "无法保存显示设置".to_owned())?;
    Ok(ChatDisplaySettings { show_seconds })
}

/// Interface preferences (sidebar layout, member-name display) reuse the small
/// key/value settings table, so they survive a restart without a migration. The
/// `ui_` prefix is enforced here so these commands can never rewrite feature
/// flags such as `chat_show_seconds`; storage still caps key/value length.
#[tauri::command]
pub fn v1_ui_pref(state: tauri::State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    if !key.starts_with("ui_") { return Err("界面偏好键名不合法".to_owned()); }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.get_setting(&key).map_err(|_| "无法读取界面偏好".to_owned())
}

#[tauri::command]
pub fn v1_set_ui_pref(state: tauri::State<'_, AppState>, key: String, value: Option<String>) -> Result<(), String> {
    if !key.starts_with("ui_") { return Err("界面偏好键名不合法".to_owned()); }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting(&key, value.as_deref()).map_err(|_| "无法保存界面偏好".to_owned())?;
    Ok(())
}

/// Read a persisted window size ("WxH" in logical pixels) for a task/notes
/// popup. Returns None when there is nothing saved or the value is invalid.
pub fn saved_window_size(app: &tauri::AppHandle, key: &str) -> Option<(f64, f64)> {
    let state = app.try_state::<AppState>()?;
    let raw = state.store.lock().ok()?.get_setting(key).ok().flatten()?;
    let mut parts = raw.split('x');
    let w = parts.next()?.parse::<f64>().ok()?;
    let h = parts.next()?.parse::<f64>().ok()?;
    if w >= 100.0 && h >= 100.0 { Some((w, h)) } else { None }
}

/// Persist a window's logical size so the next open restores it.
pub fn save_window_size(app: &tauri::AppHandle, key: &str, w: f64, h: f64) {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(store) = state.store.lock() {
            let _ = store.set_setting(key, Some(&format!("{}x{}", w.round() as i64, h.round() as i64)));
        }
    }
}

/// Clamp a desired popup size to the monitor work area so a low-resolution
/// screen never gets fully covered by a task/notes window. Leaves a margin and
/// caps at 92% of the available area while respecting the supplied minimum.
pub fn fit_window_to_work_area(
    app: &tauri::AppHandle,
    desired_w: f64,
    desired_h: f64,
    min_w: f64,
    min_h: f64,
) -> (f64, f64) {
    let mut w = desired_w.max(min_w);
    let mut h = desired_h.max(min_h);
    let monitor = app.primary_monitor().ok().flatten();
    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let area_w = area.size.width as f64 / scale;
        let area_h = area.size.height as f64 / scale;
        // Keep at least 8% margin so the desktop/taskbar stays visible.
        let cap_w = (area_w * 0.92).max(min_w);
        let cap_h = (area_h * 0.92).max(min_h);
        w = w.min(cap_w);
        h = h.min(cap_h);
    }
    (w, h)
}

/// Exportable conversations for the archive wizard: self, verified direct
/// contacts and active groups.
#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
pub struct ExportTarget { pub kind: String, pub target: String, pub name: String }

#[tauri::command]
pub fn v1_list_export_targets(state: tauri::State<'_, AppState>) -> Result<Vec<ExportTarget>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let self_id = state.identity.fingerprint();
    let rows = store.list_export_targets(&self_id).map_err(|_| "无法读取可导出的会话".to_owned())?;
    Ok(rows.into_iter().map(|(kind, target, name)| ExportTarget { kind, target, name }).collect())
}

/// Exports each selected conversation to its own .qchat file inside `dir`.
#[derive(Clone, Debug, serde::Deserialize, PartialEq, Eq)]
pub struct ExportSelection { pub kind: String, pub target: String }

#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
pub struct ExportBatchReport { pub exported: u32, pub skipped: Vec<String>, pub dir: String }

#[tauri::command]
pub async fn v1_export_chat_archives(state: tauri::State<'_, AppState>, selections: Vec<ExportSelection>,
    password: String, dir: String, include_text: Option<bool>, include_images: Option<bool>, include_files: Option<bool>) -> Result<ExportBatchReport, String> {
    let store = Arc::clone(&state.store);
    let self_id = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        if dir.len() > 4096 || dir.contains('\0') { return Err("导出目录无效".to_owned()); }
        if selections.is_empty() || selections.len() > 500 { return Err("请选择 1–500 个会话".to_owned()); }
        let include_text = include_text.unwrap_or(true);
        let include_images = include_images.unwrap_or(true);
        let include_files = include_files.unwrap_or(true);
        if !include_text && !include_images && !include_files { return Err("至少选择一种导出内容".to_owned()); }
        let guard = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        let root = std::path::Path::new(&dir);
        if !root.is_dir() { return Err("导出目录不存在".to_owned()); }
        // YYYY-MM-DD from the shared logger timestamp (no extra dependency).
        let today = crate::logging::timestamp();
        let stamp = format!("qbird-chat-{}", today.get(..10).unwrap_or_default().replace('-', ""));
        let targets = guard.list_export_targets(&self_id).map_err(|_| "无法读取可导出的会话列表".to_owned())?;
        let mut exported = 0u32; let mut skipped = Vec::new();
        for selection in &selections {
            let name = targets.iter().find(|(kind, target, _)| kind == &selection.kind && target == &selection.target)
                .map(|(_, _, name)| name.clone()).unwrap_or_else(|| selection.target.clone());
            let safe = sanitize_file_name(&name);
            let suffix = sanitize_file_name(&selection.target);
            let path = root.join(format!("{stamp}-{}-{safe}-{suffix}.qchat", sanitize_file_name(&selection.kind)));
            match crate::chatfile::export_with_options(&selection.kind, &selection.target, &password, &guard, &self_id, &path,
                0, 0, None, include_text, include_images, include_files) {
                Ok(_) => exported += 1,
                Err(error) => skipped.push(format!("{name}: {error}")),
            }
        }
        Ok(ExportBatchReport { exported, skipped, dir: dir.clone() })
    }).await.map_err(|_| "聊天记录导出任务异常".to_owned())?
}

fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|c| match c {
        '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
        c if (c as u32) < 32 => '_',
        c => c,
    }).take(80).collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() { "未命名".to_owned() } else { trimmed.to_owned() }
}

/// Deletes a confirmed contact locally; chat history stays on this device.
/// Best-effort: also tells the peer over the authenticated channel so its side
/// marks us as removed and stops sending. A peer that is offline is skipped;
/// the local deletion always succeeds and is never rolled back on send failure.
#[tauri::command]
pub async fn v1_remove_contact(state: tauri::State<'_, AppState>, fingerprint: String) -> Result<bool, String> {
    if !crate::storage::valid_fingerprint_public(&fingerprint) { return Err("联系人标识无效".into()); }
    let (address, removed) = {
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        // Read the saved address before tombstoning; verified_contact_addresses
        // and contact_address lookups do not need the row to stay verified.
        let address = store.contact_address(&fingerprint).ok().flatten();
        let removed = store.remove_contact(&fingerprint).map_err(|_| "无法删除联系人".to_owned())?;
        (address, removed)
    };
    if removed {
        if let Some(address) = address {
            if let Ok(parsed) = crate::address::parse_manual_address(&address) {
                notify_removed_async(Arc::clone(&state.identity), fingerprint.clone(), parsed);
            }
        }
    }
    Ok(removed)
}

/// Send a ContactRemoved notice off the UI thread. No queue: an offline peer
/// learns on its next contact with us (its verified guard already blocks us on
/// our side, and re-adding re-establishes trust explicitly).
fn notify_removed_async(identity: Arc<Identity>, peer: String, address: std::net::SocketAddr) {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    if SystemRandom::new().fill(&mut bytes).is_err() { return; }
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64).unwrap_or(0);
    if at <= 0 { return; }
    std::thread::spawn(move || {
        if let Err(error) = crate::chat_transport::send_contact_removed(&identity, &peer, address, &id, at) {
            crate::log_warn!("contact removal notice to {} failed: {}", &peer[..peer.len().min(16)], error);
        }
    });
}

/// Returns the timestamp at which this peer removed us, if it did.
#[tauri::command]
pub fn v1_peer_removed_at(state: tauri::State<'_, AppState>, peer: String) -> Result<Option<i64>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .peer_removed_at(&peer).map_err(|_| "无法读取联系人状态".to_owned())
}

/// Recent application log text for the debug panel (at most 256 KiB).
#[tauri::command]
pub fn v1_read_logs() -> Result<String, String> {
    crate::logging::read_recent(256 * 1024).map_err(|error| format!("无法读取日志: {error}"))
}

/// Opens the folder that holds qbird.log in the system file manager.
#[tauri::command]
pub fn v1_open_logs_dir() -> Result<(), String> {
    let path = crate::logging::log_path()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .ok_or_else(|| "日志目录不可用".to_owned())?;
    open_url(&path.to_string_lossy())
}

struct ProbeGuard(Arc<AtomicBool>);
impl Drop for ProbeGuard { fn drop(&mut self) { self.0.store(false, Ordering::Release); } }

#[tauri::command]
pub async fn v1_probe_peer(state: tauri::State<'_, AppState>, address: String) -> Result<String, String> {
    let address = crate::address::parse_manual_address(&address).map_err(str::to_owned)?;
    if state.outbound_probe.swap(true, Ordering::AcqRel) { return Err("已有身份探测正在进行".into()); }
    let guard = ProbeGuard(Arc::clone(&state.outbound_probe));
    *state.last_outbound_fingerprint.lock().map_err(|_| "身份探测不可用".to_owned())? = None;
    let identity = Arc::clone(&state.identity);
    let last = Arc::clone(&state.last_outbound_fingerprint);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let fingerprint = crate::probe::connect(&identity, address).map_err(|_| "探测失败：对方可能离线、端口错误或网络受阻".to_owned())?;
        *last.lock().map_err(|_| "身份探测不可用".to_owned())? = Some(fingerprint.clone());
        Ok(fingerprint)
    }).await.map_err(|_| "身份探测不可用".to_owned())?
}

impl AppState {
    fn confirm_observed(&self, fingerprint: &str, checked_fingerprint: &str, display_name: &str) -> Result<(), String> {
        if fingerprint != checked_fingerprint || fingerprint == self.identity.fingerprint() {
            return Err("指纹不一致或不能添加本机身份".into());
        }
        let name = display_name.trim();
        if name.is_empty() || name.chars().count() > 64 { return Err("联系人名称须为 1–64 个字符".into()); }
        let outbound = self.last_outbound_fingerprint.lock().map_err(|_| "身份探测不可用".to_owned())?;
        let service = self.probe_service.lock().map_err(|_| "探测服务不可用".to_owned())?;
        let inbound = match service.as_ref() {
            Some(service) => service.requests().map_err(str::to_owned)?.iter().any(|request| request.fingerprint == fingerprint),
            None => false,
        };
        if outbound.as_deref() != Some(fingerprint) && !inbound {
            return Err("探测记录不存在，请重新探测".into());
        }
        let store = self.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        store.add_candidate(fingerprint, name).map_err(|_| "无法保存联系人".to_owned())?;
        if !store.is_verified(fingerprint).map_err(|_| "无法读取联系人".to_owned())? {
            if !store.confirm_candidate(fingerprint).map_err(|_| "无法确认联系人".to_owned())? {
                return Err("无法确认联系人".into());
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub fn v1_confirm_contact(state: tauri::State<'_, AppState>, fingerprint: String, checked_fingerprint: String, display_name: String) -> Result<(), String> {
    state.confirm_observed(&fingerprint, &checked_fingerprint, &display_name)
}

/// Rebuilds the mDNS announcement after the local profile changed, so peers see the
/// new nickname instead of what was broadcast at launch.
#[tauri::command]
pub async fn v1_refresh_listener(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (port, chat) = {
            let slot = state.probe_service.lock().map_err(|_| "探测服务不可用".to_owned())?;
            match slot.as_ref() {
                Some(service) => (service.port(), state.chat_listener.load(Ordering::Acquire)),
                None => return Err("监听未启动".to_owned()),
            }
        };
        state.stop_listener()?;
        for attempt in 0..3u64 {
            if attempt > 0 { std::thread::sleep(std::time::Duration::from_millis(250 * attempt)); }
            if state.start_listener(port, chat).is_ok() { return Ok(()); }
        }
        Err("刷新监听失败，请在局域网用户页重新开始监听".to_owned())
    }).await.map_err(|_| "刷新监听任务异常".to_owned())?
}

#[tauri::command]
pub fn v1_discovery_snapshot(state: tauri::State<'_, AppState>) -> Result<Vec<crate::discovery::Candidate>, String> {
    state.ensure_discovery()?;
    let discovery = state.discovery.lock().map_err(|_| "局域网发现不可用".to_owned())?;
    discovery.as_ref().expect("initialized above").candidates().map_err(str::to_owned)
}

/// Launch-time listener: Qbird listens as soon as it starts, so peers can reach it
/// without opening the discover page first.
pub fn start_listener_on_launch(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        let port = {
            let Ok(store) = state.store.lock() else { return };
            read_network(&store).map(|settings| settings.default_port).unwrap_or(DEFAULT_LISTEN_PORT)
        };
        // The previous instance may still be releasing the port.
        for attempt in 0..4u64 {
            if attempt > 0 { std::thread::sleep(std::time::Duration::from_millis(300 * attempt)); }
            match state.start_listener(port, true) {
                Ok(()) => {
                    crate::log_info!("启动监听成功，端口 {port}（第 {} 次尝试）", attempt + 1);
                    let _ = state.ensure_discovery();
                    return;
                }
                Err(error) => crate::log_warn!("启动监听失败（第 {} 次，端口 {port}）: {error}", attempt + 1),
            }
        }
        // Last resort: bind any free port; mDNS advertises the actual one.
        match state.start_listener(0, true) {
            Ok(()) => {
                crate::log_info!("首选端口不可用，已改用随机端口监听");
                let _ = state.ensure_discovery();
            }
            Err(error) => crate::log_error!("启动监听完全失败（含随机端口）: {error}"),
        }
    });
}

/// Supervises the listener: a worker that died without a manual stop is restarted.
pub fn watch_listener(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(15));
        let state = app.state::<AppState>();
        if state.restart_dead_listener() { let _ = state.ensure_discovery(); }
    });
}

impl AppState {
    pub fn initialize(dir: &Path) -> InitResult<Self> {
        fs::create_dir_all(dir)?;
        let identity_path = dir.join("identity.bin");
        let database_path = dir.join("qbird.sqlite3");
        // Losing an existing identity is not permission to silently create a new one.
        if database_path.exists() && !identity_path.exists() {
            return Err(io::Error::new(io::ErrorKind::NotFound, "identity file is missing while the database exists; restore the identity before starting").into());
        }
        let identity = Arc::new(Identity::load_or_create(&identity_path)?);
        let store = Store::open(&database_path)?;
        // Pin the identity fingerprint so archives can verify ownership by the
        // recorded value instead of guessing from group membership.
        if let Err(error) = store.record_self_fingerprint_once(&identity.fingerprint()) {
            crate::log_warn!("记录本地身份指纹失败: {error}");
        }
        // Bug fix: create the default receive folders eagerly so the settings page
        // no longer reports "directory missing" on a fresh install.
        for kind in [crate::storage::RecvKind::Direct, crate::storage::RecvKind::Group] {
            if let Err(error) = std::fs::create_dir_all(store.recv_dir(kind)) {
                crate::log_warn!("创建接收目录失败({kind:?}): {error}");
            }
        }
        // A configured lock always starts locked, even after a crash.
        let locked = crate::lock::is_configured(&store).unwrap_or(false);
        Ok(Self { identity, store: Arc::new(Mutex::new(store)), discovery: Mutex::new(None), probe_service: Mutex::new(None), retry_queue: Mutex::new(None), outbound_probe: Arc::new(AtomicBool::new(false)), outbound_chat: Arc::new(AtomicBool::new(false)), last_outbound_fingerprint: Arc::new(Mutex::new(None)), locked: AtomicBool::new(locked), data_dir: Arc::new(dir.to_path_buf()), capture: Mutex::new(None), capture_seq: AtomicU64::new(0), chat_listener: AtomicBool::new(false) })
    }
}

#[tauri::command]
pub fn identity_fingerprint(state: tauri::State<'_, AppState>) -> String {
    state.identity.fingerprint()
}

/// Identity state used by the task center to detect a device change whose data
/// was restored but whose private key was not (e.g. copying the portable folder
/// to a new machine, where DPAPI-bound `identity.bin` no longer decrypts).
///
/// `self_fingerprint` is pinned once at first launch (`INSERT OR IGNORE`), so a
/// mismatch means the data belongs to a *different* identity than the one now
/// loaded. Task events addressed to the recorded fingerprint can never reach
/// this device, so the UI should nudge the user to import the .quser archive.
#[derive(serde::Serialize)]
pub struct TaskIdentityStatus {
    pub current_fingerprint: String,
    pub recorded_fingerprint: Option<String>,
    /// True only when a recorded identity exists and differs from the current
    /// one. A fresh install (no recorded value) is never flagged.
    pub mismatch: bool,
}

/// Pure ownership check: only a *recorded* identity that differs is a mismatch.
/// A fresh install records the current key on first launch, so `None` is safe.
fn identity_mismatch(current: &str, recorded: Option<&str>) -> bool {
    recorded.is_some_and(|value| value != current)
}

#[tauri::command]
pub fn v1_task_identity_status(state: tauri::State<'_, AppState>) -> TaskIdentityStatus {
    let current = state.identity.fingerprint();
    let recorded = state.store.lock().ok()
        .and_then(|store| store.recorded_self_fingerprint().ok().flatten());
    let mismatch = identity_mismatch(&current, recorded.as_deref());
    TaskIdentityStatus { current_fingerprint: current, recorded_fingerprint: recorded, mismatch }
}

/// Re-broadcast a task as a bootstrap `member_add` event targeted at one member.
///
/// `member_add` carrying a full task snapshot is exempt from the receiver's
/// membership re-check, so this revives a task on a peer that lost its local
/// copy (reinstall) or never received the original `create`. It reuses the
/// durable outbox + 10s flusher, so an offline recipient is covered too.
#[tauri::command]
pub fn v1_task_resend_to(
    state: tauri::State<'_, AppState>,
    task_id: String,
    fingerprint: String,
) -> Result<(), String> {
    let Some(handle) = crate::task_sync_net::store_handle() else {
        return Err("任务同步不可用".to_owned());
    };
    let mut guard = handle.lock().map_err(|_| "任务存储不可用".to_owned())?;
    let snapshot = guard.get(&task_id).ok().flatten()
        .ok_or_else(|| "任务不存在".to_owned())?;
    if !guard.members(&task_id).unwrap_or_default()
        .iter().any(|m| m.fingerprint == fingerprint)
    {
        return Err("该成员不在任务中".to_owned());
    }
    let members_payload: Vec<serde_json::Value> = guard.members(&task_id).unwrap_or_default()
        .iter()
        .map(|m| serde_json::json!({ "fingerprint": m.fingerprint, "role": m.role }))
        .collect();
    let payload = serde_json::json!({
        "_kind": "member_add",
        "_data": fingerprint,
        "_role": snapshot.owner_fingerprint.clone(),
        "_task": snapshot,
        "_members": members_payload,
        "_resend": true,
    }).to_string();
    let event = guard.append_event(&crate::task_store::NewEvent {
        task_id: task_id.clone(),
        actor_fingerprint: state.identity.fingerprint(),
        op: "member_add".into(),
        payload,
        reason: Some("重新发送任务快照".to_owned()),
        before: None,
        after: None,
        signature: Some("owner-signed".to_owned()),
    }).map_err(|_| "无法生成重发事件".to_owned())?;
    crate::task_sync_net::broadcast_event(&event, &guard);
    drop(guard);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(())
}

#[tauri::command]
pub fn v1_profile(state: tauri::State<'_, AppState>) -> Result<crate::storage::Profile, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .get_profile().map_err(|_| "无法读取个人资料".to_owned())
}

/// Stable short identifier derived from the identity fingerprint. Display only.
pub(crate) fn qbird_id(fingerprint: &str) -> String {
    let upper = fingerprint.to_ascii_uppercase();
    if upper.len() < 8 { return "QB-0000-0000".to_owned(); }
    format!("QB-{}-{}", &upper[0..4], &upper[4..8])
}

#[tauri::command]
pub fn v1_identity_id(state: tauri::State<'_, AppState>) -> String {
    qbird_id(&state.identity.fingerprint())
}

#[tauri::command]
pub fn v1_set_username(state: tauri::State<'_, AppState>, username: String) -> Result<crate::storage::Profile, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if !store.set_username(&username).map_err(|_| "无法保存用户名".to_owned())? {
        return Err("用户名须为 2–20 位英文字母、数字或下划线，不能以数字开头".into());
    }
    store.get_profile().map_err(|_| "无法读取个人资料".to_owned())
}

#[derive(serde::Serialize)]
pub struct OnboardingState {
    pub done: bool,
    pub profile: crate::storage::Profile,
    pub qbird_id: String,
}

#[tauri::command]
pub fn v1_onboarding_state(state: tauri::State<'_, AppState>) -> Result<OnboardingState, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let profile = store.get_profile().map_err(|_| "无法读取个人资料".to_owned())?;
    let done = store.onboarding_done().map_err(|_| "无法读取引导状态".to_owned())?;
    Ok(OnboardingState { done, profile, qbird_id: qbird_id(&state.identity.fingerprint()) })
}

/// Saves the first-run answers in one step. `recv_dir` empty means keep the default.
#[tauri::command]
pub fn v1_complete_onboarding(
    state: tauri::State<'_, AppState>, nickname: String, username: String, email: String, recv_dir: Option<String>,
) -> Result<crate::storage::Profile, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if !store.set_profile(&nickname, &email).map_err(|_| "无法保存个人资料".to_owned())? {
        return Err("昵称不超过 64 字符；邮箱需包含一个 @ 或留空".into());
    }
    if !store.set_username(&username).map_err(|_| "无法保存用户名".to_owned())? {
        return Err("用户名须为 2–20 位英文字母、数字或下划线，不能以数字开头".into());
    }
    if let Some(dir) = recv_dir.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let exe_dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf));
        let data_dir = store.data_dir().to_path_buf();
        let cleaned = crate::files::validate_recv_dir(dir, exe_dir.as_deref(), Some(&data_dir))?;
        store.set_recv_dir(crate::storage::RecvKind::Direct, Some(&cleaned)).map_err(|_| "无法保存接收目录".to_owned())?;
    }
    store.set_onboarding_done().map_err(|_| "无法保存引导状态".to_owned())?;
    store.get_profile().map_err(|_| "无法读取个人资料".to_owned())
}

/// One LAN row: advertised display hints plus the identity proven by probing its address.
#[derive(serde::Serialize)]
pub struct LanPerson {
    pub service_name: String,
    pub address: String,
    pub fingerprint: String,
    pub qbird_id: String,
    pub nickname: Option<String>,
    pub username: Option<String>,
    pub known: bool,
    pub verified: bool,
    /// True when this fingerprint was once a contact but was removed (by either
    /// side). Discovery still shows the online node, but labels it "removed"
    /// rather than a stranger or a friend.
    pub removed: bool,
}

#[tauri::command]
pub async fn v1_lan_people(state: tauri::State<'_, AppState>) -> Result<Vec<LanPerson>, String> {
    let candidates = {
        let mut discovery = state.discovery.lock().map_err(|_| "局域网发现不可用".to_owned())?;
        if discovery.is_none() {
            *discovery = Some(Discovery::browse().map_err(|_| "无法启动局域网发现，请检查网络和防火墙".to_owned())?);
        }
        discovery.as_ref().expect("initialized above").candidates().map_err(str::to_owned)?
    };
    let identity = Arc::clone(&state.identity);
    // Probing is cheap but bounded: at most 24 candidates, 600 ms each, sequential so a
    // crowded network cannot stall the UI thread or flood peers.
    let probed = tauri::async_runtime::spawn_blocking(move || {
        let mut rows = Vec::new();
        for candidate in candidates.into_iter().take(24) {
            let Some(address) = candidate.addresses.first().cloned() else { continue };
            let Ok(addr) = address.parse::<SocketAddr>() else { continue };
            if let Ok(fingerprint) = crate::probe::connect_with_timeout(&identity, addr, Duration::from_millis(600)) {
                if fingerprint != identity.fingerprint() { rows.push((candidate, address, fingerprint)); }
            }
        }
        rows
    }).await.map_err(|_| "局域网探测任务异常".to_owned())?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let contacts = store.list_contacts().map_err(|_| "无法读取联系人".to_owned())?;
    Ok(probed.into_iter().map(|(candidate, address, fingerprint)| {
        let existing = contacts.iter().find(|contact| contact.fingerprint == fingerprint);
        // `list_contacts` hides removed tombstones, so ask the full table for
        // this fingerprint to tell "removed" apart from "never a contact".
        let trust = store.contact_trust_state(&fingerprint).ok().flatten();
        let removed = trust.as_deref() == Some("removed");
        LanPerson {
            service_name: candidate.service_name,
            address,
            qbird_id: qbird_id(&fingerprint),
            nickname: existing.map(|contact| contact.display_name.clone()).or(candidate.nickname),
            username: existing.and_then(|contact| contact.username.clone()).or(candidate.username),
            known: existing.is_some_and(|contact| contact.trust_state == "verified"),
            verified: existing.is_some_and(|contact| contact.trust_state == "verified"),
            removed,
            fingerprint,
        }
    }).collect())
}

/// Adds a discovered peer without asking the user to compare fingerprints by hand.
/// The address is probed again so the stored fingerprint always matches the live peer.
#[tauri::command]
pub async fn v1_add_contact(
    state: tauri::State<'_, AppState>, address: String, fingerprint: String, display_name: String, username: Option<String>,
    sender_nickname: Option<String>, sender_username: Option<String>, reason: Option<String>,
) -> Result<String, String> {
    let address = crate::address::parse_manual_address(&address).map_err(str::to_owned)?;
    if !crate::storage::valid_fingerprint_public(&fingerprint) { return Err("身份标识格式不正确".into()); }
    if fingerprint == state.identity.fingerprint() { return Err("不能添加本机身份".into()); }
    let name = display_name.trim().to_owned();
    if name.is_empty() || name.chars().count() > 64 { return Err("联系人名称须为 1–64 个字符".into()); }
    let username = username.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty());
    if let Some(value) = username.as_deref() {
        if !crate::storage::valid_username_public(value) { return Err("对方用户名格式不正确".into()); }
    }
    let profile_override = match sender_nickname.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty()) {
        Some(nickname) => {
            if nickname.chars().count() > 64 || nickname.chars().any(char::is_control) { return Err("本机昵称格式不正确".into()); }
            let sender_username = sender_username.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty());
            if sender_username.as_deref().is_some_and(|value| !crate::storage::valid_username_public(value)) { return Err("本机用户名格式不正确".into()); }
            Some((nickname, sender_username))
        }
        None => None,
    };
    let reason = reason.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty());
    if reason.as_deref().is_some_and(|value| value.len() > 600 || value.chars().any(char::is_control)) { return Err("验证信息过长或包含无效字符".into()); }
    let (nickname, sender_username) = {
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        if store.is_verified(&fingerprint).map_err(|_| "无法读取联系人".to_owned())? { return Ok("accepted".into()); }
        let profile = store.get_profile().map_err(|_| "无法读取个人资料".to_owned())?;
        profile_override.unwrap_or((profile.nickname, Some(profile.username).filter(|value| !value.is_empty())))
    };
    if nickname.trim().is_empty() { return Err("请先填写自己的昵称".into()); }
    let local_address = local_contact_address(&state);
    if state.outbound_probe.swap(true, Ordering::AcqRel) { return Err("已有身份探测正在进行，请稍后重试".into()); }
    let guard = ProbeGuard(Arc::clone(&state.outbound_probe));
    let identity = Arc::clone(&state.identity);
    let expected = fingerprint.clone();
    let store = Arc::clone(&state.store);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        use crate::probe::{ContactAnnounce, ContactReply};
        let mut message = ContactAnnounce { nickname, username: sender_username, kind: Some("policy".into()), address: local_address, reason: None, request_id: None };
        let policy = crate::probe::contact_exchange(&identity, address, &message, &expected)
            .map_err(|_| "无法安全连接对方：请确认对方在线，且双方都已升级到支持加密好友添加的版本".to_owned())?;
        if policy == ContactReply::Unavailable { return Err("对方当前不接受添加请求".into()); }
        if policy == ContactReply::VerifyRequired && reason.is_none() { return Ok("verify_required".into()); }
        if !matches!(policy, ContactReply::Accepted | ContactReply::VerifyRequired) { return Err("对方返回了无效状态".into()); }
        let request_id = {
            let store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
            store.create_contact_request("out", &expected, &name, username.as_deref(), Some(&address.to_string()), unix_now()?)
                .map_err(|_| "无法保存好友申请".to_owned())?.ok_or("无法保存好友申请".to_owned())?.id
        };
        message.kind = Some("request".into());
        message.reason = reason;
        message.request_id = Some(request_id.clone());
        match crate::probe::contact_exchange(&identity, address, &message, &expected)
            .map_err(|_| "申请发送未确认，请检查网络后重试".to_owned())? {
            ContactReply::Accepted => {
                let store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
                if store.resolve_contact_request(&request_id, true, unix_now()?).map_err(|_| "无法保存联系人".to_owned())?.is_none()
                    && !store.is_verified(&expected).unwrap_or(false) { return Err("无法保存联系人".into()); }
                Ok("accepted".into())
            }
            ContactReply::Pending => Ok("pending".into()),
            ContactReply::VerifyRequired => Ok("verify_required".into()),
            _ => Err("对方未接受添加请求".into()),
        }
    }).await.map_err(|_| "好友添加任务异常".to_owned())?
}

#[derive(serde::Serialize)]
pub struct ContactSyncSettings { pub auto_accept: bool }

#[tauri::command]
pub fn v1_contact_sync_settings(state: tauri::State<'_, AppState>) -> Result<ContactSyncSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(ContactSyncSettings { auto_accept: store.auto_accept_contacts().map_err(|_| "无法读取联系人设置".to_owned())? })
}

#[tauri::command]
pub fn v1_set_contact_sync(state: tauri::State<'_, AppState>, auto_accept: bool) -> Result<ContactSyncSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_auto_accept_contacts(auto_accept).map_err(|_| "无法保存联系人设置".to_owned())?;
    Ok(ContactSyncSettings { auto_accept })
}

#[tauri::command]
pub fn v1_set_profile(state: tauri::State<'_, AppState>, nickname: String, email: String) -> Result<crate::storage::Profile, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if !store.set_profile(&nickname, &email).map_err(|_| "无法保存个人资料".to_owned())? {
        return Err("昵称不超过 64 字符；邮箱需包含一个 @ 或留空".into());
    }
    let profile = store.get_profile().map_err(|_| "无法读取个人资料".to_owned())?;
    drop(store);
    // Push the new nickname to every verified contact right away; offline
    // peers fail silently and catch up via the post-ack announcement.
    let identity = Arc::clone(&state.identity);
    let store_arc = Arc::clone(&state.store);
    std::thread::spawn(move || {
        let targets = match store_arc.lock() {
            Ok(store) => store.verified_contact_addresses().unwrap_or_default(),
            Err(_) => return,
        };
        for (peer, address) in targets {
            if let Ok(parsed) = address.parse::<SocketAddr>() {
                let _ = crate::chat_transport::announce_profile_now(&identity, &store_arc, &peer, parsed);
            }
        }
    });
    Ok(profile)
}

/// Receive policy plus the sources the user chose not to be asked about again.
#[derive(serde::Serialize)]
pub struct FileAcceptSettings {
    pub mode: String,
    pub remembered: Vec<String>,
}

fn accept_settings(store: &Store) -> Result<FileAcceptSettings, String> {
    let mode = store.file_accept_mode().map_err(|_| "无法读取接收设置".to_owned())?;
    let remembered = store.remembered_file_sources().map_err(|_| "无法读取接收设置".to_owned())?;
    Ok(FileAcceptSettings { mode: mode.as_str().to_owned(), remembered })
}

#[tauri::command]
pub fn v1_file_accept_settings(state: tauri::State<'_, AppState>) -> Result<FileAcceptSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    accept_settings(&store)
}

/// `mode` is one of `always`, `remember` or `auto`.
#[tauri::command]
pub fn v1_set_file_accept_policy(state: tauri::State<'_, AppState>, mode: String) -> Result<FileAcceptSettings, String> {
    let parsed = crate::storage::FileAcceptMode::parse(&mode).ok_or_else(|| "未知的接收策略".to_owned())?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_file_accept_mode(parsed).map_err(|_| "无法保存接收设置".to_owned())?;
    accept_settings(&store)
}

#[tauri::command]
pub fn v1_forget_file_sources(state: tauri::State<'_, AppState>) -> Result<FileAcceptSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.forget_file_sources().map_err(|_| "无法清除记住的来源".to_owned())?;
    accept_settings(&store)
}

/// Effective receive directories plus whether each one is a user choice.
#[derive(serde::Serialize)]
pub struct FileRecvSettings {
    pub direct: String,
    pub group: String,
    pub direct_custom: bool,
    pub group_custom: bool,
    pub direct_layout: String,
    pub group_layout: String,
    pub direct_layout_custom: bool,
    pub group_layout_custom: bool,
}

fn recv_settings(store: &Store) -> FileRecvSettings {
    use crate::storage::RecvKind;
    FileRecvSettings {
        direct: store.recv_dir(RecvKind::Direct).to_string_lossy().to_string(),
        group: store.recv_dir(RecvKind::Group).to_string_lossy().to_string(),
        direct_custom: store.recv_dir_custom(RecvKind::Direct),
        group_custom: store.recv_dir_custom(RecvKind::Group),
        direct_layout: store.recv_layout(RecvKind::Direct),
        group_layout: store.recv_layout(RecvKind::Group),
        direct_layout_custom: store.recv_layout_custom(RecvKind::Direct),
        group_layout_custom: store.recv_layout_custom(RecvKind::Group),
    }
}

#[tauri::command]
pub fn v1_file_recv_settings(state: tauri::State<'_, AppState>) -> Result<FileRecvSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(recv_settings(&store))
}

/// `path` empty or missing restores the built-in default for that kind.
#[tauri::command]
pub fn v1_set_file_recv_dir(state: tauri::State<'_, AppState>, kind: String, path: Option<String>) -> Result<FileRecvSettings, String> {
    let recv_kind = match kind.as_str() {
        "direct" => crate::storage::RecvKind::Direct,
        "group" => crate::storage::RecvKind::Group,
        _ => return Err("未知的会话类型".to_owned()),
    };
    let cleaned = match path.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            let exe_dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf));
            // A receive folder inside the installed data directory is allowed; the rest
            // of the install directory is not, because uninstall removes it.
            let data_dir = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.data_dir().to_path_buf();
            Some(crate::files::validate_recv_dir(value, exe_dir.as_deref(), Some(&data_dir))?)
        }
        None => None,
    };
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_recv_dir(recv_kind, cleaned.as_deref()).map_err(|_| "无法保存接收目录".to_owned())?;
    Ok(recv_settings(&store))
}

/// `template` `None` restores the built-in default layout; `Some("")` saves a
/// flat layout (files land directly in the receive folder).
#[tauri::command]
pub fn v1_set_file_recv_layout(state: tauri::State<'_, AppState>, kind: String, template: Option<String>) -> Result<FileRecvSettings, String> {
    let recv_kind = match kind.as_str() {
        "direct" => crate::storage::RecvKind::Direct,
        "group" => crate::storage::RecvKind::Group,
        _ => return Err("未知的会话类型".to_owned()),
    };
    let cleaned = match template.as_deref() {
        Some(value) => Some(crate::files::validate_recv_layout(value)?),
        None => None,
    };
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_recv_layout(recv_kind, cleaned.as_deref()).map_err(|_| "无法保存目录模板".to_owned())?;
    Ok(recv_settings(&store))
}

#[derive(serde::Serialize)]
pub struct RecvLayoutPreview {
    pub direct: String,
    pub group: String,
}

fn recv_layout_example(template: &str, name: &str, group: &str, sender: &str, date: &str) -> String {
    let mut segments = crate::files::render_recv_layout(template, name, group, sender, date);
    segments.push("report.pdf".to_owned());
    segments.join("/")
}

/// Example receive paths for the settings preview, rendered with localized
/// placeholder labels instead of sample people. Invalid templates render as
/// the flat layout here; saving still validates strictly.
#[tauri::command]
pub fn v1_recv_layout_preview(direct: String, group: String, name_label: String, group_label: String, sender_label: String) -> Result<RecvLayoutPreview, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64).map_err(|_| "系统时间异常".to_owned())?;
    let date = crate::storage::recv_date_label(now);
    Ok(RecvLayoutPreview {
        direct: recv_layout_example(&direct, &name_label, "", &sender_label, &date),
        group: recv_layout_example(&group, &name_label, &group_label, &sender_label, &date),
    })
}

#[tauri::command]
pub fn v1_file_offer_requests(state: tauri::State<'_, AppState>, peer: String)
    -> Result<Vec<crate::storage::FileOfferRequest>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_file_offer_requests(&peer).map_err(|_| "无法读取待确认文件".to_owned())
}

#[tauri::command]
pub fn v1_group_file_offer_requests(state: tauri::State<'_, AppState>, group_id: String)
    -> Result<Vec<crate::storage::FileOfferRequest>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_group_file_offer_requests(&group_id).map_err(|_| "无法读取待确认文件".to_owned())
}

/// Cross-conversation pending offers for the global "files waiting" banner.
#[tauri::command]
pub fn v1_pending_file_offers(state: tauri::State<'_, AppState>)
    -> Result<Vec<crate::storage::FileOfferRequest>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_pending_file_offers().map_err(|_| "无法读取待确认文件".to_owned())
}

/// Accepting a deferred offer lets the sender's next retry proceed automatically.
/// `dir` is an optional one-shot "save as" destination for this file.
#[tauri::command]
pub fn v1_resolve_file_offer(state: tauri::State<'_, AppState>, id: String, accept: bool, dir: Option<String>) -> Result<bool, String> {
    let chosen = match dir.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            let exe_dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf));
            let data_dir = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.data_dir().to_path_buf();
            Some(crate::files::validate_recv_dir(value, exe_dir.as_deref(), Some(&data_dir))?)
        }
        None => None,
    };
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .resolve_file_offer(&id, accept, chosen.as_deref()).map_err(|_| "无法更新文件确认状态".to_owned())
}

/// Hold a transfer: bytes are kept and the retry worker stops re-offering it.
#[tauri::command]
pub fn v1_hold_file_transfer(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64).map_err(|_| "系统时间异常".to_owned())?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .hold_file_transfer(&id, now).map_err(|_| "无法暂停传输".to_owned())?;
    Ok(true)
}

/// Resume from the recorded offset on the next offer.
#[tauri::command]
pub fn v1_resume_file_transfer(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64).map_err(|_| "系统时间异常".to_owned())?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .resume_file_transfer(&id, now).map_err(|_| "无法继续传输".to_owned())?;
    Ok(true)
}

/// Remember a contact or group so later offers from it skip the prompt.
#[tauri::command]
pub fn v1_remember_file_source(state: tauri::State<'_, AppState>, source: String) -> Result<FileAcceptSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.remember_file_source(&source).map_err(|_| "无法记住该来源".to_owned())?;
    accept_settings(&store)
}

/// Creates the hidden capture overlay window if it does not exist yet, wiring
/// the destroy safety net. The window is created once and reused by every
/// capture; the startup warmup also calls this shortly after launch so the
/// first screenshot does not pay the WebView2 creation cost.
pub fn ensure_capture_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window("capture") { return Ok(window); }
    let window = match tauri::WebviewWindowBuilder::new(app, "capture", tauri::WebviewUrl::App("capture.html".into()))
        .title("Qbird 截图")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .build()
    {
        Ok(window) => window,
        Err(_) => return Err("无法打开截图窗口".to_owned()),
    };
    let handle = app.clone();
    window.on_window_event(move |event| {
        // Safety net: the app must never stay invisible if the overlay goes away.
        if let tauri::WindowEvent::Destroyed = event {
            if let Some(main) = handle.get_webview_window("main") {
                let _ = main.show();
                force_show(&main);
                let _ = main.set_focus();
            }
            if let Some(state) = handle.try_state::<AppState>() {
                if let Ok(mut slot) = state.capture.lock() { *slot = None; }
            }
        }
    });
    Ok(window)
}

/// Warms up the capture overlay in the background so the first screenshot is
/// as fast as every later one (the WebView2 window already exists by then).
pub fn prewarm_capture_window(app: &tauri::AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Give the main window's first paint a head start before spending main-
        // thread time on the hidden overlay.
        std::thread::sleep(std::time::Duration::from_secs(2));
        let _ = ensure_capture_window(&handle);
    });
}

/// Validates a Save As target: absolute path, .png extension, real PNG bytes.
/// Split out from the command so the rules are testable without a Tauri handle.
pub fn validate_save_as_png(bytes: &[u8], path: &std::path::Path) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > 16 * 1024 * 1024 { return Err("图片大小无效".into()); }
    let is_png = bytes.len() > 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if !is_png { return Err("图片内容与格式不符".into()); }
    if !path.is_absolute() { return Err("保存路径必须为绝对路径".into()); }
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("png") => {}
        _ => return Err("保存路径必须以 .png 结尾".into()),
    }
    Ok(())
}

/// Saves the edited screenshot to a user-chosen PNG path (Save as…). The overlay
/// stays open on failure so the user can retry with another location.
#[tauri::command]
pub fn v1_save_capture_as(bytes: Vec<u8>, path: String) -> Result<(), String> {
    let target = std::path::Path::new(&path);
    validate_save_as_png(&bytes, target)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建保存目录".to_owned())?;
    }
    std::fs::write(target, &bytes).map_err(|_| "无法保存图片".to_owned())
}

/// Saves a cropped PNG/BMP into the app temp folder and returns its path.
#[tauri::command]
pub fn v1_save_temp_image(state: tauri::State<'_, AppState>, bytes: Vec<u8>, extension: String) -> Result<String, String> {
    if bytes.is_empty() || bytes.len() > 16 * 1024 * 1024 { return Err("图片大小无效".into()); }
    let is_png = bytes.len() > 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    let is_bmp = bytes.len() > 2 && &bytes[..2] == b"BM";
    let extension = match extension.as_str() {
        "png" if is_png => "png",
        "bmp" if is_bmp => "bmp",
        _ => return Err("图片内容与格式不符".into()),
    };
    let dir = state.data_dir.join("temp");
    std::fs::create_dir_all(&dir).map_err(|_| "无法创建临时目录".to_owned())?;
    let now = unix_now()?;
    let name = format!("shot-{}-{}-{}.{}", std::process::id(), now,
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0), extension);
    let path = dir.join(name);
    std::fs::write(&path, &bytes).map_err(|_| "无法保存截图".to_owned())?;
    path.to_str().map(str::to_owned).ok_or_else(|| "截图路径无效".to_owned())
}

/// Waits for `frames` presented frames. Hiding a window is asynchronous: DWM can
/// keep painting it for a frame or two, and a desktop BitBlt taken in that window
/// captures the app itself. Flushing is cheaper and more precise than sleeping.
#[cfg(windows)]
fn flush_compositor(frames: usize) {
    use windows_sys::Win32::Graphics::Dwm::DwmFlush;
    for _ in 0..frames {
        // SAFETY: DwmFlush takes no arguments and has no preconditions.
        let _ = unsafe { DwmFlush() };
    }
}

#[cfg(not(windows))]
fn flush_compositor(_frames: usize) {}

/// Hides a window through Win32 (`ShowWindow`).
///
/// The state change is applied synchronously only when called on the thread
/// that owns the window; cross-thread calls are best effort. The capture grab
/// must therefore go through [`hide_main_confirmed`], which runs this on the
/// owning thread and verifies the window is actually gone.
#[cfg(windows)]
fn force_hide(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    if let Ok(hwnd) = window.hwnd() {
        // SAFETY: hwnd belongs to a live window; hiding an already hidden window
        // is a documented no-op.
        unsafe { ShowWindow(hwnd.0, SW_HIDE); }
    }
}

#[cfg(not(windows))]
fn force_hide(_window: &tauri::WebviewWindow) {}

/// Polls `is_hidden` every 10 ms until it succeeds or `attempts` runs out.
/// Kept free of window handles so the timeout behaviour is unit-testable.
fn wait_until<F: FnMut() -> bool>(mut is_hidden: F, attempts: usize) -> bool {
    for attempt in 0..attempts {
        if is_hidden() { return true; }
        if attempt + 1 < attempts {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    false
}

/// Reads the native window's visibility straight from Win32.
///
/// `WebviewWindow::is_visible` is a getter message that round-trips through the
/// webview event loop. On a busy main thread that call can fail, and the old
/// `unwrap_or(false)` silently interpreted the failure as "already hidden" —
/// which let a still-visible Qbird into the desktop grab, or stalled the gate
/// for the whole 500 ms polling budget before aborting the capture. The native
/// check has no IPC and tells the truth, so the hide gate is both faster and
/// safe to trust.
#[cfg(windows)]
fn native_window_hidden(window: &tauri::WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;
    match window.hwnd() {
        Ok(hwnd) => unsafe { IsWindowVisible(hwnd.0) == 0 },
        // An unknown handle must never be treated as hidden.
        Err(_) => false,
    }
}

#[cfg(not(windows))]
fn native_window_hidden(window: &tauri::WebviewWindow) -> bool {
    // Tauri is authoritative off Windows (where this app does not ship).
    !window.is_visible().unwrap_or(false)
}

/// Hides the main window and returns `true` only once it is confirmed invisible.
///
/// The hide itself is dispatched to the owning thread so Tauri's visibility
/// flag and Win32's state stay in sync. Confirmation no longer waits for an IPC
/// acknowledgement: it polls `IsWindowVisible` directly, which is both truthful
/// and bounded to a few hundred milliseconds instead of the old 1 s + 500 ms
/// chain that users felt as a pause between the click and the overlay.
fn hide_main_confirmed(app: &tauri::AppHandle, window: &tauri::WebviewWindow) -> bool {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let started = Instant::now();
    let (tx, rx) = mpsc::channel();
    let target = window.clone();
    let queued = app.run_on_main_thread(move || {
        let _ = target.hide();
        force_hide(&target);
        let _ = tx.send(());
    });
    match queued {
        Ok(_) => {
            // Only a short grace period: the native poll below is the real gate,
            // so a slow event loop can no longer add a full second of delay.
            let _ = rx.recv_timeout(Duration::from_millis(200));
        }
        Err(_) => {
            // Fallback: still try the direct path rather than grabbing a visible window.
            force_hide(window);
        }
    }
    if !wait_until(|| native_window_hidden(window), 30) {
        crate::log_error!("capture: main window still visible after {} ms", started.elapsed().as_millis());
        return false;
    }
    // `IsWindowVisible` flips as soon as ShowWindow returns, but DWM can keep
    // presenting the last composed frame for a beat longer. BitBlt reads the
    // *composed* desktop, so grabbing at that instant captures Qbird itself —
    // including the still-open screenshot menu the user just clicked. Flushing
    // more frames and giving the compositor a short, bounded window to settle
    // is what makes the grab actually show the desktop behind the app.
    flush_compositor(3);
    std::thread::sleep(std::time::Duration::from_millis(90));
    flush_compositor(2);
    crate::log_info!("capture: main window hidden in {} ms", started.elapsed().as_millis());
    true
}

/// Mirror of [`force_hide`]; Tauri's `show()` is called first so its internal
/// visibility flag stays in sync, then Win32 guarantees the window is back.
#[cfg(windows)]
fn force_show(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOW};
    if let Ok(hwnd) = window.hwnd() {
        // SAFETY: same as force_hide; showing a visible window is a no-op.
        unsafe { ShowWindow(hwnd.0, SW_SHOW); }
    }
}

#[cfg(not(windows))]
fn force_show(_window: &tauri::WebviewWindow) {}

/// Rolls a failed capture start all the way back: no overlay window, no stale
/// shot, and the main window visible again. Callers only supply the message.
fn abort_capture(
    app: &tauri::AppHandle,
    overlay: Option<&tauri::WebviewWindow>,
    message: &str,
) -> Result<(), String> {
    crate::log_error!("capture aborted: {message}");
    // Hide rather than destroy: the overlay is prewarmed once at startup, and
    // tearing it down here makes the *next* screenshot pay the WebView2 creation
    // cost again — the pause users reported after a failed capture.
    if let Some(overlay) = overlay {
        let _ = overlay.hide();
        force_hide(overlay);
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        force_show(&main);
        let _ = main.set_focus();
    }
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut slot) = state.capture.lock() { *slot = None; }
    }
    Err(message.to_owned())
}

/// Captures the virtual desktop and shows an overlay covering every monitor at
/// physical-pixel scale. The capture is stored so the overlay can fetch it and
/// load the pixels over the `qbird-shot` protocol. `hide_main` defaults to true:
/// a screenshot that contains Qbird itself is rarely wanted, but the general
/// settings tab can keep the window visible.
///
/// The overlay window is created once and reused across captures: creating a
/// WebView2 window costs hundreds of milliseconds, which used to sit on every
/// capture between the button press and the first visible pixel.
#[tauri::command]
pub async fn v1_begin_capture(app: tauri::AppHandle, hide_main: Option<bool>) -> Result<(), String> {
    let started = std::time::Instant::now();
    {
        // A capture in progress owns the overlay; a second request is a no-op.
        let state = app.state::<AppState>();
        let pending = state.capture.lock().map_err(|_| "截图状态不可用".to_owned())?;
        if pending.is_some() {
            crate::log_warn!("capture ignored: a capture is already pending");
            return Ok(());
        }
    }
    let hide_main = hide_main.unwrap_or(true);
    crate::log_info!("capture requested: hide_main={hide_main} [capture-build=2026-12-12c]");
    if hide_main {
        if let Some(window) = app.get_webview_window("main") {
            let hide_app = app.clone();
            let hidden = tauri::async_runtime::spawn_blocking(move || hide_main_confirmed(&hide_app, &window))
                .await
                .unwrap_or(false);
            if !hidden {
                // A shot that still contains Qbird leaks the whole chat; refuse
                // to capture instead of silently returning a tainted image.
                return abort_capture(&app, None, "无法隐藏 Qbird 主窗口，请稍后重试");
            }
        }
    }
    // Kick the grab off first and build the overlay while it runs. Creating the
    // webview takes a few hundred milliseconds and the overlay must stay invisible
    // until its page has painted the shot, so doing the two in sequence left the
    // desktop uncovered for the whole round trip — visible as a pause between the
    // main window vanishing and the overlay appearing.
    let job = tauri::async_runtime::spawn_blocking(move || crate::capture::capture());
    // A fullscreen window only covers the primary monitor. Place a borderless
    // window at the virtual desktop origin with its exact physical size instead,
    // so secondary monitors (including ones at negative coordinates) are selectable.
    // The window is created hidden: showing it before the shot is ready painted
    // a black frame over the whole desktop, which read as the screen flashing.
    // Reuse: the overlay window (and its page) already exists after the first
    // capture or the startup warmup; only a fresh shot is needed.
    let window = match ensure_capture_window(&app) {
        // Never leave the app invisible when the overlay cannot open.
        Err(message) => return abort_capture(&app, None, &message),
        Ok(window) => window,
    };
    let shot = match job.await {
        Ok(Ok(shot)) => shot,
        Ok(Err(message)) => return abort_capture(&app, Some(&window), &message),
        Err(_) => return abort_capture(&app, Some(&window), "截图任务异常"),
    };
    crate::log_info!("capture: desktop grab ready in {} ms", started.elapsed().as_millis());
    let (ox, oy, width, height) = (shot.origin_x, shot.origin_y, shot.width, shot.height);
    let dpi_scale = shot.dpi_scale;
    let id = {
        let state = app.state::<AppState>();
        let mut slot = match state.capture.lock() {
            Ok(slot) => slot,
            Err(_) => return abort_capture(&app, Some(&window), "截图状态不可用"),
        };
        let id = state.capture_seq.fetch_add(1, Ordering::SeqCst) + 1;
        *slot = Some(PendingCapture { id, shot });
        id
    };
    // Builder position/size take logical pixels; set physical bounds after creation
    // so the overlay matches the captured bitmap 1:1 on every monitor. If this
    // fails, fall back to the primary screen rather than leaving a misaligned overlay.
    let physical = tauri::PhysicalSize::new(width, height);
    let origin = tauri::PhysicalPosition::new(ox, oy);
    if window.set_position(origin).and_then(|_| window.set_size(physical)).is_err() {
        return abort_capture(&app, Some(&window), "无法定位截图窗口到虚拟桌面");
    }
    // Tell the overlay (already loaded when the window is reused) to fetch the
    // fresh metadata and load the pixels over the `qbird-shot` protocol.
    let _ = window.emit("qbird://capture-ready", CaptureImage {
        id, width, height, origin_x: ox, origin_y: oy, dpi_scale,
    });
    crate::log_info!("capture: overlay primed in {} ms (id={id})", started.elapsed().as_millis());
    // The overlay stays hidden until it has decoded the shot (see revealWindow
    // in capture.ts), which is what removes the black flash. If the frontend
    // never gets that far, show it anyway: an invisible always-on-top window
    // would swallow every click with nothing on screen to explain why.
    let reveal = window.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // The frontend reveals as soon as the shot is decoded, which is fast on
        // a warm webview. This fallback is for a stalled/failed show; 3 s was
        // long enough that users read it as "the click did nothing".
        std::thread::sleep(std::time::Duration::from_millis(700));
        // Only reveal while this capture is still pending: a cancelled capture
        // hides the window on purpose and must not be resurrected here.
        let still_pending = reveal.app_handle().try_state::<AppState>()
            .map(|state| state.capture.lock()
                .map(|slot| slot.as_ref().map(|pending| pending.id) == Some(id))
                .unwrap_or(false))
            .unwrap_or(false);
        if still_pending && !reveal.is_visible().unwrap_or(true) {
            crate::log_warn!("capture: overlay not visible after 700 ms, revealing from fallback");
            let _ = reveal.show();
            let _ = reveal.set_focus();
        }
    });
    Ok(())
}

/// One captured desktop waiting in the overlay window. `id` is monotonic per
/// app run: the overlay window is reused across captures, so the frontend needs
/// it to tell a fresh shot from one it has already displayed.
pub struct PendingCapture {
    pub id: u64,
    pub shot: crate::capture::ScreenCapture,
}

#[derive(serde::Serialize, Clone)]
pub struct CaptureImage {
    pub id: u64,
    pub width: u32,
    pub height: u32,
    pub origin_x: i32,
    pub origin_y: i32,
    pub dpi_scale: f64,
}

fn capture_image(pending: &PendingCapture) -> CaptureImage {
    CaptureImage {
        id: pending.id,
        width: pending.shot.width,
        height: pending.shot.height,
        origin_x: pending.shot.origin_x,
        origin_y: pending.shot.origin_y,
        dpi_scale: pending.shot.dpi_scale,
    }
}

/// Frontend timing marker for the capture overlay. The overlay and the backend
/// run in separate windows, so without these markers a pause between "primed"
/// and the overlay actually appearing could not be attributed to either side.
#[tauri::command]
pub fn v1_capture_trace(stage: String) {
    crate::log_info!("capture: overlay {stage}");
}

/// Metadata of the shot for the overlay window; only valid while a capture is
/// in progress. The pixels travel over the `qbird-shot` protocol instead of
/// crossing the IPC bridge as a base64 string.
#[tauri::command]
pub fn v1_capture_current(state: tauri::State<'_, AppState>) -> Result<CaptureImage, String> {
    let slot = state.capture.lock().map_err(|_| "截图状态不可用".to_owned())?;
    let pending = slot.as_ref().ok_or_else(|| "没有待处理的截图".to_owned())?;
    Ok(capture_image(pending))
}

/// Picks the bytes to serve for `id`. The request must match the pending capture
/// exactly, so a stale request can never read a newer shot. Pure so the id
/// matching is unit-testable without standing up an `AppState`.
fn served_bytes(pending: Option<&PendingCapture>, id: u64) -> Option<(&'static str, Vec<u8>)> {
    let pending = pending?;
    if pending.id != id { return None; }
    Some((pending.shot.mime, pending.shot.encoded.clone()))
}

impl AppState {
    /// Encoded bytes of the pending shot for the `qbird-shot` protocol handler.
    pub fn served_capture(&self, id: u64) -> Option<(&'static str, Vec<u8>)> {
        let slot = self.capture.lock().ok()?;
        served_bytes(slot.as_ref(), id)
    }
}

/// Visible top-level windows for the overlay's window-picking mode, ordered
/// front-to-back in virtual-desktop physical pixels. Qbird's own windows are
/// excluded so the overlay never highlights itself.
#[tauri::command]
pub fn v1_capture_windows() -> Vec<crate::window_pick::WindowRect> {
    crate::window_pick::windows()
}

/// Hides the overlay, restores the main window and hands the cropped temp file
/// (if any) back to the chat window. `None` means the user cancelled. The
/// window is hidden rather than closed so the next capture reuses its webview.
#[tauri::command]
pub fn v1_end_capture(app: tauri::AppHandle, path: Option<String>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("capture") {
        let queued = app.run_on_main_thread({
            let window = window.clone();
            move || {
                let _ = window.hide();
                force_hide(&window);
            }
        });
        if queued.is_err() {
            let _ = window.hide();
            force_hide(&window);
        }
    }
    {
        let state = app.state::<AppState>();
        if let Ok(mut slot) = state.capture.lock() { *slot = None; };
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        force_show(&main);
        let _ = main.set_focus();
    }
    if let Some(path) = path { let _ = app.emit("qbird://capture-done", path); }
    Ok(())
}

/// Experimental switches; each defaults to off and is stored as "0"/"1".
#[derive(serde::Serialize)]
pub struct ExperimentSettings {
    pub group_file_quote: bool,
    pub notes: bool,
    pub tasks: bool,
    pub moments: bool,
    pub qroost: bool,
}

fn read_experiments(store: &crate::storage::Store) -> Result<ExperimentSettings, String> {
    let flag = |key: &str, default: bool| -> Result<bool, String> {
        Ok(store.get_setting(key).map_err(|_| "无法读取实验设置".to_owned())?
            .map(|value| value == "1").unwrap_or(default))
    };
    Ok(ExperimentSettings {
        group_file_quote: flag("experiment_group_file_quote", false)?,
        // Notes ship enabled in the RC; the setting stays in the DB for a
        // future opt-out without cluttering the settings page.
        notes: flag("experiment_notes", true)?,
        // Tasks are opt-in: hidden from the rail until enabled in experiments.
        tasks: flag("experiment_tasks", false)?,
        // Friend circle is opt-in: hidden from the rail until enabled.
        moments: flag("experiment_moments", false)?,
        // QRoost shared directories are opt-in and local-only so far.
        qroost: flag("experiment_qroost", false)?,
    })
}

#[tauri::command]
pub fn v1_experiment_settings(state: tauri::State<'_, AppState>) -> Result<ExperimentSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    read_experiments(&store)
}

#[tauri::command]
pub fn v1_set_experiment_settings(state: tauri::State<'_, AppState>, group_file_quote: bool, notes: Option<bool>, tasks: Option<bool>, moments: Option<bool>, qroost: Option<bool>)
    -> Result<ExperimentSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("experiment_group_file_quote", Some(if group_file_quote { "1" } else { "0" }))
        .map_err(|_| "无法保存实验设置".to_owned())?;
    // `None` keeps the previous value so an older frontend cannot silently
    // switch experiments off.
    if let Some(notes) = notes {
        store.set_setting("experiment_notes", Some(if notes { "1" } else { "0" }))
            .map_err(|_| "无法保存实验设置".to_owned())?;
    }
    if let Some(tasks) = tasks {
        store.set_setting("experiment_tasks", Some(if tasks { "1" } else { "0" }))
            .map_err(|_| "无法保存实验设置".to_owned())?;
    }
    if let Some(moments) = moments {
        store.set_setting("experiment_moments", Some(if moments { "1" } else { "0" }))
            .map_err(|_| "无法保存实验设置".to_owned())?;
    }
    if let Some(qroost) = qroost {
        store.set_setting("experiment_qroost", Some(if qroost { "1" } else { "0" }))
            .map_err(|_| "无法保存实验设置".to_owned())?;
    }
    read_experiments(&store)
}

fn read_scan_blacklist(store: &crate::storage::Store) -> Result<Vec<String>, String> {
    let raw = store.get_setting("scan_blacklist").map_err(|_| "无法读取扫描黑名单".to_owned())?.unwrap_or_default();
    let entries: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(entries)
}

#[tauri::command]
pub fn v1_scan_blacklist(state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    read_scan_blacklist(&store)
}

#[tauri::command]
pub fn v1_set_scan_blacklist(state: tauri::State<'_, AppState>, entries: Vec<String>) -> Result<Vec<String>, String> {
    let entries: Vec<String> = entries.into_iter().map(|entry| entry.trim().to_owned()).filter(|entry| !entry.is_empty()).collect();
    crate::scan::validate_blacklist(&entries)?;
    let encoded = serde_json::to_string(&entries).map_err(|_| "无法保存扫描黑名单".to_owned())?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("scan_blacklist", Some(&encoded)).map_err(|_| "无法保存扫描黑名单".to_owned())?;
    Ok(entries)
}

/// Scans at most a /24 with a bounded worker pool; results never grant trust.
#[tauri::command]
pub async fn v1_scan_range(state: tauri::State<'_, AppState>, cidr: String, port: u16)
    -> Result<Vec<crate::scan::ScanHit>, String> {
    let identity = Arc::clone(&state.identity);
    let store = Arc::clone(&state.store);
    tauri::async_runtime::spawn_blocking(move || {
        let blacklist = {
            let store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
            read_scan_blacklist(&store)?
        };
        crate::scan::scan(&identity, &cidr, port, &blacklist)
    }).await.map_err(|_| "扫描任务异常".to_owned())?
}

/// Default TCP port for the shared probe/chat listener.
#[derive(serde::Serialize)]
pub struct NetworkSettings {
    pub default_port: u16,
}

pub const DEFAULT_LISTEN_PORT: u16 = 42853;
pub const MIN_LISTEN_PORT: u16 = 1024;

fn read_network(store: &crate::storage::Store) -> Result<NetworkSettings, String> {
    let port = store.get_setting("listen_port").map_err(|_| "无法读取网络设置".to_owned())?
        .and_then(|text| text.parse::<u16>().ok())
        .filter(|port| *port >= MIN_LISTEN_PORT)
        .unwrap_or(DEFAULT_LISTEN_PORT);
    Ok(NetworkSettings { default_port: port })
}

#[tauri::command]
pub fn v1_network_settings(state: tauri::State<'_, AppState>) -> Result<NetworkSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    read_network(&store)
}

/// Saves the default port used the next time a listener starts; a running
/// listener keeps its port.
#[tauri::command]
pub fn v1_set_network_settings(state: tauri::State<'_, AppState>, port: u16) -> Result<NetworkSettings, String> {
    if port < MIN_LISTEN_PORT {
        return Err(format!("监听端口需为 {MIN_LISTEN_PORT}–65535"));
    }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("listen_port", Some(&port.to_string())).map_err(|_| "无法保存网络设置".to_owned())?;
    read_network(&store)
}

#[tauri::command]
pub fn v1_list_stickers(state: tauri::State<'_, AppState>) -> Result<Vec<String>, String> {
    crate::stickers::list(&state.data_dir)
}

/// Copies a user-picked image into the sticker collection.
#[tauri::command]
pub fn v1_add_sticker(state: tauri::State<'_, AppState>, path: String) -> Result<String, String> {
    crate::stickers::add(&state.data_dir, Path::new(&path))
}

/// Adds a completed direct-chat image to stickers. The path is resolved again
/// on the backend from the message id, never taken from the renderer.
#[tauri::command]
pub fn v1_add_sticker_from_message(state: tauri::State<'_, AppState>, message_id: String) -> Result<String, String> {
    let path = {
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        let Some((_, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else {
            return Err("图片尚未接收完成或已被移动".into());
        };
        path
    };
    crate::stickers::add(&state.data_dir, &path)
}

/// Group variant: the member check stays on the backend, same as other group
/// attachment commands.
#[tauri::command]
pub fn v1_add_group_sticker_from_message(
    state: tauri::State<'_, AppState>,
    group_id: String,
    message_id: String,
) -> Result<String, String> {
    let path = {
        let self_id = state.identity.fingerprint();
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        let Some((_, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
            .map_err(|_| "无法读取群文件".to_owned())? else {
            return Err("图片尚未接收完成或已被移动".into());
        };
        path
    };
    crate::stickers::add(&state.data_dir, &path)
}

#[tauri::command]
pub fn v1_sticker_bytes(state: tauri::State<'_, AppState>, name: String) -> Result<Vec<u8>, String> {
    crate::stickers::read(&state.data_dir, &name)
}

/// Returns the absolute path so the sticker can be sent as a normal image file.
#[tauri::command]
pub fn v1_sticker_path(state: tauri::State<'_, AppState>, name: String) -> Result<String, String> {
    let path = crate::stickers::path(&state.data_dir, &name)?;
    path.to_str().map(str::to_owned).ok_or_else(|| "表情路径无效".to_owned())
}

#[tauri::command]
pub fn v1_remove_sticker(state: tauri::State<'_, AppState>, name: String) -> Result<(), String> {
    crate::stickers::remove(&state.data_dir, &name)
}

/// Opens the sticker folder in the system file manager for manual management.
#[tauri::command]
pub fn v1_reveal_stickers_dir(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let dir = crate::stickers::stickers_dir(&state.data_dir);
    fs::create_dir_all(&dir).map_err(|_| "无法打开表情目录".to_owned())?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|_| "无法打开表情目录".to_owned())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|_| "无法打开表情目录".to_owned())?;
    }
    Ok(())
}

#[tauri::command]
pub fn v1_sticker_groups(state: tauri::State<'_, AppState>) -> Result<Vec<crate::stickers::StickerGroup>, String> {
    crate::stickers::groups(&state.data_dir)
}

#[tauri::command]
pub fn v1_create_sticker_group(state: tauri::State<'_, AppState>, name: String) -> Result<crate::stickers::StickerGroup, String> {
    crate::stickers::create_group(&state.data_dir, &name)
}

#[tauri::command]
pub fn v1_remove_sticker_group(state: tauri::State<'_, AppState>, group_id: String) -> Result<(), String> {
    crate::stickers::remove_group(&state.data_dir, &group_id)
}

#[tauri::command]
pub fn v1_set_sticker_group(
    state: tauri::State<'_, AppState>,
    name: String,
    group_id: String,
) -> Result<(), String> {
    crate::stickers::set_group(&state.data_dir, &name, &group_id)
}

#[tauri::command]
pub fn v1_sticker_assignments(
    state: tauri::State<'_, AppState>,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    crate::stickers::assignments(&state.data_dir)
}

#[tauri::command]
pub fn v1_export_stickers(state: tauri::State<'_, AppState>, path: String) -> Result<usize, String> {
    let bytes = crate::stickers::export_bytes(&state.data_dir)?;
    fs::write(&path, &bytes).map_err(|_| "无法写入表情包文件".to_owned())?;
    Ok(bytes.len())
}

#[tauri::command]
pub fn v1_import_stickers(state: tauri::State<'_, AppState>, path: String) -> Result<(usize, usize), String> {
    let bytes = fs::read(&path).map_err(|_| "无法读取表情包文件".to_owned())?;
    crate::stickers::import_bytes(&state.data_dir, &bytes)
}

/// Composer preferences shared by direct, group and self chats.
#[derive(serde::Serialize)]
pub struct ComposerSettings {
    /// `enter` or `ctrl+enter`.
    pub send_shortcut: String,
    /// Textarea height in rows.
    pub rows: u32,
}

pub const MIN_COMPOSER_ROWS: u32 = 2;
pub const MAX_COMPOSER_ROWS: u32 = 12;

fn read_composer(store: &crate::storage::Store) -> Result<ComposerSettings, String> {
    let shortcut = store.get_setting("send_shortcut").map_err(|_| "无法读取输入设置".to_owned())?
        .filter(|value| value == "ctrl+enter").unwrap_or_else(|| "enter".to_owned());
    let rows = store.get_setting("composer_rows").map_err(|_| "无法读取输入设置".to_owned())?
        .and_then(|text| text.parse::<u32>().ok())
        .unwrap_or(3)
        .clamp(MIN_COMPOSER_ROWS, MAX_COMPOSER_ROWS);
    Ok(ComposerSettings { send_shortcut: shortcut, rows })
}

#[tauri::command]
pub fn v1_composer_settings(state: tauri::State<'_, AppState>) -> Result<ComposerSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    read_composer(&store)
}

/// Validates before writing so a bad request never leaves half-applied settings.
#[tauri::command]
pub fn v1_set_composer_settings(state: tauri::State<'_, AppState>, send_shortcut: String, rows: u32)
    -> Result<ComposerSettings, String> {
    if send_shortcut != "enter" && send_shortcut != "ctrl+enter" {
        return Err("发送快捷键无效".into());
    }
    if !(MIN_COMPOSER_ROWS..=MAX_COMPOSER_ROWS).contains(&rows) {
        return Err(format!("输入区高度需为 {MIN_COMPOSER_ROWS}–{MAX_COMPOSER_ROWS} 行"));
    }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("send_shortcut", Some(&send_shortcut)).map_err(|_| "无法保存输入设置".to_owned())?;
    store.set_setting("composer_rows", Some(&rows.to_string())).map_err(|_| "无法保存输入设置".to_owned())?;
    read_composer(&store)
}

/// Installed preview plugins; entries are re-validated from disk on every listing.
#[tauri::command]
pub fn v1_list_plugins(state: tauri::State<'_, AppState>) -> Result<Vec<crate::plugins::PluginView>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let rows = store.list_plugins().map_err(|_| "无法读取插件列表".to_owned())?;
    let root = crate::plugins::plugins_dir(&state.data_dir);
    Ok(rows.into_iter().filter_map(|row| {
        // A read failure on the override table must not hide the plugin itself.
        let disabled = store.disabled_plugin_extensions(&row.id).unwrap_or_default();
        crate::plugins::load_view(&root.join(&row.id), row.enabled, &disabled)
    }).collect())
}

/// Master switch state; the settings page shows it and dispatch checks it.
#[tauri::command]
pub fn v1_plugins_master(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    Ok(state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.plugins_master_enabled())
}

#[tauri::command]
pub fn v1_set_plugins_master(state: tauri::State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_plugins_master(enabled).map_err(|_| "无法保存插件总开关".to_owned())
}

#[tauri::command]
pub async fn v1_install_plugin(state: tauri::State<'_, AppState>, path: String)
    -> Result<crate::plugins::PluginView, String> {
    let store = Arc::clone(&state.store);
    let data_dir = Arc::clone(&state.data_dir);
    tauri::async_runtime::spawn_blocking(move || {
        if path.len() > 4096 { return Err("插件路径无效".to_owned()); }
        let now = unix_now()?;
        let (view, _) = crate::plugins::install(&data_dir, std::path::Path::new(&path))?;
        store.lock().map_err(|_| "本地存储不可用".to_owned())?
            .register_plugin(&view.id, &view.name, &view.version, now, &view.extensions)
            .map_err(|_| "无法登记插件".to_owned())?;
        Ok(view)
    }).await.map_err(|_| "插件安装任务异常".to_owned())?
}

#[tauri::command]
pub fn v1_set_plugin_enabled(state: tauri::State<'_, AppState>, id: String, enabled: bool) -> Result<(), String> {
    let changed = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_plugin_enabled(&id, enabled).map_err(|_| "无法更新插件状态".to_owned())?;
    if changed { Ok(()) } else { Err("插件不存在".into()) }
}

/// Per-format switch. The extension must be one the manifest actually declares, so
/// a caller cannot seed arbitrary rows for extensions the plugin never claimed.
#[tauri::command]
pub fn v1_set_plugin_extension_enabled(state: tauri::State<'_, AppState>, id: String, extension: String, enabled: bool)
    -> Result<(), String> {
    let extension = extension.trim().to_ascii_lowercase();
    if extension.is_empty() || extension.len() > 16 || !extension.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return Err("扩展名无效".into());
    }
    let root = crate::plugins::plugins_dir(&state.data_dir);
    let view = crate::plugins::load_view(&root.join(&id), true, &[]).ok_or("插件不存在")?;
    if !view.extensions.iter().any(|item| item == &extension) { return Err("插件未声明该扩展名".into()); }
    let changed = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_plugin_extension_enabled(&id, &extension, enabled).map_err(|_| "无法更新格式开关".to_owned())?;
    if changed { Ok(()) } else { Err("插件不存在".into()) }
}

/// User-initiated removal: drops the database row and the copied plugin folder only.
#[tauri::command]
pub fn v1_remove_plugin(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    crate::plugins::remove(&state.data_dir, &id)?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .remove_plugin_row(&id).map_err(|_| "无法移除插件记录".to_owned())?;
    Ok(())
}

#[derive(serde::Serialize)]
pub struct PluginPreview {
    pub plugin_id: String,
    /// Entry file inside the plugin folder; the frontend turns it into a
    /// `qbird-plugin://` URL so the frame gets its own policy container.
    pub entry: String,
    /// Byte budget the matched rule allows; the workspace checks it before sending.
    pub max_bytes: u64,
    /// How long the workspace waits for the plugin's `qbird:ready` before it
    /// shows the "no response" panel instead of an empty frame.
    pub timeout_ms: u64,
}

/// The entry route for one file name, if the master switch, the plugin switch and
/// the per-extension switch all allow it.
#[tauri::command]
pub fn v1_plugin_preview(state: tauri::State<'_, AppState>, file_name: String) -> Result<Option<PluginPreview>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if !store.plugins_master_enabled() { return Ok(None); }
    let Some(route) = crate::plugins::entry_route(&state.data_dir, &file_name, |id, extension| {
        store.is_plugin_enabled(id).unwrap_or(false) && store.is_plugin_extension_enabled(id, extension).unwrap_or(false)
    }) else { return Ok(None); };
    Ok(Some(PluginPreview {
        plugin_id: route.plugin_id,
        entry: route.entry,
        max_bytes: route.max_bytes,
        timeout_ms: route.timeout_ms,
    }))
}

/// Base64 bytes for a completed attachment, bounded so the IPC payload stays sane.
/// Bounded data URL for a local image the user just picked, so the composer can show
/// a thumbnail before anything is queued. Read-only and extension-whitelisted.
#[tauri::command]
pub fn v1_local_preview(path: String) -> Result<String, String> {
    let source = std::path::PathBuf::from(&path);
    let extension = source.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "jpg" | "jpeg" => "image/jpeg",
        _ => return Err("仅支持图片预览".into()),
    };
    let size = crate::files::file_size(&source).map_err(|_| "无法读取图片".to_owned())?;
    if size == 0 { return Err("暂不支持空文件".into()); }
    if size > 8 * 1024 * 1024 { return Err("图片超过 8 MiB，暂不能预览".into()); }
    let data = std::fs::read(&source).map_err(|_| "无法读取图片".to_owned())?;
    Ok(format!("data:{mime};base64,{}", crate::files::base64_encode(&data)))
}

#[tauri::command]
pub fn v1_attachment_base64(state: tauri::State<'_, AppState>, message_id: String) -> Result<String, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((_, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else {
        return Err("文件尚未接收完成或已被移动".into());
    };
    let size = crate::files::file_size(&path).map_err(|_| "无法读取附件".to_owned())?;
    if size == 0 || size > crate::plugins::MAX_PREVIEW_BYTES { return Err("文件过大，暂不能交给插件预览".into()); }
    let data = std::fs::read(&path).map_err(|_| "无法读取附件".to_owned())?;
    Ok(crate::files::base64_encode(&data))
}

#[tauri::command]
pub fn v1_group_attachment_base64(state: tauri::State<'_, AppState>, group_id: String, message_id: String) -> Result<String, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((_, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else {
        return Err("文件尚未接收完成或已被移动".into());
    };
    let size = crate::files::file_size(&path).map_err(|_| "无法读取群文件".to_owned())?;
    if size == 0 || size > crate::plugins::MAX_PREVIEW_BYTES { return Err("文件过大，暂不能交给插件预览".into()); }
    let data = std::fs::read(&path).map_err(|_| "无法读取群文件".to_owned())?;
    Ok(crate::files::base64_encode(&data))
}

/// Raw bytes for the workspace PDF viewer. The path is resolved from the local
/// message id, the file must be a completed attachment and must actually start with
/// `%PDF-`; oversized or renamed files are refused instead of guessed at.
#[tauri::command]
pub fn v1_attachment_bytes(state: tauri::State<'_, AppState>, message_id: String)
    -> Result<tauri::ipc::Response, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())? else {
        return Err("文件尚未接收完成或已被移动".into());
    };
    if !crate::files::is_pdf(&name) { return Err("该类型暂不支持字节预览".into()); }
    let size = crate::files::file_size(&path).map_err(|_| "无法读取附件".to_owned())?;
    if size > crate::files::MAX_WORKSPACE_BYTES {
        return Err(format!("文件超过 {} MiB，暂不能预览", crate::files::MAX_WORKSPACE_BYTES / (1024 * 1024)));
    }
    let data = crate::files::read_pdf_preview(&path).map_err(|_| "无法读取附件".to_owned())?;
    let Some(bytes) = data else { return Err("文件为空、不是有效的 PDF 或已被移动".into()); };
    Ok(tauri::ipc::Response::new(bytes))
}

/// Same as `v1_attachment_bytes` for group files; membership and message ownership
/// are still checked by the storage layer.
#[tauri::command]
pub fn v1_group_attachment_bytes(state: tauri::State<'_, AppState>, group_id: String, message_id: String)
    -> Result<tauri::ipc::Response, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((name, path)) = store.group_attachment_path(&group_id, &self_id, &message_id)
        .map_err(|_| "无法读取群文件".to_owned())? else {
        return Err("文件尚未接收完成或已被移动".into());
    };
    if !crate::files::is_pdf(&name) { return Err("该类型暂不支持字节预览".into()); }
    let size = crate::files::file_size(&path).map_err(|_| "无法读取群文件".to_owned())?;
    if size > crate::files::MAX_WORKSPACE_BYTES {
        return Err(format!("文件超过 {} MiB，暂不能预览", crate::files::MAX_WORKSPACE_BYTES / (1024 * 1024)));
    }
    let data = crate::files::read_pdf_preview(&path).map_err(|_| "无法读取群文件".to_owned())?;
    let Some(bytes) = data else { return Err("文件为空、不是有效的 PDF 或已被移动".into()); };
    Ok(tauri::ipc::Response::new(bytes))
}

/// Opens an http(s) URL in the system browser. Only web schemes are accepted so the
/// workspace cannot be used to launch local executables or file:// paths.
#[tauri::command]
pub fn v1_open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 { return Err("链接无效".into()); }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) { return Err("链接无效".into()); }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("只允许打开 http 或 https 链接".into());
    }
    open_url(trimmed)
}

fn open_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let verb: Vec<u16> = "open\0".encode_utf16().collect();
        let target: Vec<u16> = std::ffi::OsStr::new(url).encode_wide().chain(std::iter::once(0)).collect();
        let result = unsafe {
            ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL)
        };
        if (result as isize) <= 32 { return Err("无法用系统浏览器打开链接".to_owned()); }
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(url).spawn().map_err(|_| "无法用系统浏览器打开链接".to_owned())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(url).spawn().map_err(|_| "无法用系统浏览器打开链接".to_owned())?;
    }
    Ok(())
}

#[derive(serde::Serialize)]
pub struct HoverSettings {
    pub show_ip: bool,
    pub show_mac: bool,
}

fn read_hover(store: &crate::storage::Store) -> Result<HoverSettings, String> {
    let flag = |key: &str, default: bool| -> Result<bool, String> {
        Ok(store.get_setting(key).map_err(|_| "无法读取悬浮信息设置".to_owned())?
            .map(|value| value == "1").unwrap_or(default))
    };
    Ok(HoverSettings { show_ip: flag("hover_show_ip", true)?, show_mac: flag("hover_show_mac", false)? })
}

/// Contact hover card fields; MAC is opt-in and never fabricated when unavailable.
#[tauri::command]
pub fn v1_hover_settings(state: tauri::State<'_, AppState>) -> Result<HoverSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    read_hover(&store)
}

#[tauri::command]
pub fn v1_set_hover_settings(state: tauri::State<'_, AppState>, show_ip: bool, show_mac: bool) -> Result<HoverSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("hover_show_ip", Some(if show_ip { "1" } else { "0" })).map_err(|_| "无法保存悬浮信息设置".to_owned())?;
    store.set_setting("hover_show_mac", Some(if show_mac { "1" } else { "0" })).map_err(|_| "无法保存悬浮信息设置".to_owned())?;
    read_hover(&store)
}

#[derive(serde::Serialize)]
pub struct ContactNetwork {
    pub address: Option<String>,
    pub ip: Option<String>,
    pub mac: Option<String>,
}

/// Address comes from the local database; the MAC is a best-effort ARP lookup.
#[tauri::command]
pub fn v1_contact_network(state: tauri::State<'_, AppState>, peer: String) -> Result<ContactNetwork, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let address = store.contact_address(&peer).map_err(|_| "无法读取联系人地址".to_owned())?;
    drop(store);
    let ip = address.as_deref().and_then(crate::network_info::ip_of);
    let mac = ip.as_deref().and_then(crate::network_info::mac_for);
    Ok(ContactNetwork { address, ip, mac })
}

/// Where clicking a chat image leads: the in-app lightbox or the right workspace panel.
#[tauri::command]
pub fn v1_image_open_mode(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(store.get_setting("image_open_mode").map_err(|_| "无法读取工作区设置".to_owned())?
        .filter(|value| value == "workspace").unwrap_or_else(|| "lightbox".to_owned()))
}

#[tauri::command]
pub fn v1_set_image_open_mode(state: tauri::State<'_, AppState>, mode: String) -> Result<String, String> {
    if mode != "lightbox" && mode != "workspace" { return Err("图片打开方式无效".into()); }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("image_open_mode", Some(&mode)).map_err(|_| "无法保存工作区设置".to_owned())?;
    Ok(mode)
}

/// What clicking a chat file bubble does: preview inside the workspace or hand the
/// file to the system default program. Images keep using `image_open_mode`.
#[tauri::command]
pub fn v1_file_open_mode(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(store.get_setting("file_open_mode").map_err(|_| "无法读取工作区设置".to_owned())?
        .filter(|value| value == "system")
        .unwrap_or_else(|| "workspace".to_owned()))
}

#[tauri::command]
pub fn v1_set_file_open_mode(state: tauri::State<'_, AppState>, mode: String) -> Result<String, String> {
    if mode != "workspace" && mode != "system" { return Err("文件打开方式无效".into()); }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("file_open_mode", Some(&mode)).map_err(|_| "无法保存工作区设置".to_owned())?;
    Ok(mode)
}

/// Settings key for what the window close button does. Values: `ask`, `tray`, `quit`.
pub const CLOSE_ACTION_KEY: &str = "window_close_action";
/// Emitted when the close prompt has to be shown by the frontend.
pub const CLOSE_REQUESTED_EVENT: &str = "qbird://close-requested";

#[derive(serde::Serialize)]
pub struct WindowSettings {
    pub close_action: String,
}

fn read_window_settings(store: &crate::storage::Store) -> WindowSettings {
    let close_action = store.get_setting(CLOSE_ACTION_KEY).ok().flatten()
        .filter(|value| value == "tray" || value == "quit")
        .unwrap_or_else(|| "ask".to_owned());
    WindowSettings { close_action }
}

/// Current close behavior; `ask` means the in-app prompt is shown every time.
#[tauri::command]
pub fn v1_window_settings(state: tauri::State<'_, AppState>) -> Result<WindowSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(read_window_settings(&store))
}

#[tauri::command]
pub fn v1_set_window_settings(state: tauri::State<'_, AppState>, close_action: String)
    -> Result<WindowSettings, String> {
    if !matches!(close_action.as_str(), "ask" | "tray" | "quit") { return Err("关闭行为无效".into()); }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting(CLOSE_ACTION_KEY, Some(&close_action)).map_err(|_| "无法保存关闭行为".to_owned())?;
    Ok(read_window_settings(&store))
}

/// Applies the choice made in the close prompt. The window stays open until the
/// user decides, so hiding and quitting happen here and only here.
#[tauri::command]
pub fn v1_resolve_window_close(app: tauri::AppHandle, state: tauri::State<'_, AppState>,
    action: String, remember: bool) -> Result<(), String> {
    match action.as_str() {
        "cancel" => Ok(()),
        "tray" | "quit" => {
            if remember {
                let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
                store.set_setting(CLOSE_ACTION_KEY, Some(&action)).map_err(|_| "无法保存关闭行为".to_owned())?;
            }
            if action == "quit" {
                app.exit(0);
                return Ok(());
            }
            let window = app.get_webview_window("main").ok_or_else(|| "主窗口不可用".to_owned())?;
            window.hide().map_err(|_| "无法隐藏主窗口".to_owned())
        }
        _ => Err("关闭行为无效".into()),
    }
}

/// Returns the local avatar as raw PNG bytes, or `null` when none is saved.
#[tauri::command]
pub fn v1_avatar(state: tauri::State<'_, AppState>) -> Result<Option<Vec<u8>>, String> {
    crate::avatar::load(&state.data_dir)
}

#[tauri::command]
pub fn v1_peer_avatar(state: tauri::State<'_, AppState>, peer: String) -> Result<Option<Vec<u8>>, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .peer_avatar(&self_id, &peer).map_err(|_| "无法读取联系人头像".to_owned())
}

#[tauri::command]
pub async fn v1_fetch_peer_avatar(state: tauri::State<'_, AppState>, peer: String) -> Result<bool, String> {
    let self_id = state.identity.fingerprint();
    let address = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .avatar_address(&self_id, &peer).map_err(|_| "无法读取头像地址".to_owned())?;
    let Some(address) = address.and_then(|value| crate::address::parse_manual_address(&value).ok()) else { return Ok(false); };
    let identity = Arc::clone(&state.identity);
    let store = Arc::clone(&state.store);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::chat_transport::fetch_profile_avatar(&identity, &store, &peer, address).is_ok())
    }).await.map_err(|_| "头像同步任务异常".to_owned())?
}

/// Replaces the avatar with a cropped square PNG produced by the front end.
/// Encrypted per-conversation archive; attachments are not included.
#[tauri::command]
pub async fn v1_export_chat_archive(state: tauri::State<'_, AppState>, kind: String, target: String, password: String, path: String,
    since: Option<i64>, until: Option<i64>, message_ids: Option<Vec<String>>, include_text: Option<bool>,
    include_images: Option<bool>, include_files: Option<bool>)
    -> Result<crate::chatfile::ChatArchiveInfo, String> {
    let store = Arc::clone(&state.store);
    let self_id = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        if path.len() > 4096 { return Err("导出路径无效".to_owned()); }
        let include_text = include_text.unwrap_or(true);
        let include_images = include_images.unwrap_or(true);
        let include_files = include_files.unwrap_or(true);
        if !include_text && !include_images && !include_files { return Err("至少选择一种导出内容".to_owned()); }
        let guard = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        crate::chatfile::export_with_options(&kind, &target, &password, &guard, &self_id, std::path::Path::new(&path),
            since.unwrap_or(0), until.unwrap_or(0), message_ids.as_deref(), include_text, include_images, include_files)
    }).await.map_err(|_| "聊天记录导出任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_import_chat_archive(state: tauri::State<'_, AppState>, password: String, path: String)
    -> Result<crate::storage::ArchiveImportReport, String> {
    let store = Arc::clone(&state.store);
    let self_id = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        if path.len() > 4096 { return Err("聊天记录路径无效".to_owned()); }
        let guard = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        crate::chatfile::import(&password, std::path::Path::new(&path), &guard, &self_id)
    }).await.map_err(|_| "聊天记录导入任务异常".to_owned())?
}

const TEAM_NAME_KEY: &str = "team_name";
pub(crate) const TEAM_LOGO_FILE: &str = "team-logo.png";

#[derive(serde::Serialize)]
pub struct TeamProfile {
    pub name: String,
    pub has_logo: bool,
}

/// Local branding only: the team name and logo never leave this device.
#[tauri::command]
pub fn v1_team_profile(state: tauri::State<'_, AppState>) -> Result<TeamProfile, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let name = store.get_setting(TEAM_NAME_KEY).map_err(|_| "无法读取团队名称".to_owned())?.unwrap_or_default();
    drop(store);
    Ok(TeamProfile { name, has_logo: crate::avatar::load_named(&state.data_dir, TEAM_LOGO_FILE)
        .map_err(|_| "无法读取团队 Logo".to_owned())?.is_some() })
}

/// Empty input clears the name and restores the product name.
#[tauri::command]
pub fn v1_set_team_name(state: tauri::State<'_, AppState>, name: String) -> Result<TeamProfile, String> {
    let trimmed = name.trim();
    if trimmed.chars().count() > 64 || trimmed.chars().any(char::is_control) {
        return Err("团队名称需为 1–64 个字符".into());
    }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting(TEAM_NAME_KEY, if trimmed.is_empty() { None } else { Some(trimmed) })
        .map_err(|_| "无法保存团队名称".to_owned())?;
    let saved = store.get_setting(TEAM_NAME_KEY).map_err(|_| "无法读取团队名称".to_owned())?.unwrap_or_default();
    drop(store);
    Ok(TeamProfile { name: saved, has_logo: crate::avatar::load_named(&state.data_dir, TEAM_LOGO_FILE)
        .map_err(|_| "无法读取团队 Logo".to_owned())?.is_some() })
}

#[tauri::command]
pub fn v1_team_logo(state: tauri::State<'_, AppState>) -> Result<Option<Vec<u8>>, String> {
    crate::avatar::load_named(&state.data_dir, TEAM_LOGO_FILE)
}

#[tauri::command]
pub fn v1_set_team_logo(state: tauri::State<'_, AppState>, bytes: Vec<u8>) -> Result<(), String> {
    crate::avatar::save_named(&state.data_dir, TEAM_LOGO_FILE, &bytes)
}

#[tauri::command]
pub fn v1_clear_team_logo(state: tauri::State<'_, AppState>) -> Result<(), String> {
    crate::avatar::remove_named(&state.data_dir, TEAM_LOGO_FILE)
}

#[tauri::command]
pub fn v1_set_avatar(state: tauri::State<'_, AppState>, bytes: Vec<u8>) -> Result<(), String> {
    crate::avatar::save(&state.data_dir, &bytes)
}

#[tauri::command]
pub fn v1_clear_avatar(state: tauri::State<'_, AppState>) -> Result<(), String> {
    crate::avatar::remove(&state.data_dir)
}

/// Reads a user-picked image for cropping; only PNG/JPEG and at most 8 MiB.
/// The path comes from the system file picker, so no extra permission is granted.
#[tauri::command]
pub fn v1_read_image_file(path: String) -> Result<Vec<u8>, String> {
    crate::avatar::read_source(Path::new(&path))
}

#[tauri::command]
pub fn v1_set_contact_profile(state: tauri::State<'_, AppState>, peer: String, remark: Option<String>, category: Option<String>)
    -> Result<(), String> {
    let saved = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_contact_profile(&peer, remark.as_deref(), category.as_deref())
        .map_err(|_| "备注或分组过长".to_owned())?;
    if saved { Ok(()) } else { Err("联系人或分组不存在".into()) }
}

#[tauri::command]
pub fn v1_search_contacts(state: tauri::State<'_, AppState>, query: String, limit: u32) -> Result<Vec<crate::storage::Contact>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .search_contacts(&query, limit).map_err(|_| "搜索条件无效".to_owned())
}

#[tauri::command]
pub fn v1_accept_contact(state: tauri::State<'_, AppState>, fingerprint: String) -> Result<(), String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if store.confirm_candidate(&fingerprint).map_err(|_| "无法确认联系人".to_owned())? { Ok(()) }
    else { Err("该联系人已确认或不存在".into()) }
}

#[tauri::command]
pub fn v1_decline_contact(state: tauri::State<'_, AppState>, fingerprint: String) -> Result<(), String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if store.decline_candidate(&fingerprint).map_err(|_| "无法移除联系人".to_owned())? { Ok(()) }
    else { Err("只能移除待确认的联系人".into()) }
}

#[derive(serde::Serialize)]
pub struct ContactPresence {
    pub fingerprint: String,
    pub online: bool,
}

fn address_is_reachable(address: &str) -> bool {
    let Ok(target) = address.parse::<std::net::SocketAddr>() else { return false };
    std::net::TcpStream::connect_timeout(&target, std::time::Duration::from_millis(350)).is_ok()
}

/// Best-effort presence: either the peer is visible over mDNS on this LAN, or its saved
/// address accepts a TCP connection. Reachability is not proof of identity, and an online
/// peer may still be idle; the UI must not claim more than that.
#[tauri::command]
pub async fn v1_contact_presence(state: tauri::State<'_, AppState>) -> Result<Vec<ContactPresence>, String> {
    let mut targets: Vec<(String, Option<String>)> = Vec::new();
    {
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        for contact in store.list_contacts().map_err(|_| "无法读取联系人".to_owned())? {
            if contact.trust_state != "verified" { continue; }
            let address = store.contact_address(&contact.fingerprint).ok().flatten();
            targets.push((contact.fingerprint, address));
        }
    }
    let lan_addresses: Vec<String> = {
        let discovery = state.discovery.lock().map_err(|_| "局域网发现不可用".to_owned())?;
        match discovery.as_ref() {
            Some(discovery) => discovery.candidates().unwrap_or_default().into_iter()
                .flat_map(|candidate| candidate.addresses).collect(),
            None => Vec::new(),
        }
    };
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::scope(|scope| {
            let handles: Vec<_> = targets.into_iter().map(|(fingerprint, address)| {
                let lan = &lan_addresses;
                scope.spawn(move || {
                    let host = |value: &str| value.rsplit_once(':').map(|(host, _)| host.to_owned()).unwrap_or_else(|| value.to_owned());
                    let visible_on_lan = address.as_deref().is_some_and(|saved| {
                        let saved_host = host(saved);
                        lan.iter().any(|entry| host(entry) == saved_host)
                    });
                    let reachable = address.as_deref().is_some_and(address_is_reachable);
                    ContactPresence { fingerprint, online: visible_on_lan || reachable }
                })
            }).collect();
            handles.into_iter().filter_map(|handle| handle.join().ok()).collect()
        })
    }).await.map_err(|_| "在线状态查询异常".to_owned())
}

#[tauri::command]
pub fn v1_list_contacts(state: tauri::State<'_, AppState>) -> Result<Vec<crate::storage::Contact>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.list_contacts().map_err(|_| "无法读取联系人".to_owned())
}

#[tauri::command]
pub fn v1_list_removed_contacts(state: tauri::State<'_, AppState>) -> Result<Vec<crate::storage::Contact>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.list_removed_contacts().map_err(|_| "无法读取联系人".to_owned())
}

/// Trust state for one fingerprint (verified / pending / removed / unknown).
/// The open chat uses it to seal the composer when we deleted the peer, not
/// only when the peer deleted us.
#[tauri::command]
pub fn v1_contact_trust_state(state: tauri::State<'_, AppState>, peer: String) -> Result<Option<String>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.contact_trust_state(&peer).map_err(|_| "无法读取联系人状态".to_owned())
}

#[tauri::command]
pub fn v1_list_messages(state: tauri::State<'_, AppState>, peer: String, limit: u32, offset: u32) -> Result<Vec<crate::storage::Message>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.list_messages(&peer, limit, offset).map_err(|_| "无法读取消息或参数无效".to_owned())
}

#[tauri::command]
pub fn v1_open_self(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.open_self_conversation().map_err(|_| "无法打开自聊".to_owned())
}

#[tauri::command]
pub fn v1_hide_self(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.hide_self_conversation().map_err(|_| "无法隐藏会话".to_owned())
}

#[tauri::command]
pub fn v1_list_conversations(state: tauri::State<'_, AppState>) -> Result<Vec<crate::storage::Conversation>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.list_conversations(&state.identity.fingerprint()).map_err(|_| "无法读取会话".to_owned())
}

/// Opens (or focuses) the standalone chat-records window for one conversation.
///
/// This command must stay `async`. A synchronous command runs on the IPC thread,
/// where building a webview blocks waiting for the main thread and deadlocks the
/// app: the stalled main thread never serves the new window's asset requests
/// (blank content) nor processes its close command (unclosable window). The
/// screenshot overlay command above is async for the same reason.
#[tauri::command]
pub async fn v1_open_records_window(app: tauri::AppHandle, kind: String, id: String) -> Result<(), String> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let label = match kind.as_str() {
        "self" => "records-self".to_string(),
        "direct" => format!("records-direct-{}", id),
        "group" => format!("records-group-{}", id),
        _ => return Err("会话类型无效".to_owned()),
    };
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|error| error.to_string())?;
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(format!("records.html?kind={kind}&id={id}").into()))
        .title("聊天记录").inner_size(880.0, 620.0).min_inner_size(600.0, 420.0)
        .icon(icon).map_err(|error| error.to_string())?;
    // Center the records window over the parent window instead of the
    // platform default (which often lands it in a screen corner).
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(position), Ok(size)) = (main.outer_position(), main.outer_size()) {
            let x = (position.x as f64) + ((size.width as f64) - 880.0) / 2.0;
            let y = (position.y as f64) + ((size.height as f64) - 620.0) / 2.0;
            builder = builder.position(x.max(0.0), y.max(0.0));
        }
    }
    builder.build().map_err(|error| {
        crate::log_error!("创建聊天记录窗口失败({label}): {error}");
        error.to_string()
    })?;
    crate::log_info!("已创建聊天记录窗口: {label}");
    Ok(())
}

/// Opens (or focuses) the standalone files window. `scope` is "all" for the
/// cross-conversation file manager, otherwise one conversation by kind/id.
#[tauri::command]
pub async fn v1_open_files_window(app: tauri::AppHandle, scope: String, kind: Option<String>, id: Option<String>) -> Result<(), String> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let (label, url, title) = if scope == "all" {
        ("files-all".to_string(), "files.html?scope=all".to_string(), "文件管理")
    } else {
        let kind = kind.ok_or_else(|| "会话类型无效".to_owned())?;
        let id = id.unwrap_or_default();
        match kind.as_str() {
            "self" => ("files-self".to_string(), "files.html?scope=conversation&kind=self&id=self".to_string(), "文件"),
            "direct" if crate::storage::valid_fingerprint_public(&id) => {
                (format!("files-direct-{id}"), format!("files.html?scope=conversation&kind=direct&id={id}"), "文件")
            }
            "group" if crate::storage::valid_group_id_public(&id) => {
                (format!("files-group-{id}"), format!("files.html?scope=conversation&kind=group&id={id}"), "文件")
            }
            _ => return Err("会话类型无效".to_owned()),
        }
    };
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|error| error.to_string())?;
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title(title).inner_size(980.0, 660.0).min_inner_size(680.0, 460.0)
        .icon(icon).map_err(|error| error.to_string())?;
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(position), Ok(size)) = (main.outer_position(), main.outer_size()) {
            let x = (position.x as f64) + ((size.width as f64) - 980.0) / 2.0;
            let y = (position.y as f64) + ((size.height as f64) - 660.0) / 2.0;
            builder = builder.position(x.max(0.0), y.max(0.0));
        }
    }
    builder.build().map_err(|error| {
        crate::log_error!("创建文件管理窗口失败({label}): {error}");
        error.to_string()
    })?;
    crate::log_info!("已创建文件管理窗口: {label}");
    Ok(())
}

/// Lists file messages of one conversation (self/direct/group) for the files window.
#[tauri::command]
pub fn v1_list_conversation_files(state: tauri::State<'_, AppState>, kind: String, target: String,
    query: String, category: String, direction: String, limit: u32, offset: u32)
    -> Result<Vec<crate::storage::ConversationFile>, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_conversation_files(&kind, &target, &self_id, &query, &category, &direction, limit, offset)
        .map_err(|_| "无法读取会话文件".to_owned())
}

/// Lists file messages across every verified direct chat and active group.
#[tauri::command]
pub fn v1_list_all_files(state: tauri::State<'_, AppState>, query: String, category: String,
    direction: String, limit: u32, offset: u32) -> Result<Vec<crate::storage::ConversationFile>, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_all_files(&self_id, &query, &category, &direction, limit, offset)
        .map_err(|_| "无法读取文件列表".to_owned())
}

/// Conversation picker rows with file counts for the cross-conversation files window.
#[tauri::command]
pub fn v1_file_conversations(state: tauri::State<'_, AppState>) -> Result<Vec<crate::storage::FileConversation>, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_file_conversations(&self_id)
        .map_err(|_| "无法读取会话列表".to_owned())
}

/// Copies a completed attachment to a user-chosen destination. The source path is
/// always resolved from the database by message id; the frontend never supplies it.
#[tauri::command]
pub fn v1_save_attachment_as(state: tauri::State<'_, AppState>, kind: String, target: String,
    message_id: String, path: String) -> Result<(), String> {
    if path.trim().is_empty() || path.len() > 4096 {
        return Err("保存路径无效".to_owned());
    }
    let destination = PathBuf::from(&path);
    if destination.is_dir() {
        return Err("请选择保存文件名".to_owned());
    }
    let source = {
        let self_id = state.identity.fingerprint();
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        match kind.as_str() {
            "direct" => store.attachment_path(&message_id).map_err(|_| "无法读取附件".to_owned())?
                .map(|(_, path)| path),
            "group" => store.group_attachment_path(&target, &self_id, &message_id)
                .map_err(|_| "无法读取群文件".to_owned())?.map(|(_, path)| path),
            _ => None,
        }
    };
    let Some(source) = source else { return Err("文件尚未接收完成或已被移动".into()); };
    if source == destination {
        return Err("保存路径不能与原文件相同".to_owned());
    }
    fs::copy(&source, &destination).map(|_| ()).map_err(|_| "无法保存文件副本".to_owned())
}

/// Raises the main window and asks it to open a conversation at one message.
/// Used by the files window's "show in chat" action; a backend raise is more
/// reliable than a pure JS emit when the main window sits in the tray.
#[tauri::command]
pub fn v1_files_goto_message(app: tauri::AppHandle, kind: String, id: String, message_id: String, name: String) -> Result<(), String> {
    crate::show_main_window(&app);
    app.emit_to(
        "main",
        "qbird://goto-message",
        serde_json::json!({ "kind": kind, "id": id, "messageId": message_id, "name": name }),
    )
    .map_err(|error| error.to_string())
}

/// Raises the main window and opens a completed attachment in the right-hand
/// workspace preview (direct or group file).
#[tauri::command]
pub fn v1_files_open_preview(app: tauri::AppHandle, kind: String, id: String, message_id: String, name: String) -> Result<(), String> {
    if kind != "direct" && kind != "group" {
        return Err("会话类型无效".to_owned());
    }
    crate::show_main_window(&app);
    app.emit_to(
        "main",
        "qbird://files-open-preview",
        serde_json::json!({ "kind": kind, "id": id, "messageId": message_id, "name": name }),
    )
    .map_err(|error| error.to_string())
}

/// Closes the webview window that asked for it (records windows).
#[tauri::command]
pub fn v1_close_current_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window.close().map_err(|error| {
        crate::log_error!("关闭聊天记录窗口失败({}): {error}", window.label());
        error.to_string()
    })
}

/// Deletes selected local messages of one conversation by id.
#[tauri::command]
pub fn v1_delete_messages(state: tauri::State<'_, AppState>, kind: String, id: String, ids: Vec<String>) -> Result<u64, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .delete_messages(&kind, &id, &ids).map(|count| count as u64).map_err(|_| "无法删除所选消息".to_owned())
}

#[tauri::command]
pub fn v1_list_self_messages(state: tauri::State<'_, AppState>, limit: u32, offset: u32) -> Result<Vec<crate::storage::LocalMessage>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.list_self_messages(limit, offset).map_err(|_| "无法读取自聊记录".to_owned())
}

#[tauri::command]
pub fn v1_send_self(state: tauri::State<'_, AppState>, body: String) -> Result<crate::storage::LocalMessage, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| "系统时间无效".to_owned())?.as_secs();
    let created_at = i64::try_from(now).map_err(|_| "系统时间无效".to_owned())?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?.send_self(&state.identity.fingerprint(), &body, created_at)
        .map_err(|_| "消息为空、过长或无法保存".to_owned())
}

/// One row of the cross-conversation search.
#[tauri::command]
pub fn v1_search_all(state: tauri::State<'_, AppState>, query: String, category: String,
    conversation_kind: Option<String>, conversation_id: Option<String>, limit: u32, offset: u32)
    -> Result<Vec<crate::storage::SearchHit>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .search_all(&state.identity.fingerprint(), &query, &category,
            conversation_kind.as_deref(), conversation_id.as_deref(), limit, offset)
        .map_err(|_| "搜索条件无效".to_owned())
}

/// Searches one conversation in the standalone history window with date and content filters.
#[tauri::command]
pub fn v1_search_chat_history(state: tauri::State<'_, AppState>, kind: String, target: String, query: String,
    category: String, since: Option<i64>, until: Option<i64>, recalled_label: String, limit: u32, offset: u32)
    -> Result<Vec<crate::storage::HistorySearchHit>, String> {
    if recalled_label.chars().count() > 128 || recalled_label.chars().any(char::is_control) {
        return Err("搜索条件无效".into());
    }
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .search_chat_history(&kind, &target, &state.identity.fingerprint(), &query, &category,
            since, until, &recalled_label, limit, offset)
        .map_err(|_| "搜索条件无效，或会话当前不可访问".to_owned())
}

#[derive(serde::Serialize)]
pub struct LockStatus {
    pub has_password: bool,
    pub locked: bool,
    pub idle_minutes: u32,
}

fn lock_status(state: &tauri::State<'_, AppState>) -> Result<LockStatus, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(LockStatus {
        has_password: crate::lock::is_configured(&store)?,
        locked: state.locked.load(Ordering::Acquire),
        idle_minutes: crate::lock::idle_minutes(&store)?,
    })
}

/// Raw OS idle time in seconds; the UI uses it so automatic locking also works
/// when Qbird is unfocused or minimized.
#[tauri::command]
pub fn v1_system_idle_seconds() -> Option<u64> {
    crate::lock::system_idle_seconds()
}
#[tauri::command]
pub fn v1_lock_status(state: tauri::State<'_, AppState>) -> Result<LockStatus, String> {
    lock_status(&state)
}

#[tauri::command]
pub fn v1_lock_now(state: tauri::State<'_, AppState>) -> Result<LockStatus, String> {
    state.locked.store(true, Ordering::Release);
    lock_status(&state)
}

/// Requires the current password when one exists. An empty `next` removes the lock.
#[tauri::command]
pub fn v1_set_lock_password(state: tauri::State<'_, AppState>, current: Option<String>, next: String)
    -> Result<LockStatus, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if crate::lock::is_configured(&store)? {
        let Some(current) = current.filter(|value| !value.is_empty()) else {
            return Err("请输入当前应用锁密码".into());
        };
        if !crate::lock::verify(&store, &current)? { return Err("当前应用锁密码错误".into()); }
    }
    if next.is_empty() {
        crate::lock::remove_password(&store)?;
        state.locked.store(false, Ordering::Release);
    } else {
        crate::lock::set_password(&store, &next)?;
    }
    drop(store);
    lock_status(&state)
}

/// Unlocking without a configured password is allowed; the lock then only hides the UI.
#[tauri::command]
pub fn v1_unlock(state: tauri::State<'_, AppState>, password: Option<String>) -> Result<LockStatus, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if crate::lock::is_configured(&store)? {
        let password = password.unwrap_or_default();
        if !crate::lock::verify(&store, &password)? { return Err("应用锁密码错误".into()); }
    }
    drop(store);
    state.locked.store(false, Ordering::Release);
    lock_status(&state)
}

#[tauri::command]
pub fn v1_set_lock_idle(state: tauri::State<'_, AppState>, minutes: u32) -> Result<LockStatus, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    if !crate::lock::set_idle_minutes(&store, minutes)? {
        return Err(format!("空闲锁定时间需为 0–{} 分钟（0 表示关闭）", crate::lock::MAX_IDLE_MINUTES));
    }
    drop(store);
    lock_status(&state)
}

fn unix_now() -> Result<i64, String> {
    let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "系统时间无效".to_owned())?.as_secs();
    i64::try_from(seconds).map_err(|_| "系统时间无效".to_owned())
}

#[tauri::command]
pub fn v1_create_group(state: tauri::State<'_, AppState>, name: String, members: Vec<String>) -> Result<crate::storage::GroupSummary, String> {
    let owner = state.identity.fingerprint();
    let now = unix_now()?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .create_group(&owner, &name, &members, now)
        .map_err(|_| "群名无效、成员尚未确认或数量超出限制".to_owned())
}

fn unix_seconds() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64).unwrap_or(0)
}

#[tauri::command]
pub fn v1_list_left_groups(state: tauri::State<'_, AppState>) -> Result<Vec<crate::storage::GroupSummary>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.list_left_groups(&state.identity.fingerprint()).map_err(|_| "无法读取已退出的群聊".to_owned())
}

/// Opens read-only history for a group the user left. Returns false when there is no record.
#[tauri::command]
pub fn v1_open_group_history(state: tauri::State<'_, AppState>, group_id: String) -> Result<bool, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(store.group_membership(&group_id, &state.identity.fingerprint())
        .map_err(|_| "无法读取群聊记录".to_owned())?.is_some())
}

#[tauri::command]
pub fn v1_group_invitations(state: tauri::State<'_, AppState>) -> Result<Vec<crate::storage::GroupInvitation>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.pending_group_invitations(&state.identity.fingerprint()).map_err(|_| "无法读取群邀请".to_owned())
}

#[tauri::command]
pub fn v1_accept_group_invitation(state: tauri::State<'_, AppState>, id: String) -> Result<Option<String>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.accept_group_invitation(&id, &state.identity.fingerprint(), unix_seconds()).map_err(|_| "无法加入群聊".to_owned())
}

#[tauri::command]
pub fn v1_decline_group_invitation(state: tauri::State<'_, AppState>, id: String) -> Result<bool, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.decline_group_invitation(&id, &state.identity.fingerprint(), unix_seconds()).map_err(|_| "无法拒绝群邀请".to_owned())
}

#[derive(serde::Serialize)]
pub struct GroupSettings { pub auto_join: bool }

#[tauri::command]
pub fn v1_group_settings(state: tauri::State<'_, AppState>) -> Result<GroupSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(GroupSettings { auto_join: store.auto_join_groups().map_err(|_| "无法读取群设置".to_owned())? })
}

#[tauri::command]
pub fn v1_set_group_auto_join(state: tauri::State<'_, AppState>, auto_join: bool) -> Result<GroupSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_auto_join_groups(auto_join).map_err(|_| "无法保存群设置".to_owned())?;
    Ok(GroupSettings { auto_join })
}

#[tauri::command]
pub fn v1_list_groups(state: tauri::State<'_, AppState>) -> Result<Vec<crate::storage::GroupSummary>, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_groups(&self_id).map_err(|_| "无法读取群聊".to_owned())
}

#[tauri::command]
pub fn v1_list_group_members(state: tauri::State<'_, AppState>, group_id: String) -> Result<Vec<crate::storage::GroupMember>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_group_members(&group_id).map_err(|_| "无法读取群成员".to_owned())
}

#[tauri::command]
pub fn v1_open_group(state: tauri::State<'_, AppState>, group_id: String) -> Result<(), String> {
    let self_id = state.identity.fingerprint();
    let opened = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .open_group(&group_id, &self_id).map_err(|_| "无法打开群聊".to_owned())?;
    if opened { Ok(()) } else { Err("已不在该群中".into()) }
}

#[tauri::command]
pub fn v1_hide_group(state: tauri::State<'_, AppState>, group_id: String) -> Result<bool, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .hide_group(&group_id, &self_id).map_err(|_| "无法隐藏会话".to_owned())
}

/// Shows or hides a group conversation, including exited/kicked/dissolved
/// memberships whose `hidden` column is a tombstone (uses user_hidden).
#[tauri::command]
pub fn v1_set_group_hidden(state: tauri::State<'_, AppState>, group_id: String, hidden: bool) -> Result<bool, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_group_user_hidden(&group_id, &self_id, hidden).map_err(|_| "无法更新会话可见性".to_owned())
}

/// Same routing as the mute toggle: `kind` is "self", "direct" or "group".
#[tauri::command]
pub fn v1_set_conversation_pinned(state: tauri::State<'_, AppState>, kind: String, id: String, pinned: bool) -> Result<bool, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    match kind.as_str() {
        "self" => store.set_self_pinned(pinned).map_err(|_| "无法更新置顶".to_owned()),
        "direct" => store.set_direct_pinned(&id, pinned).map_err(|_| "无法更新置顶".to_owned()),
        "group" => store.set_group_pinned(&id, &state.identity.fingerprint(), pinned).map_err(|_| "无法更新置顶".to_owned()),
        _ => Err("未知的会话类型".to_owned()),
    }
}

/// One entry point for the conversation list's right-click menu: `kind` is
/// "self", "direct" or "group" and `id` is the peer fingerprint or group id.
#[tauri::command]
pub fn v1_set_conversation_muted(state: tauri::State<'_, AppState>, kind: String, id: String, muted: bool) -> Result<bool, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    match kind.as_str() {
        "self" => store.set_self_muted(muted).map_err(|_| "无法更新免打扰".to_owned()),
        "direct" => store.set_direct_muted(&id, muted).map_err(|_| "无法更新免打扰".to_owned()),
        "group" => store.set_group_muted(&id, &state.identity.fingerprint(), muted).map_err(|_| "无法更新免打扰".to_owned()),
        _ => Err("未知的会话类型".to_owned()),
    }
}

#[tauri::command]
pub fn v1_mark_conversation_unread(state: tauri::State<'_, AppState>, kind: String, id: String) -> Result<bool, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    match kind.as_str() {
        "direct" => store.mark_direct_unread(&id).map_err(|_| "无法标记未读".to_owned()),
        "group" => store.mark_group_unread(&id, &state.identity.fingerprint()).map_err(|_| "无法标记未读".to_owned()),
        _ => Err("自聊不能标记未读".to_owned()),
    }
}

#[tauri::command]
pub fn v1_queue_group(state: tauri::State<'_, AppState>, group_id: String, body: String,
    reply_to: Option<String>, mentions: Option<Vec<String>>) -> Result<crate::storage::GroupMessage, String> {
    let sender = state.identity.fingerprint();
    let created_at = unix_now()?;
    let mentions = mentions.unwrap_or_default();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .queue_group(&sender, &group_id, &body, reply_to.as_deref(), &mentions, created_at)
        .map_err(|_| "消息为空、过长、引用的消息不存在或已不在该群中".to_owned())
}

/// Queue a file into a group; hashing and size checks run off the UI thread.
/// One bubble of images with an optional caption; at most nine images per bubble.
pub const MAX_BATCH_IMAGES: usize = 9;

fn image_paths(paths: &[String]) -> Result<Vec<std::path::PathBuf>, String> {
    if paths.is_empty() || paths.len() > MAX_BATCH_IMAGES { return Err(format!("每次可发送 1–{MAX_BATCH_IMAGES} 张图片")); }
    let mut out = Vec::with_capacity(paths.len());
    for path in paths {
        if path.len() > 4096 { return Err("图片路径无效".to_owned()); }
        let source = std::path::PathBuf::from(path);
        let name = source.file_name().and_then(|name| name.to_str()).ok_or_else(|| "无法读取文件名".to_owned())?.to_owned();
        if !crate::files::is_image(&name) { return Err(format!("不是支持的图片格式：{name}")); }
        out.push(source);
    }
    Ok(out)
}

fn batch_caption(caption: &str) -> Result<String, String> {
    let caption = caption.trim_matches(['\r', '\n']).to_owned();
    if caption.chars().count() > crate::protocol::MAX_BATCH_CAPTION { return Err("图片说明过长".to_owned()); }
    Ok(caption)
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum MixedContentInputPart { Text { text: String }, Image { path: String } }

struct PreparedMixedImage { source: PathBuf, name: String, size: u64, sha256: String }

fn prepare_mixed_parts(inputs: Vec<MixedContentInputPart>)
    -> Result<(Vec<PreparedMixedImage>, crate::protocol::MixedContent, String), String> {
    if inputs.is_empty() || inputs.len() > crate::protocol::MAX_MIXED_PARTS {
        return Err("混合消息内容无效".to_owned());
    }
    let mut images = Vec::new();
    let mut parts = Vec::with_capacity(inputs.len());
    let mut caption = String::new();
    for input in inputs {
        match input {
            MixedContentInputPart::Text { text } => {
                caption.push_str(&text);
                parts.push(crate::protocol::MixedContentPart::Text { text });
            }
            MixedContentInputPart::Image { path } => {
                let source = image_paths(&[path])?.into_iter().next().ok_or_else(|| "图片路径无效".to_owned())?;
                let name = source.file_name().and_then(|value| value.to_str()).ok_or_else(|| "无法读取图片文件名".to_owned())?.to_owned();
                let size = crate::files::file_size(&source).map_err(|_| "无法读取图片：请确认它是本地普通文件".to_owned())?;
                if size == 0 { return Err("暂不支持空图片".to_owned()); }
                if size > crate::protocol::MAX_FILE_BYTES { return Err("图片超过 512 MiB 限制".to_owned()); }
                let sha256 = crate::files::sha256_file(&source).map_err(|_| "无法计算图片校验值".to_owned())?;
                parts.push(crate::protocol::MixedContentPart::Image { message_id: format!("pending-{}", images.len()) });
                images.push(PreparedMixedImage { source, name, size, sha256 });
            }
        }
    }
    let content = crate::protocol::MixedContent { parts };
    if images.is_empty() || !crate::protocol::valid_mixed_content(&content) {
        return Err("混合消息需包含 1–9 张图片及有效文字".to_owned());
    }
    let mut preview = String::new();
    for character in caption.chars() {
        if preview.len() + character.len_utf8() > crate::protocol::MAX_BATCH_CAPTION { break; }
        preview.push(character);
    }
    Ok((images, content, preview))
}

fn resolve_mixed_image_ids(mut draft: crate::protocol::MixedContent, ids: &[String])
    -> Result<crate::protocol::MixedContent, String> {
    let mut next = 0;
    for part in &mut draft.parts {
        if let crate::protocol::MixedContentPart::Image { message_id } = part {
            *message_id = ids.get(next).cloned().ok_or_else(|| "混合图片 ID 数量不一致".to_owned())?;
            next += 1;
        }
    }
    if next != ids.len() || !crate::protocol::valid_mixed_content(&draft) {
        return Err("无法建立混合消息清单".to_owned());
    }
    Ok(draft)
}

#[tauri::command]
pub async fn v1_queue_direct_images(state: tauri::State<'_, AppState>, peer: String, paths: Vec<String>, caption: String, reply_to: Option<String>)
    -> Result<Vec<crate::storage::DirectMessage>, String> {
    let store = Arc::clone(&state.store);
    let sender = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        let sources = image_paths(&paths)?;
        let caption = batch_caption(&caption)?;
        let created_at = unix_now()?;
        let batch = store.lock().map_err(|_| "本地存储不可用".to_owned())?.new_batch_id().map_err(|_| "无法创建图片批次".to_owned())?;
        let mut messages = Vec::with_capacity(sources.len());
        for source in sources {
            let name = source.file_name().and_then(|name| name.to_str()).ok_or_else(|| "无法读取文件名".to_owned())?.to_owned();
            let size = crate::files::file_size(&source).map_err(|_| "无法读取图片：请确认它是本地普通文件".to_owned())?;
            if size == 0 { return Err("暂不支持空文件".to_owned()); }
            if size > crate::protocol::MAX_FILE_BYTES { return Err("图片超过 512 MiB 限制".to_owned()); }
            let sha256 = crate::files::sha256_file(&source).map_err(|_| "无法计算校验值".to_owned())?;
            let message = store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .queue_direct_file_with_reply(&sender, &peer, &name, size, &sha256, &source, created_at, reply_to.as_deref())
                .map_err(|_| "对方须为已确认联系人".to_owned())?;
            store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .attach_image_batch(&message.id, &batch, &caption, created_at)
                .map_err(|_| "无法保存图片气泡".to_owned())?;
            messages.push(message);
        }
        Ok(messages)
    }).await.map_err(|_| "图片入队任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_queue_direct_mixed(state: tauri::State<'_, AppState>, peer: String, parts: Vec<MixedContentInputPart>)
    -> Result<Vec<crate::storage::DirectMessage>, String> {
    let store = Arc::clone(&state.store);
    let sender = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        let (images, draft, caption) = prepare_mixed_parts(parts)?;
        let created_at = unix_now()?;
        let batch = store.lock().map_err(|_| "本地存储不可用".to_owned())?.new_batch_id().map_err(|_| "无法创建图片批次".to_owned())?;
        let mut messages = Vec::with_capacity(images.len());
        let mut ids = Vec::with_capacity(images.len());
        for image in images {
            let message = store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .queue_direct_file(&sender, &peer, &image.name, image.size, &image.sha256, &image.source, created_at)
                .map_err(|_| "对方须为已确认联系人".to_owned())?;
            ids.push(message.id.clone());
            messages.push(message);
        }
        let content = resolve_mixed_image_ids(draft, &ids)?;
        for message in &messages {
            let saved = store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .attach_mixed_image_batch(&message.id, &batch, &caption, &content, created_at)
                .map_err(|_| "无法保存混合消息清单".to_owned())?;
            if !saved { return Err("图片消息不存在，无法保存混合内容".to_owned()); }
        }
        Ok(messages)
    }).await.map_err(|_| "混合消息入队任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_queue_group_images(state: tauri::State<'_, AppState>, group_id: String, paths: Vec<String>, caption: String, reply_to: Option<String>)
    -> Result<Vec<crate::storage::GroupMessage>, String> {
    let store = Arc::clone(&state.store);
    let sender = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        let sources = image_paths(&paths)?;
        let caption = batch_caption(&caption)?;
        let created_at = unix_now()?;
        let batch = store.lock().map_err(|_| "本地存储不可用".to_owned())?.new_batch_id().map_err(|_| "无法创建图片批次".to_owned())?;
        let mut messages = Vec::with_capacity(sources.len());
        for source in sources {
            let name = source.file_name().and_then(|name| name.to_str()).ok_or_else(|| "无法读取文件名".to_owned())?.to_owned();
            let size = crate::files::file_size(&source).map_err(|_| "无法读取图片：请确认它是本地普通文件".to_owned())?;
            if size == 0 { return Err("暂不支持空文件".to_owned()); }
            if size > crate::protocol::MAX_FILE_BYTES { return Err("图片超过 512 MiB 限制".to_owned()); }
            let sha256 = crate::files::sha256_file(&source).map_err(|_| "无法计算校验值".to_owned())?;
            let message = store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .queue_group_file_with_reply(&sender, &group_id, &name, size, &sha256, &source, created_at, reply_to.as_deref())
                .map_err(|_| "群不存在或你不是活跃成员".to_owned())?;
            store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .attach_image_batch(&message.id, &batch, &caption, created_at)
                .map_err(|_| "无法保存图片气泡".to_owned())?;
            messages.push(message);
        }
        Ok(messages)
    }).await.map_err(|_| "图片入队任务异常".to_owned())?
}

#[tauri::command]
pub async fn v1_queue_group_mixed(state: tauri::State<'_, AppState>, group_id: String, parts: Vec<MixedContentInputPart>)
    -> Result<Vec<crate::storage::GroupMessage>, String> {
    let store = Arc::clone(&state.store);
    let sender = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        let (images, draft, caption) = prepare_mixed_parts(parts)?;
        let created_at = unix_now()?;
        let batch = store.lock().map_err(|_| "本地存储不可用".to_owned())?.new_batch_id().map_err(|_| "无法创建图片批次".to_owned())?;
        let mut messages = Vec::with_capacity(images.len());
        let mut ids = Vec::with_capacity(images.len());
        for image in images {
            let message = store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .queue_group_file(&sender, &group_id, &image.name, image.size, &image.sha256, &image.source, created_at)
                .map_err(|_| "群不存在或你不是活跃成员".to_owned())?;
            ids.push(message.id.clone());
            messages.push(message);
        }
        let content = resolve_mixed_image_ids(draft, &ids)?;
        for message in &messages {
            let saved = store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .attach_mixed_image_batch(&message.id, &batch, &caption, &content, created_at)
                .map_err(|_| "无法保存混合消息清单".to_owned())?;
            if !saved { return Err("图片消息不存在，无法保存混合内容".to_owned()); }
        }
        Ok(messages)
    }).await.map_err(|_| "混合消息入队任务异常".to_owned())?
}

/// Batches of the conversation so the UI can render one bubble per batch.
#[tauri::command]
pub fn v1_image_batches(state: tauri::State<'_, AppState>, kind: String, target: String)
    -> Result<Vec<crate::storage::ImageBatch>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.list_image_batches(&kind, &target).map_err(|_| "无法读取图片气泡信息".to_owned())
}

#[tauri::command]
pub async fn v1_queue_group_file(state: tauri::State<'_, AppState>, group_id: String, path: String)
    -> Result<crate::storage::GroupMessage, String> {
    let store = Arc::clone(&state.store);
    let sender = state.identity.fingerprint();
    tauri::async_runtime::spawn_blocking(move || {
        if path.len() > 4096 { return Err("文件路径无效".to_owned()); }
        let source = std::path::PathBuf::from(&path);
        let name = source.file_name().and_then(|name| name.to_str()).ok_or_else(|| "无法读取文件名".to_owned())?.to_owned();
        let size = crate::files::file_size(&source).map_err(|_| "无法读取文件：请确认它是本地普通文件".to_owned())?;
        if size == 0 { return Err("暂不支持空文件".to_owned()); }
        if size > crate::protocol::MAX_FILE_BYTES { return Err("文件超过 512 MiB 限制".to_owned()); }
        let sha256 = crate::files::sha256_file(&source).map_err(|_| "无法计算文件校验值".to_owned())?;
        let created_at = unix_now()?;
        store.lock().map_err(|_| "本地存储不可用".to_owned())?
            .queue_group_file(&sender, &group_id, &name, size, &sha256, &source, created_at)
            .map_err(|_| "群不存在、你不是活跃成员，或文件名、大小无效".to_owned())
    }).await.map_err(|_| "文件入队任务异常".to_owned())?
}

#[tauri::command]
pub fn v1_group_file_progress(state: tauri::State<'_, AppState>, group_id: String)
    -> Result<Vec<crate::storage::GroupFileProgress>, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .group_file_progress(&group_id, &self_id).map_err(|_| "无法读取群文件状态".to_owned())
}

/// Opens one completed group attachment in the file panel or file manager.
#[tauri::command]
pub fn v1_group_attachment_path(state: tauri::State<'_, AppState>, group_id: String, message_id: String)
    -> Result<String, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let progress = store.group_file_transfer(&message_id).map_err(|_| "无法读取文件记录".to_owned())?
        .ok_or_else(|| "文件记录不存在".to_owned())?;
    if progress.status != "completed" { return Err("文件尚未接收完成".into()); }
    let member = store.group_file_progress(&group_id, &self_id).map_err(|_| "无法读取群文件状态".to_owned())?;
    if !member.iter().any(|item| item.message_id == message_id) { return Err("无权访问该群文件".into()); }
    progress.target_path.ok_or_else(|| "本地附件路径缺失".to_owned())
}

/// Reads the current announcement of one group.
#[tauri::command]
pub fn v1_group_notice(state: tauri::State<'_, AppState>, group_id: String) -> Result<Option<String>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .group_notice(&group_id).map_err(|_| "无法读取群公告".to_owned())
}

/// Publishes or clears (empty string) the group announcement; owner only.
#[tauri::command]
pub fn v1_set_group_notice(state: tauri::State<'_, AppState>, group_id: String, notice: String) -> Result<(), String> {
    let actor = state.identity.fingerprint();
    let now = unix_now()?;
    let updated = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_group_notice(&group_id, &actor, &notice, now).map_err(|_| "无法保存群公告".to_owned())?;
    if updated { Ok(()) } else { Err("只有群主可以设置群公告".into()) }
}

#[tauri::command]
pub fn v1_transfer_group_owner(state: tauri::State<'_, AppState>, group_id: String, member: String) -> Result<(), String> {
    let actor = state.identity.fingerprint();
    let now = unix_now()?;
    let transferred = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .transfer_group_owner(&group_id, &actor, &member, now).map_err(|_| "无法转让群主".to_owned())?;
    if transferred { Ok(()) } else { Err("只有群主可以把群主转让给已确认的群内成员".into()) }
}

#[tauri::command]
pub fn v1_dissolve_group(state: tauri::State<'_, AppState>, group_id: String) -> Result<(), String> {
    let actor = state.identity.fingerprint();
    let now = unix_now()?;
    let dissolved = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .dissolve_group(&group_id, &actor, now).map_err(|_| "无法解散群聊".to_owned())?;
    if dissolved { Ok(()) } else { Err("只有群主可以解散该群".into()) }
}

/// Clears only this device's copy of a verified contact's conversation.
#[derive(Debug, serde::Serialize)]
pub struct SharedGroup {
    pub id: String,
    pub name: String,
}

/// Active groups shared with a verified contact, for the contact card.
#[tauri::command]
pub fn v1_shared_groups(state: tauri::State<'_, AppState>, peer: String) -> Result<Vec<SharedGroup>, String> {
    let self_id = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .shared_groups(&self_id, &peer)
        .map(|groups| groups.into_iter().map(|(id, name)| SharedGroup { id, name }).collect())
        .map_err(|_| "无法读取共同群".to_owned())
}

#[tauri::command]
pub fn v1_clear_direct_history(state: tauri::State<'_, AppState>, peer: String) -> Result<u32, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .clear_direct_history(&peer).map(|count| u32::try_from(count).unwrap_or(u32::MAX))
        .map_err(|_| "无法清空聊天记录".to_owned())
}

#[tauri::command]
pub fn v1_search_direct(state: tauri::State<'_, AppState>, peer: String, query: String,
    category: String, limit: u32, offset: u32) -> Result<Vec<crate::storage::DirectMessage>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .search_direct(&peer, &query, &category, limit, offset).map_err(|_| "搜索条件无效".to_owned())
}

#[tauri::command]
pub fn v1_search_group(state: tauri::State<'_, AppState>, group_id: String, query: String,
    category: String, member: Option<String>, limit: u32, offset: u32) -> Result<Vec<crate::storage::GroupMessage>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .search_group_messages(&group_id, &query, &category, member.as_deref(), limit, offset)
        .map_err(|_| "搜索条件无效".to_owned())
}

#[tauri::command]
pub fn v1_list_group(state: tauri::State<'_, AppState>, group_id: String, limit: u32, before: Option<crate::storage::DirectCursor>) -> Result<Vec<crate::storage::GroupMessage>, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_group_messages(&group_id, limit, before.as_ref()).map_err(|_| "无法读取群聊记录".to_owned())
}

#[tauri::command]
pub fn v1_add_group_member(state: tauri::State<'_, AppState>, group_id: String, member: String) -> Result<(), String> {
    let actor = state.identity.fingerprint();
    let now = unix_now()?;
    let added = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .add_group_member(&group_id, &actor, &member, now).map_err(|_| "无法添加成员".to_owned())?;
    if added { Ok(()) } else { Err("只有群主可以添加，且该联系人须已确认、尚未在群中".into()) }
}

/// Batch invitation behind the multi-select picker. The 256-member cap is
/// checked here first so the error can name the limit and the current count.
#[tauri::command]
pub fn v1_add_group_members(state: tauri::State<'_, AppState>, group_id: String, members: Vec<String>) -> Result<(), String> {
    let actor = state.identity.fingerprint();
    let now = unix_now()?;
    let targets: Vec<String> = members.into_iter().filter(|member| !member.is_empty()).collect();
    if targets.is_empty() { return Err("请先勾选要邀请的联系人".into()); }
    let active = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_group_members(&group_id).map_err(|_| "无法读取群成员".to_owned())?
        .into_iter().filter(|item| item.active).count();
    let cap = crate::protocol::MAX_GROUP_MEMBERS;
    if active + targets.len() > cap {
        return Err(format!("群成员上限 {cap} 人，当前 {active} 人，无法一次邀请 {} 人", targets.len()));
    }
    let added = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .add_group_members(&group_id, &actor, &targets, now).map_err(|_| "无法添加成员".to_owned())?;
    if added { Ok(()) } else { Err("联系人须已确认好友、且尚未在群中".into()) }
}

/// Recent messages offered by the inviter's own history, newest first. The
/// panel renders at most twenty of them; selection is by message id.
#[tauri::command]
pub fn v1_group_history_preview(state: tauri::State<'_, AppState>, group_id: String, limit: u32) -> Result<Vec<crate::protocol::HistoryItem>, String> {
    let limit = limit.clamp(1, crate::protocol::MAX_HISTORY_ITEMS as u32);
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let messages = store.list_group_messages(&group_id, limit, None).map_err(|_| "无法读取聊天记录".to_owned())?;
    Ok(messages.into_iter().map(|message| crate::protocol::HistoryItem {
        id: message.id, sender: message.sender, sender_name: message.sender_name,
        body: message.body, created_at: message.created_at, logical: message.logical,
    }).collect())
}

/// Queue a copy of the checked history for every invited member. Nothing is
/// written to the inviter's own conversation; targets must be active members.
#[tauri::command]
pub fn v1_sync_group_history(state: tauri::State<'_, AppState>, group_id: String,
    members: Vec<String>, ids: Vec<String>, from_name: String) -> Result<(), String> {
    let self_id = state.identity.fingerprint();
    let now = unix_now()?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    match store.get_member_role(&group_id, &self_id).map_err(|_| "无法读取群身份".to_owned())?.as_deref() {
        Some(_) => {}
        _ => return Err("只有群成员可以同步聊天记录".into()),
    }
    if from_name.is_empty() || from_name.len() > 128 || from_name.chars().any(char::is_control) {
        return Err("无效的名字".into());
    }
    let wanted: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
    let messages = store.list_group_messages(&group_id, crate::protocol::MAX_HISTORY_ITEMS as u32, None)
        .map_err(|_| "无法读取聊天记录".to_owned())?;
    let selected: Vec<crate::protocol::HistoryItem> = messages.into_iter()
        .filter(|message| wanted.contains(message.id.as_str()))
        .map(|message| crate::protocol::HistoryItem {
            id: message.id, sender: message.sender, sender_name: message.sender_name,
            body: message.body, created_at: message.created_at, logical: message.logical,
        }).collect();
    let (items, truncated) = crate::protocol::trim_history_for_wire(selected);
    if items.is_empty() { return Err("请先勾选要同步的消息".into()); }
    let payload = serde_json::json!({
        "from": self_id, "from_name": from_name, "synced_at": now,
        "messages": items, "truncated": truncated,
    }).to_string();
    let mut queued = 0usize;
    for member in members {
        if member == self_id || member.is_empty() { continue; }
        if !store.get_member_role(&group_id, &member).map_err(|_| "无法读取群成员".to_owned())?.is_some() { continue; }
        store.queue_history_control(&group_id, &member, &payload, now)
            .map_err(|_| "无法排队同步记录".to_owned())?;
        queued += 1;
    }
    if queued == 0 { return Err("没有可接收的成员".into()); }
    Ok(())
}

/// Banner shown to a recipient after a history handover, as a JSON string.
#[tauri::command]
pub fn v1_group_sync_banner(state: tauri::State<'_, AppState>, group_id: String) -> Result<Option<String>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.group_sync_banner(&group_id).map_err(|_| "无法读取横幅".to_owned())
}

/// Dismisses the banner permanently for this group.
#[tauri::command]
pub fn v1_dismiss_group_sync_banner(state: tauri::State<'_, AppState>, group_id: String) -> Result<(), String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.dismiss_group_sync_banner(&group_id).map_err(|_| "无法关闭横幅".to_owned())?;
    Ok(())
}

/// Appoints or revokes an administrator; the owner is the only caller allowed.
#[tauri::command]
pub fn v1_set_group_admin(state: tauri::State<'_, AppState>, group_id: String, member: String, is_admin: bool) -> Result<(), String> {
    let actor = state.identity.fingerprint();
    let now = unix_now()?;
    let changed = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_group_admin(&group_id, &actor, &member, is_admin, now).map_err(|_| "无法设置管理员".to_owned())?;
    if changed { Ok(()) } else { Err("只有群主可以设置管理员，且目标须为群内成员".into()) }
}

/// Avatar bytes for one group; only readable by active members.
#[tauri::command]
pub fn v1_group_avatar(state: tauri::State<'_, AppState>, group_id: String) -> Result<Option<Vec<u8>>, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let member = store.list_group_members(&group_id).map_err(|_| "无法读取群成员".to_owned())?
        .into_iter().any(|item| item.member == self_id && item.active);
    if !member { return Err("已不在该群中".into()); }
    store.group_avatar(&group_id).map_err(|_| "无法读取群头像".to_owned())
}

/// Owner-only. An empty payload removes the avatar; the bytes are validated as a square PNG.
#[tauri::command]
pub fn v1_set_group_avatar(state: tauri::State<'_, AppState>, group_id: String, bytes: Vec<u8>) -> Result<(), String> {
    let self_id = state.identity.fingerprint();
    let now = unix_now()?;
    let stored = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_group_avatar(&self_id, &group_id, if bytes.is_empty() { None } else { Some(&bytes) }, now)
        .map_err(|_| "群头像需为不超过 96 KiB 的正方形 PNG".to_owned())?;
    if stored { Ok(()) } else { Err("只有群主可以设置群头像".into()) }
}

/// Pulls the avatar from the owner when another member opens the group.
#[tauri::command]
pub async fn v1_fetch_group_avatar(state: tauri::State<'_, AppState>, group_id: String) -> Result<bool, String> {
    let self_id = state.identity.fingerprint();
    let (owner, address) = {
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        let members = store.list_group_members(&group_id).map_err(|_| "无法读取群成员".to_owned())?;
        let Some(owner) = members.iter().find(|item| item.role == "owner").map(|item| item.member.clone()) else {
            return Err("群不存在".into());
        };
        if owner == self_id { return Ok(false); }
        if !members.iter().any(|item| item.member == self_id && item.active) { return Err("已不在该群中".into()); }
        let address = store.contact_address(&owner).ok().flatten();
        (owner, address)
    };
    let Some(address) = address.and_then(|value| crate::address::parse_manual_address(&value).ok()) else {
        return Ok(false);
    };
    let store = Arc::clone(&state.store);
    let identity = Arc::clone(&state.identity);
    tauri::async_runtime::spawn_blocking(move || {
        match crate::chat_transport::fetch_group_avatar(&identity, &owner, address, &group_id) {
            Ok(bytes) => {
                let now = unix_now()?;
                store.lock().map_err(|_| "本地存储不可用".to_owned())?
                    .receive_group_avatar(&self_id, &owner, &group_id, bytes.as_deref(), now)
                    .map_err(|_| "无法保存群头像".to_owned())?;
                Ok(true)
            }
            Err(_) => Ok(false),
        }
    }).await.map_err(|_| "群头像任务异常".to_owned())?
}

#[derive(serde::Serialize)]
pub struct GroupSearchHit {
    pub group_id: String,
    pub name: String,
    pub owner: String,
    pub member_count: u32,
    pub reported_by: String,
    pub owner_known: bool,
}

/// LAN search asks confirmed contacts that already have a saved address. Calls are
/// best effort and bounded: offline peers simply contribute no results.
#[tauri::command]
pub async fn v1_search_groups(state: tauri::State<'_, AppState>, query: String)
    -> Result<Vec<GroupSearchHit>, String> {
    let query = query.trim().to_owned();
    if query.is_empty() || query.len() > crate::protocol::MAX_SEARCH_QUERY {
        return Err(format!("请输入 1–{} 个字符的群名关键词", crate::protocol::MAX_SEARCH_QUERY));
    }
    let store = Arc::clone(&state.store);
    let identity = Arc::clone(&state.identity);
    tauri::async_runtime::spawn_blocking(move || {
        let self_id = identity.fingerprint();
        let mut joined = std::collections::BTreeSet::new();
        let mut known = std::collections::BTreeSet::new();
        let mut targets = Vec::new();
        {
            let store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
            for group in store.list_groups(&self_id).map_err(|_| "无法读取群聊".to_owned())? {
                joined.insert(group.id);
            }
            for contact in store.list_contacts().map_err(|_| "无法读取联系人".to_owned())? {
                if contact.trust_state != "verified" { continue; }
                known.insert(contact.fingerprint.clone());
                if targets.len() >= 16 { continue; }
                if let Ok(Some(address)) = store.contact_address(&contact.fingerprint) {
                    if let Ok(parsed) = crate::address::parse_manual_address(&address) {
                        targets.push((contact.fingerprint, parsed));
                    }
                }
            }
        }
        let hits = crate::chat_transport::search_groups(&identity, &targets, &query);
        Ok(hits.into_iter().filter(|(_, group)| !joined.contains(&group.id)).map(|(reported_by, group)| GroupSearchHit {
            owner_known: known.contains(&group.owner),
            reported_by,
            group_id: group.id,
            name: group.name,
            owner: group.owner,
            member_count: group.member_count,
        }).collect())
    }).await.map_err(|_| "群名搜索任务异常".to_owned())?
}

#[tauri::command]
pub fn v1_request_join_group(state: tauri::State<'_, AppState>, group_id: String, name: String, owner: String)
    -> Result<crate::storage::JoinRequest, String> {
    let self_id = state.identity.fingerprint();
    let now = unix_now()?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .queue_join_request(&self_id, &group_id, &name, &owner, now)
        .map_err(|_| "群主须为本机已确认联系人，且你尚未在该群中".to_owned())
}

#[derive(serde::Serialize)]
pub struct JoinRequests {
    pub incoming: Vec<crate::storage::JoinRequest>,
    pub outgoing: Vec<crate::storage::JoinRequest>,
}

#[tauri::command]
pub fn v1_join_requests(state: tauri::State<'_, AppState>, group_id: Option<String>) -> Result<JoinRequests, String> {
    let self_id = state.identity.fingerprint();
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    Ok(JoinRequests {
        incoming: store.list_join_requests(&self_id, group_id.as_deref()).map_err(|_| "无法读取入群申请".to_owned())?,
        outgoing: store.list_out_join_requests(&self_id).map_err(|_| "无法读取已提交申请".to_owned())?,
    })
}

#[tauri::command]
pub fn v1_resolve_join_request(state: tauri::State<'_, AppState>, id: String, accept: bool) -> Result<(), String> {
    let self_id = state.identity.fingerprint();
    let now = unix_now()?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let Some((group_id, applicant)) = store.resolve_join_request(&self_id, &id, accept)
        .map_err(|_| "无法更新入群申请".to_owned())? else {
        return Err("申请不存在或已处理".into());
    };
    if accept {
        if !store.add_group_member(&group_id, &self_id, &applicant, now).map_err(|_| "无法加入成员".to_owned())? {
            return Err("对方须仍是已确认联系人且不在群中".into());
        }
    } else {
        store.queue_join_reject(&self_id, &group_id, &applicant, now).map_err(|_| "无法通知申请人".to_owned())?;
    }
    Ok(())
}

#[tauri::command]
pub fn v1_remove_group_member(state: tauri::State<'_, AppState>, group_id: String, member: String) -> Result<(), String> {
    let actor = state.identity.fingerprint();
    let now = unix_now()?;
    let removed = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .remove_group_member(&group_id, &actor, &member, now).map_err(|_| "无法移除成员".to_owned())?;
    if removed { Ok(()) } else { Err("只有群主可以移除群内成员".into()) }
}

#[tauri::command]
pub fn v1_leave_group(state: tauri::State<'_, AppState>, group_id: String) -> Result<(), String> {
    let self_id = state.identity.fingerprint();
    let now = unix_now()?;
    let left = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .leave_group(&group_id, &self_id, now).map_err(|_| "无法退出群聊".to_owned())?;
    if left { Ok(()) } else { Err("群主不能退出群聊".into()) }
}

fn local_contact_address(state: &AppState) -> Option<String> {
    let port = state.probe_service.lock().ok().and_then(|guard| guard.as_ref().map(|service| service.port()))?;
    let ip = crate::diagnostics::local_ipv4_addresses().into_iter().next()?;
    Some(format!("{ip}:{port}"))
}

fn announce_status(identity: Arc<Identity>, store: Arc<Mutex<Store>>, peer: &str, address: String,
    kind: &'static str, request_id: Option<String>) {
    let peer = peer.to_owned();
    let Some(parsed) = crate::address::parse_manual_address(&address).ok() else { return };
    let announce = store.lock().ok().and_then(|store| store.get_profile().ok())
        .map(|profile| crate::probe::ContactAnnounce {
            nickname: profile.nickname,
            username: Some(profile.username).filter(|value| !value.is_empty()),
            kind: Some(kind.to_owned()),
            address: None,
            reason: None,
            request_id,
        });
    if let Some(announce) = announce {
        std::thread::spawn(move || { let _ = crate::probe::contact_exchange(&identity, parsed, &announce, &peer); });
    }
}

#[derive(serde::Serialize)]
pub struct ContactRequestView {
    #[serde(flatten)]
    request: crate::storage::ContactRequest,
    reason: Option<String>,
}

#[tauri::command]
pub fn v1_contact_requests(state: tauri::State<'_, AppState>, direction: String)
    -> Result<Vec<ContactRequestView>, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let requests = store.list_contact_requests(&direction).map_err(|_| "无法读取好友申请".to_owned())?;
    requests.into_iter().map(|request| {
        let reason = store.get_setting(&format!("contact_reason_{}", request.id)).map_err(|_| "无法读取验证信息".to_owned())?;
        Ok(ContactRequestView { request, reason })
    }).collect()
}

/// Poll a small rotating batch so an answer received while offline is not lost.
#[tauri::command]
pub async fn v1_sync_contact_requests(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    let store = Arc::clone(&state.store);
    let identity = Arc::clone(&state.identity);
    tauri::async_runtime::spawn_blocking(move || {
        let (requests, profile) = {
            let store = store.lock().map_err(|_| "本地存储不可用".to_owned())?;
            (store.list_contact_requests("out").map_err(|_| "无法读取好友申请".to_owned())?
                .into_iter().filter(|r| r.status == "pending").collect::<Vec<_>>(),
             store.get_profile().map_err(|_| "无法读取资料".to_owned())?)
        };
        if requests.is_empty() { return Ok(false); }
        let start = (unix_now()? as usize / 4 * 4) % requests.len();
        let mut message = crate::probe::ContactAnnounce {
            nickname: profile.nickname, username: Some(profile.username).filter(|s| !s.is_empty()),
            address: None, reason: None, kind: Some("status".into()), request_id: None,
        };
        let mut changed = false;
        for offset in 0..requests.len().min(4) {
            let request = &requests[(start + offset) % requests.len()];
            message.request_id = Some(request.id.clone());
            let Some(address) = request.address.as_deref().and_then(|a| crate::address::parse_manual_address(a).ok()) else { continue };
            let reply = crate::probe::contact_exchange(&identity, address, &message, &request.peer);
            let accept = match reply {
                Ok(crate::probe::ContactReply::Accepted) => true,
                Ok(crate::probe::ContactReply::Rejected) => false,
                _ => continue,
            };
            changed |= store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .resolve_contact_request(&request.id, accept, unix_now()?)
                .map_err(|_| "无法更新好友申请".to_owned())?.is_some();
        }
        Ok(changed)
    }).await.map_err(|_| "好友申请同步任务异常".to_owned())?
}

#[tauri::command]
pub fn v1_respond_contact_request(state: tauri::State<'_, AppState>, id: String, accept: bool) -> Result<(), String> {
    let now = unix_now()?;
    let request = {
        let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
        store.resolve_contact_request(&id, accept, now).map_err(|_| "无法处理申请".to_owned())?
    };
    if let Some(request) = request {
        if let Some(address) = request.address.clone() {
            let request_id = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
                .get_setting(&format!("contact_token_{}", request.id)).map_err(|_| "无法读取申请编号".to_owned())?;
            announce_status(Arc::clone(&state.identity), Arc::clone(&state.store), &request.peer, address,
                if accept { "accept" } else { "reject" },
                request_id);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn v1_withdraw_contact_request(state: tauri::State<'_, AppState>, peer: String) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .withdraw_contact_request(&peer).map_err(|_| "无法撤回申请".to_owned())
}

#[tauri::command]
pub fn v1_lan_visibility(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .lan_visible().map_err(|_| "无法读取可见性".to_owned())
}

#[tauri::command]
pub fn v1_set_lan_visibility(state: tauri::State<'_, AppState>, visible: bool) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .set_lan_visible(visible).map_err(|_| "无法保存可见性".to_owned())?;
    if let Ok(mut guard) = state.probe_service.lock() {
        if let Some(service) = guard.as_mut() { service.set_visible(visible); }
    }
    Ok(visible)
}

/// Withdraws one message inside the two-minute window.
#[tauri::command]
pub fn v1_recall_message(state: tauri::State<'_, AppState>, kind: String, id: String, group_id: Option<String>) -> Result<String, String> {
    let me = state.identity.fingerprint();
    let now = unix_now()?;
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    let result = match kind.as_str() {
        "self" => store.recall_self(&me, &id, now),
        "direct" => store.recall_direct(&me, &id, now),
        "group" => {
            let Some(group_id) = group_id else { return Err("缺少群标识".into()); };
            store.recall_group(&me, &group_id, &id, now)
        }
        _ => return Err("未知的消息类型".into()),
    }.map_err(|_| "无法撤回消息".to_owned())?;
    Ok(match result {
        crate::storage::RecallResult::Recalled { .. } => "recalled".into(),
        crate::storage::RecallResult::TooLate => "too_late".into(),
        crate::storage::RecallResult::NotYours => "not_yours".into(),
        crate::storage::RecallResult::Missing => "missing".into(),
        crate::storage::RecallResult::Already => "already".into(),
        crate::storage::RecallResult::NotMember => "not_member".into(),
    })
}

#[tauri::command]
pub fn v1_cancel_file_transfer(state: tauri::State<'_, AppState>, message_id: String) -> Result<bool, String> {
    let now = unix_now()?;
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .cancel_file(&message_id, now).map_err(|_| "无法取消文件".to_owned())
}

#[tauri::command]
pub fn v1_list_dissolved_groups(state: tauri::State<'_, AppState>)
    -> Result<Vec<crate::storage::DissolvedGroup>, String> {
    let me = state.identity.fingerprint();
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .list_dissolved_groups(&me).map_err(|_| "无法读取无效群".to_owned())
}

#[tauri::command]
pub fn v1_delete_group_history(state: tauri::State<'_, AppState>, group_id: String) -> Result<bool, String> {
    state.store.lock().map_err(|_| "本地存储不可用".to_owned())?
        .delete_group_history(&group_id).map_err(|_| "无法删除群记录".to_owned())
}

#[derive(serde::Serialize)]
pub struct NoticeSettings {
    pub mode: String,
    pub raise_window: bool,
    pub preview: bool,
    /// Direct-message alert behavior: `standard` (notification) or `raise`
    /// (restore the main window and open the conversation). Groups always use
    /// the standard notification path.
    pub dm_alert: String,
    /// Whether an incoming group invitation raises a notice. On by default so
    /// invitees learn about the invite without having to open Contacts.
    pub invite_notice: bool,
}

fn read_notice_settings(store: &crate::storage::Store) -> Result<NoticeSettings, String> {
    let mode = store.get_setting("notice_mode").map_err(|_| "无法读取提醒设置".to_owned())?
        .unwrap_or_else(|| "popup".into());
    let raise_window = store.get_setting("notice_raise_window").map_err(|_| "无法读取提醒设置".to_owned())?
        .as_deref() == Some("1");
    let preview = store.get_setting("notice_preview").map_err(|_| "无法读取提醒设置".to_owned())?
        .as_deref() != Some("0");
    let dm_alert = store.get_setting("notice_dm_alert").map_err(|_| "无法读取提醒设置".to_owned())?
        .unwrap_or_else(|| "standard".into());
    let invite_notice = store.get_setting("notice_invite").map_err(|_| "无法读取提醒设置".to_owned())?
        .as_deref() != Some("0");
    Ok(NoticeSettings { mode, raise_window, preview, dm_alert, invite_notice })
}

#[tauri::command]
pub fn v1_notice_settings(state: tauri::State<'_, AppState>) -> Result<NoticeSettings, String> {
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    read_notice_settings(&store)
}

#[tauri::command]
pub fn v1_set_notice_settings(
    state: tauri::State<'_, AppState>, mode: String, raise_window: bool, preview: bool, dm_alert: String,
    invite_notice: bool
) -> Result<NoticeSettings, String> {
    if !matches!(mode.as_str(), "popup" | "tray" | "off") { return Err("未知的提醒方式".into()); }
    if !matches!(dm_alert.as_str(), "standard" | "raise") { return Err("未知的私信提醒方式".into()); }
    let store = state.store.lock().map_err(|_| "本地存储不可用".to_owned())?;
    store.set_setting("notice_mode", Some(&mode)).map_err(|_| "无法保存提醒设置".to_owned())?;
    store.set_setting("notice_raise_window", Some(if raise_window { "1" } else { "0" })).map_err(|_| "无法保存提醒设置".to_owned())?;
    store.set_setting("notice_preview", Some(if preview { "1" } else { "0" })).map_err(|_| "无法保存提醒设置".to_owned())?;
    store.set_setting("notice_dm_alert", Some(&dm_alert)).map_err(|_| "无法保存提醒设置".to_owned())?;
    store.set_setting("notice_invite", Some(if invite_notice { "1" } else { "0" })).map_err(|_| "无法保存提醒设置".to_owned())?;
    read_notice_settings(&store)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn save_as_png_accepts_valid_png_and_absolute_path() {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend_from_slice(&[0; 16]);
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("out.png");
        assert!(validate_save_as_png(&bytes, &path).is_ok());
    }

    #[test]
    fn save_as_png_rejects_bad_bytes_and_paths() {
        let png = b"\x89PNG\r\n\x1a\nxxxx";
        assert!(validate_save_as_png(png, Path::new("relative.png")).is_err());
        assert!(validate_save_as_png(png, Path::new("C:/tmp/shot.jpg")).is_err());
        assert!(validate_save_as_png(b"not png", Path::new("C:/tmp/shot.png")).is_err());
        assert!(validate_save_as_png(&[], Path::new("C:/tmp/shot.png")).is_err());
    }

    #[test]
    fn save_as_png_writes_the_file_it_validated() {
        let dir = test_dir("save-as");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("nested/shot.png");
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend_from_slice(&[7; 32]);
        validate_save_as_png(&bytes, &target).unwrap();
        if let Some(parent) = target.parent() { std::fs::create_dir_all(parent).unwrap(); }
        std::fs::write(&target, &bytes).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), bytes);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn test_dir(label: &str) -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("state-tests")
            .join(format!("{label}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()))
    }

    #[test]
    fn failed_chat_start_does_not_leave_retry_running() {
        let state = AppState::initialize(&test_dir("retry-start-failure")).unwrap();
        let reservation = std::net::TcpListener::bind("0.0.0.0:0").unwrap();
        let port = reservation.local_addr().unwrap().port();
        assert!(state.start_listener(port, true).is_err());
        assert!(state.probe_service.lock().unwrap().is_none());
        assert!(state.retry_queue.lock().unwrap().is_none());
        drop(reservation);
        state.start_listener(port, true).unwrap();
        state.stop_listener().unwrap();
    }

    #[test]
    fn retry_follows_chat_listener_lifecycle() {
        use std::{net::TcpListener, thread, time::{Duration, Instant}};
        let alice = AppState::initialize(&test_dir("retry-lifecycle-alice")).unwrap();
        let bob = AppState::initialize(&test_dir("retry-lifecycle-bob")).unwrap();
        let alice_id = alice.identity.fingerprint();
        let bob_id = bob.identity.fingerprint();
        for (state, peer) in [(&alice, &bob_id), (&bob, &alice_id)] {
            let store = state.store.lock().unwrap();
            store.add_candidate(peer, "contact").unwrap();
            store.confirm_candidate(peer).unwrap();
        }
        let reservation_a = TcpListener::bind("127.0.0.1:0").unwrap();
        let reservation_b = TcpListener::bind("127.0.0.1:0").unwrap();
        let port_a = reservation_a.local_addr().unwrap().port();
        let port_b = reservation_b.local_addr().unwrap().port();
        drop((reservation_a, reservation_b));
        bob.start_listener(port_b, true).unwrap();
        let first = {
            let store = alice.store.lock().unwrap();
            store.set_contact_address(&bob_id, &format!("127.0.0.1:{port_b}")).unwrap();
            store.queue_direct(&alice_id, &bob_id, "first", 1).unwrap()
        };
        alice.start_listener(port_a, false).unwrap();
        thread::sleep(Duration::from_millis(700));
        assert!(alice.store.lock().unwrap().pending_direct_by_id(&bob_id, &first.id).unwrap().is_some());
        alice.stop_listener().unwrap();
        let mut first = Some(first);
        for round in 0..2 {
            let message = if round == 0 { first.take().unwrap() } else {
                // Queue only after a previously active retry worker has stopped.
                let message = alice.store.lock().unwrap().queue_direct(&alice_id, &bob_id, "second", 2).unwrap();
                thread::sleep(Duration::from_millis(700));
                assert!(alice.store.lock().unwrap().pending_direct_by_id(&bob_id, &message.id).unwrap().is_some());
                message
            };
            alice.start_listener(port_a, true).unwrap();
            let deadline = Instant::now() + Duration::from_secs(8);
            while alice.store.lock().unwrap().pending_direct_by_id(&bob_id, &message.id).unwrap().is_some() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(50));
            }
            assert!(alice.store.lock().unwrap().pending_direct_by_id(&bob_id, &message.id).unwrap().is_none());
            alice.stop_listener().unwrap();
            assert!(alice.retry_queue.lock().unwrap().is_none());
        }
        assert_eq!(bob.store.lock().unwrap().list_direct(&alice_id, 10, None).unwrap().len(), 2);
        bob.stop_listener().unwrap();
    }

    #[test]
    fn explicitly_started_chat_listener_receives_trusted_message() {
        use std::net::TcpStream;
        let alice = AppState::initialize(&test_dir("chat-alice")).unwrap();
        let bob = AppState::initialize(&test_dir("chat-bob")).unwrap();
        let alice_id = alice.identity.fingerprint();
        let bob_id = bob.identity.fingerprint();
        for (state, peer) in [(&alice, &bob_id), (&bob, &alice_id)] {
            let store = state.store.lock().unwrap();
            store.add_candidate(peer, "contact").unwrap();
            store.confirm_candidate(peer).unwrap();
        }
        bob.start_listener(0, true).unwrap();
        let port = bob.probe_service.lock().unwrap().as_ref().unwrap().port();
        bob.start_listener(port, true).unwrap();
        assert!(bob.start_listener(port, false).is_err());
        let message = alice.store.lock().unwrap().queue_direct(&alice_id, &bob_id, "app listener", 1).unwrap();
        let address = format!("127.0.0.1:{port}").parse().unwrap();
        crate::chat_transport::send_one(&alice.identity, &alice.store, &bob_id, address, &message.id).unwrap();
        assert_eq!(bob.store.lock().unwrap().list_direct(&alice_id, 10, None).unwrap()[0].body, "app listener");
        bob.stop_listener().unwrap();
        assert!(TcpStream::connect_timeout(&address, std::time::Duration::from_secs(1)).is_err());
    }

    #[test]
    fn contact_removed_frame_tombstones_sender_and_blocks_outbound() {
        let alice = AppState::initialize(&test_dir("removed-signal-alice")).unwrap();
        let bob = AppState::initialize(&test_dir("removed-signal-bob")).unwrap();
        let alice_id = alice.identity.fingerprint();
        let bob_id = bob.identity.fingerprint();
        for (state, peer) in [(&alice, &bob_id), (&bob, &alice_id)] {
            let store = state.store.lock().unwrap();
            store.add_candidate(peer, "contact").unwrap();
            store.confirm_candidate(peer).unwrap();
        }
        bob.start_listener(0, true).unwrap();
        let port = bob.probe_service.lock().unwrap().as_ref().unwrap().port();
        let address: std::net::SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
        alice.store.lock().unwrap().set_contact_address(&bob_id, &address.to_string()).unwrap();
        assert!(alice.store.lock().unwrap().remove_contact(&bob_id).unwrap());
        crate::chat_transport::send_contact_removed(
            &alice.identity, &bob_id, address, "rm-e2e", 1_700_000_000,
        ).unwrap();
        let bob_store = bob.store.lock().unwrap();
        assert_eq!(bob_store.peer_removed_at(&alice_id).unwrap(), Some(1_700_000_000));
        assert!(!bob_store.is_verified(&alice_id).unwrap());
        assert!(bob_store.queue_direct(&bob_id, &alice_id, "must be blocked", 2).is_err());
        drop(bob_store);
        bob.stop_listener().unwrap();
    }

    #[test]
    fn first_start_creates_identity_and_db_then_reloads_same_identity() {
        let dir = test_dir("first");
        let fingerprint = AppState::initialize(&dir).unwrap().identity.fingerprint();
        assert!(dir.join("identity.bin").exists());
        assert!(dir.join("qbird.sqlite3").exists());
        assert_eq!(AppState::initialize(&dir).unwrap().identity.fingerprint(), fingerprint);
    }

    #[test]
    fn missing_identity_with_existing_database_does_not_create_new_identity() {
        let dir = test_dir("missing");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("qbird.sqlite3"), b"existing database").unwrap();
        assert!(AppState::initialize(&dir).is_err());
        assert!(!dir.join("identity.bin").exists());
        assert_eq!(fs::read(dir.join("qbird.sqlite3")).unwrap(), b"existing database");
    }

    #[test]
    fn confirmation_requires_observed_matching_peer_and_survives_restart() {
        let dir = test_dir("confirm");
        let state = AppState::initialize(&dir).unwrap();
        let peer = "a".repeat(64);
        assert!(state.confirm_observed(&peer, &peer, "Alice").is_err());
        *state.last_outbound_fingerprint.lock().unwrap() = Some(peer.clone());
        assert!(state.confirm_observed(&peer, &"b".repeat(64), "Alice").is_err());
        assert!(state.confirm_observed(&peer, &peer, " ").is_err());
        let own = state.identity.fingerprint();
        *state.last_outbound_fingerprint.lock().unwrap() = Some(own.clone());
        assert!(state.confirm_observed(&own, &own, "Me").is_err());
        *state.last_outbound_fingerprint.lock().unwrap() = Some(peer.clone());
        assert!(state.confirm_observed(&peer, &peer, "Alice").is_ok());
        assert!(state.confirm_observed(&peer, &peer, "Different name").is_ok());
        drop(state);
        let reopened = AppState::initialize(&dir).unwrap();
        let store = reopened.store.lock().unwrap();
        assert!(store.is_verified(&peer).unwrap());
        assert_eq!(store.list_contacts().unwrap()[0].display_name, "Alice");
    }

    #[test]
    fn probe_requires_separate_confirmation_on_both_sides() {
        use std::{thread, time::{Duration, Instant}};
        let alice = AppState::initialize(&test_dir("alice")).unwrap();
        let bob = AppState::initialize(&test_dir("bob")).unwrap();
        let service = ProbeService::start(Arc::clone(&bob.identity), 0).unwrap();
        let port = service.port();
        *bob.probe_service.lock().unwrap() = Some(service);
        let bob_key = crate::probe::connect(&alice.identity, format!("127.0.0.1:{port}").parse().unwrap()).unwrap();
        assert_eq!(bob_key, bob.identity.fingerprint());
        *alice.last_outbound_fingerprint.lock().unwrap() = Some(bob_key.clone());
        let alice_key = alice.identity.fingerprint();
        let deadline = Instant::now() + Duration::from_secs(3);
        while bob.probe_service.lock().unwrap().as_ref().unwrap().requests().unwrap().is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(!alice.store.lock().unwrap().is_verified(&bob_key).unwrap());
        assert!(!bob.store.lock().unwrap().is_verified(&alice_key).unwrap());
        alice.confirm_observed(&bob_key, &bob_key, "Bob").unwrap();
        assert!(!bob.store.lock().unwrap().is_verified(&alice_key).unwrap());
        bob.confirm_observed(&alice_key, &alice_key, "Alice").unwrap();
        assert!(alice.store.lock().unwrap().is_verified(&bob_key).unwrap());
        assert!(bob.store.lock().unwrap().is_verified(&alice_key).unwrap());
        drop(bob.probe_service.lock().unwrap().take());
        assert!(bob.confirm_observed(&alice_key, &alice_key, "Alice").is_err());
    }

    #[test]
    fn wait_until_stops_on_success_and_gives_up_after_the_budget() {
        assert!(wait_until(|| true, 5));
        let mut calls = 0;
        assert!(!wait_until(|| { calls += 1; false }, 3));
        assert_eq!(calls, 3);
        let mut flips = 0;
        assert!(wait_until(|| { flips += 1; flips >= 2 }, 5));
    }

    #[test]
    fn served_capture_matches_only_the_pending_id() {
        let shot = crate::capture::ScreenCapture {
            encoded: vec![1, 2, 3],
            mime: "image/png",
            width: 2,
            height: 3,
            origin_x: -10,
            origin_y: -20,
            dpi_scale: 1.5,
        };
        let pending = PendingCapture { id: 7, shot };
        assert!(served_bytes(None, 7).is_none());
        assert!(served_bytes(Some(&pending), 6).is_none());
        let (mime, bytes) = served_bytes(Some(&pending), 7).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(bytes, vec![1, 2, 3]);
    }

    #[test]
    fn identity_mismatch_only_when_recorded_differs() {
        // Fresh install: nothing recorded yet -> must never flag a mismatch.
        assert!(!identity_mismatch("current-fp", None));
        // Restored data whose recorded key matches the loaded key -> healthy.
        assert!(!identity_mismatch("same-fp", Some("same-fp")));
        // Portable folder copied to a new machine: DPAPI-bound key changed while
        // the recorded fingerprint stayed -> this is the device-change signal.
        assert!(identity_mismatch("new-fp", Some("old-fp")));
    }
}
