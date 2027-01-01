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

/// Whether an incoming event may skip the local membership re-check.
///
/// `create` and a `member_add` carrying a task snapshot both bootstrap a task
/// on a replica that has no roster yet — the recipient is defined by the
/// payload, not by local state. This mirrors `task_sync::validate`'s
/// `carries_snapshot` decision, so the two layers cannot disagree again.
fn bypasses_membership_check(event: &crate::task_store::TaskEvent) -> bool {
    if event.op == "create" {
        return true;
    }
    if event.op != "member_add" {
        return false;
    }
    let payload: serde_json::Value =
        serde_json::from_str(&event.payload).unwrap_or(serde_json::Value::Null);
    payload.get("_task").is_some_and(|v| !v.is_null())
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
    // Authenticity: the P2P transport already authenticated `from_peer` with a
    // pinned certificate fingerprint (mutual TLS). An event is only accepted
    // when it claims to come from that very identity, so a member cannot act
    // as the initiator or as another peer just by writing their fingerprint
    // into the event.
    if !actor_matches_peer(&event, from_peer) {
        return false;
    }
    // Only the task's members receive this event; re-check on receipt so a
    // removed peer's stale routing cannot inject data. Bootstrap events
    // (`create`, or `member_add` with a task snapshot) are exempt only while
    // the task does not exist locally yet: on an existing task they would be
    // a way to splice a new roster into a live task.
    let bootstrap = {
        let Ok(guard) = store.lock() else { return false };
        let known = guard.get(&event.task_id).ok().flatten().is_some();
        !known && bypasses_membership_check(&event)
    };
    if !bootstrap {
        let is_member = {
            let Ok(guard) = store.lock() else { return false };
            guard.members(&event.task_id).map(|members| {
                members.iter().any(|m| m.fingerprint == from_peer)
            }).unwrap_or(false)
        };
        if !is_member { return false; }
    }

    let validator = crate::task_sync::SyncValidator {
        // `signature` is a required marker for permission ops; authenticating
        // the actor is done by binding it to the TLS-authenticated peer above.
        verify_signature: |actor, sig| actor == from_peer && !sig.is_empty(),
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

/// Admission check for a received task event: the claimed actor must be the
/// peer the transport authenticated on this connection.
fn actor_matches_peer(event: &crate::task_store::TaskEvent, from_peer: &str) -> bool {
    !from_peer.is_empty() && event.actor_fingerprint == from_peer
}

/// Pull the human-readable comment body out of a `comment_add` payload.
/// The wire payload is `{"_kind":"comment","_data":{...,"body":"..."}}`;
/// showing the raw JSON string in a notification leaked code to users.
fn comment_body_preview(payload: &str) -> String {
    let body = serde_json::from_str::<serde_json::Value>(payload)
        .ok()
        .and_then(|value| value.get("_data").and_then(|data| data.get("body"))
            .and_then(|body| body.as_str()).map(str::to_owned))
        .unwrap_or_default();
    if body.trim().is_empty() {
        "评论".to_owned()
    } else {
        crate::notice::preview(&body)
    }
}

fn raise_notice(event: &crate::task_store::TaskEvent) {
    let Some(app) = APP.get() else { return };
    let Some(store) = store_handle() else { return };
    let title = {
        let Ok(guard) = store.lock() else { return };
        guard.get(&event.task_id).ok().flatten().map(|t| t.title).unwrap_or_default()
    };
    let preview = match event.op.as_str() {
        "comment_add" => format!("新评论：{}", comment_body_preview(&event.payload)),
        "advance" | "regress" | "done" | "terminate" | "restart" => {
            format!("状态更新：{}", if event.reason.is_empty() { "任务变更" } else { &event.reason })
        }
        "member_add" => "你被加入任务".to_owned(),
        "comment_delete" => "评论已删除".to_owned(),
        "delete" => format!("任务已删除：{}", if event.reason.is_empty() { "发起人操作" } else { &event.reason }),
        "restore" => "任务已恢复".to_owned(),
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

    fn event(op: &str, payload: &str) -> crate::task_store::TaskEvent {
        crate::task_store::TaskEvent {
            id: "e1".into(),
            task_id: "t1".into(),
            lamport: 1,
            actor_fingerprint: "owner".into(),
            op: op.into(),
            payload: payload.into(),
            reason: String::new(),
            before: String::new(),
            after: String::new(),
            signature: "signed".into(),
            created_at: 0,
        }
    }

    #[test]
    fn create_always_bypasses_membership_check() {
        assert!(bypasses_membership_check(&event("create", "{}")));
    }

    #[test]
    fn member_add_with_task_snapshot_bypasses_membership_check() {
        // Regression: a newly added peer has no local roster, so this must be
        // exempt or the bootstrap event is dropped and they never see the task.
        let payload = r#"{"_kind":"member_add","_data":"new-peer","_task":{"id":"t1"}}"#;
        assert!(bypasses_membership_check(&event("member_add", payload)));
    }

    #[test]
    fn member_add_without_snapshot_still_requires_membership() {
        let payload = r#"{"_kind":"member_add","_data":"new-peer"}"#;
        assert!(!bypasses_membership_check(&event("member_add", payload)));
    }

    #[test]
    fn ordinary_ops_still_require_membership() {
        assert!(!bypasses_membership_check(&event("comment_add", "{}")));
        assert!(!bypasses_membership_check(&event("member_remove", "{}")));
    }

    #[test]
    fn null_task_snapshot_does_not_bypass_membership() {
        let payload = r#"{"_kind":"member_add","_data":"new-peer","_task":null}"#;
        assert!(!bypasses_membership_check(&event("member_add", payload)));
    }

    #[test]
    fn actor_must_match_the_authenticated_peer() {
        let owner = event("update", "{}");
        assert!(actor_matches_peer(&owner, "owner"));
        // Impersonating another fingerprint over our own connection fails.
        assert!(!actor_matches_peer(&owner, "someone-else"));
        assert!(!actor_matches_peer(&owner, ""));
        let mut empty = owner.clone();
        empty.actor_fingerprint.clear();
        assert!(!actor_matches_peer(&empty, ""));
        assert!(!actor_matches_peer(&empty, "owner"));
    }

    #[test]
    fn comment_preview_extracts_body_not_raw_json() {
        // Regression: the notification must show the comment text, never the
        // serialized `{"_data":{...}}` event payload.
        let payload = r#"{"_kind":"comment","_data":{"id":"c1","body":"新版本已发布，请查看"}}"#;
        assert_eq!(comment_body_preview(payload), "新版本已发布，请查看");
    }

    #[test]
    fn comment_preview_falls_back_for_invalid_or_empty_payload() {
        assert_eq!(comment_body_preview("not json"), "评论");
        assert_eq!(comment_body_preview(r#"{"_data":{"body":"   "}}"#), "评论");
        assert_eq!(comment_body_preview(r#"{}"#), "评论");
    }
}
