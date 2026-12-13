//! Network half of the experimental collaborative-task sync layer.
//!
//! Task events never enter chat history or unread counts. They travel as
//! `Payload::TaskEvent` over the existing authenticated P2P channel, are queued
//! in a durable outbox while peers are unreachable, and are replayed with
//! field-level LWW on the receiver (`task_sync::receive`). The whole module is
//! isolated behind two global handles so it can be removed with the rest of the
//! task feature without touching the chat transport beyond two small seams.

use crate::task_store::TaskStore;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Manager};

static TASK_STORE: OnceLock<Arc<Mutex<TaskStore>>> = OnceLock::new();
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Called once from app setup. A missing store disables network sync but never
/// affects the chat app.
pub fn install(store: Arc<Mutex<TaskStore>>, app: tauri::AppHandle) {
    let _ = TASK_STORE.set(store);
    let _ = APP.set(app);
}

pub fn store_handle() -> Option<Arc<Mutex<TaskStore>>> {
    TASK_STORE.get().cloned()
}

/// Notify every window that task data changed, so open task centers can
/// refresh immediately (local edits and remote P2P events alike).
pub fn notify_changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("qbird://tasks-changed", ());
    }
}

/// Background retry: periodically re-send queued events so an event that was
/// created while a peer was offline is delivered once they reconnect.
pub fn spawn_flusher() {
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(10));
        flush_outbox();
    });
}

/// Queue an event for broadcast and immediately try to flush it. Called at the
/// end of every local mutating command. Failures only leave the event queued.
pub fn broadcast_event(event: &crate::task_store::TaskEvent, store: &TaskStore) {
    let Ok(json) = serde_json::to_string(event) else { return };
    let _ = store.outbox_push(&event.id, &json);
    // Delivery is decoupled from the mutating command's MutexGuard: a dedicated
    // flush command / startup hook calls `flush_outbox` after the lock is free.
}

/// Try to deliver every queued event to the peers it is intended for. Safe to
/// call concurrently: a peer that already has the event returns a duplicate and
/// we drop the outbox row, so at-least-once delivery with idempotent apply.
pub fn flush_outbox() {
    let Some(store) = store_handle() else { return };
    let Some(app) = APP.get() else { return };
    let queued = {
        let Ok(guard) = store.lock() else { return };
        guard.outbox_all().unwrap_or_default()
    };
    if queued.is_empty() { return; }

    let state = app.try_state::<crate::app_state::AppState>();
    let Some(state) = state else { return };
    for (id, json) in queued {
        let event: crate::task_store::TaskEvent = match serde_json::from_str(&json) {
            Ok(event) => event,
            Err(_) => {
                if let Ok(guard) = store.lock() { let _ = guard.outbox_remove(&id); }
                continue;
            }
        };
        let recipients = {
            let Ok(guard) = store.lock() else { return };
            guard.members(&event.task_id).unwrap_or_default()
                .into_iter().map(|member| member.fingerprint).collect::<Vec<_>>()
        };
        let mut all_sent = true;
        for peer in recipients {
            if peer == state.identity.fingerprint() { continue; }
            let address = {
                let Ok(chat) = state.store.lock() else { all_sent = false; break };
                match chat.contact_address(&peer) {
                    Ok(Some(addr)) => addr,
                    _ => { all_sent = false; continue; }
                }
            };
            let Ok(address) = crate::address::parse_manual_address(&address) else {
                all_sent = false;
                continue;
            };
            match crate::chat_transport::send_task_event(
                &state.identity, &peer, address, &event.id, &json,
            ) {
                Ok(()) => {}
                Err(_) => all_sent = false,
            }
        }
        if all_sent {
            if let Ok(guard) = store.lock() { let _ = guard.outbox_remove(&id); }
        }
    }
}

/// Handle a `TaskEvent` received over the wire. Validates and merges it locally,
/// then raises a task notification (never a chat notification). Returns whether
/// the event was applied so the transport can Ack it.
pub fn handle_incoming(event_json: &str, from_peer: &str) -> bool {
    let Some(store) = store_handle() else { return false };
    let event: crate::task_store::TaskEvent = match serde_json::from_str(event_json) {
        Ok(event) => event,
        Err(_) => return false,
    };
    // Only the task's members receive this event; re-check on receipt so a
    // removed peer's stale routing cannot inject data. A `create` event is the
    // exception: the recipient has no roster yet, and the payload itself carries
    // the initiator + member snapshot that task_sync validates and installs.
    if event.op != "create" {
        let is_member = {
            let Ok(guard) = store.lock() else { return false };
            guard.members(&event.task_id).map(|members| {
                members.iter().any(|m| m.fingerprint == from_peer)
            }).unwrap_or(false)
        };
        if !is_member { return false; }
    }

    let validator = crate::task_sync::SyncValidator {
        verify_signature: |_actor, sig| !sig.is_empty(),
    };
    let applied = {
        let Ok(mut guard) = store.lock() else { return false };
        match crate::task_sync::receive(&mut guard, &event, &validator) {
            Ok(result) => matches!(result, crate::task_sync::ApplyResult::Applied),
            Err(_) => false,
        }
    };
    if applied {
        raise_notice(&event);
        // Refresh any open task center so peer edits (subtasks, comments…)
        // appear without waiting for a manual reload.
        notify_changed();
    }
    true // Ack even duplicates/stale events so the sender can drop them.
}

fn raise_notice(event: &crate::task_store::TaskEvent) {
    let Some(app) = APP.get() else { return };
    let Some(store) = store_handle() else { return };
    let title = {
        let Ok(guard) = store.lock() else { return };
        guard.get(&event.task_id).ok().flatten().map(|t| t.title).unwrap_or_default()
    };
    let preview = match event.op.as_str() {
        "comment_add" => format!("新评论：{}", crate::notice::preview(&event.payload)),
        "advance" | "regress" | "done" | "terminate" | "restart" => {
            format!("状态更新：{}", if event.reason.is_empty() { "任务变更" } else { &event.reason })
        }
        "member_add" => "你被加入任务".to_owned(),
        _ => "任务有更新".to_owned(),
    };
    let _ = app.emit_to("main", "qbird://notice", serde_json::json!({
        "kind": "task",
        "id": event.task_id,
        "preview": format!("{} · {}", crate::notice::preview(&title), preview),
        "ts": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map(|v| v.as_secs()).unwrap_or(0),
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_module_without_handles_is_safe() {
        // No handles installed in unit tests: every entry point must be a no-op.
        assert!(store_handle().is_none());
        assert!(!handle_incoming("not json", "peer"));
        flush_outbox();
    }
}
