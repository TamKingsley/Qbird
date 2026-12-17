//! Tauri command layer for the experimental collaborative task feature.
//!
//! Mirrors `notes.rs`: talks only to `task_store::TaskStore`, never to the chat
//! `Store` or `notes.db`. A corrupt tasks.db disables only this feature.

use crate::task_store::{
    ActivityDay, NewEvent, NewTask, Task, TaskEvent, TaskMember, TaskRole, TaskStore,
};
use serde::Deserialize;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// Managed state. `None` means tasks.db could not be opened.
pub struct TaskState(pub Option<Arc<Mutex<TaskStore>>>);

fn store<'a>(
    state: &'a tauri::State<'_, TaskState>,
) -> Result<std::sync::MutexGuard<'a, TaskStore>, String> {
    let inner = state.0.as_ref().ok_or_else(|| "任务存储不可用".to_owned())?;
    inner.lock().map_err(|_| "任务存储不可用".to_owned())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskInput {
    pub title: String,
    pub body: Option<String>,
    pub group: Option<String>,
    pub owner_fingerprint: String,
    pub due_at: Option<i64>,
    pub due_reminders: Option<Vec<crate::task_store::DueReminder>>,
    pub remind_at: Option<i64>,
    pub source_refs: Option<Vec<crate::task_store::SourceRef>>,
    pub members: Option<Vec<MemberInput>>,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberInput {
    pub fingerprint: String,
    pub role: String,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskInput {
    pub title: Option<String>,
    pub body: Option<String>,
    pub group: Option<String>,
    pub status: Option<String>,
    pub due_at: Option<i64>,
    pub clear_due_at: Option<bool>,
    pub remind_at: Option<i64>,
    pub clear_remind_at: Option<bool>,
    pub source_refs: Option<Vec<crate::task_store::SourceRef>>,
    pub reason: Option<String>,
}

#[tauri::command]
pub fn v1_tasks_list(state: tauri::State<'_, TaskState>) -> Result<Vec<Task>, String> {
    store(&state)?.list()
}

/// Read-only tombstones for the "已删除" filter. Members keep a local backup
/// with the full event history; no mutations are possible from this view.
#[tauri::command]
pub fn v1_tasks_deleted(state: tauri::State<'_, TaskState>) -> Result<Vec<Task>, String> {
    store(&state)?.list_deleted()
}

#[tauri::command]
pub fn v1_tasks_mine(
    state: tauri::State<'_, TaskState>,
    fingerprint: String,
) -> Result<Vec<Task>, String> {
    store(&state)?.list_for(&fingerprint)
}

#[tauri::command]
pub fn v1_tasks_get(state: tauri::State<'_, TaskState>, id: String) -> Result<Option<Task>, String> {
    store(&state)?.get(&id)
}

#[tauri::command]
pub fn v1_tasks_create(
    state: tauri::State<'_, TaskState>,
    input: CreateTaskInput,
) -> Result<Task, String> {
    let mut s = store(&state)?;
    let task = s.create(&NewTask {
        title: input.title,
        body: input.body,
        group: input.group,
        owner_fingerprint: input.owner_fingerprint.clone(),
        due_at: input.due_at,
        due_reminders: input.due_reminders.unwrap_or_default(),
        remind_at: input.remind_at,
        source_refs: input.source_refs.unwrap_or_default(),
    })?;
    // Add selected members (creator is already the initiator via `create`).
    if let Some(members) = input.members {
        for member in members {
            if member.fingerprint == input.owner_fingerprint {
                continue;
            }
            let role = TaskRole::parse(&member.role).unwrap_or(TaskRole::Executor);
            s.add_member(&task.id, &member.fingerprint, role)?;
        }
    }
    let members_payload: Vec<serde_json::Value> = s.members(&task.id).unwrap_or_default()
        .iter().map(|m| serde_json::json!({ "fingerprint": m.fingerprint, "role": m.role })).collect();
    let payload = serde_json::json!({
        "_kind": "task",
        "_data": task.clone(),
        "_members": members_payload,
    }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: task.id.clone(),
        actor_fingerprint: input.owner_fingerprint,
        op: "create".into(),
        payload,
        reason: input.reason,
        before: None,
        after: Some(task.title.clone()),
        signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(task)
}

#[tauri::command]
pub fn v1_tasks_update(
    state: tauri::State<'_, TaskState>,
    id: String,
    actor: String,
    input: UpdateTaskInput,
) -> Result<Task, String> {
    let mut s = store(&state)?;
    let before = s.get(&id)?;
    let reason = input.reason.clone();
    let patch = crate::task_store::TaskPatch {
        title: input.title,
        body: input.body,
        group: input.group,
        status: input.status,
        due_at: input.due_at,
        clear_due_at: input.clear_due_at.unwrap_or(false),
        due_reminders: None,
        remind_at: input.remind_at,
        clear_remind_at: input.clear_remind_at.unwrap_or(false),
    };
    // The event payload must carry the actual field values plus per-field stamps
    // so peers can replay the change with field-level LWW.
    let mut fields = serde_json::Map::new();
    if let Some(v) = &patch.title { fields.insert("title".into(), serde_json::json!(v)); }
    if let Some(v) = &patch.body { fields.insert("body".into(), serde_json::json!(v)); }
    if let Some(v) = &patch.group { fields.insert("group".into(), serde_json::json!(v)); }
    if let Some(v) = &patch.status { fields.insert("status".into(), serde_json::json!(v)); }
    // Source refs are stored separately from the normal patch fields.
    if let Some(refs) = input.source_refs.as_ref() {
        s.set_source_refs(&id, refs)?;
    }
    let task = s.update(&id, &patch, &actor)?;
    let mut payload = serde_json::Value::Object(fields);
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("_fieldLamports".into(), serde_json::to_value(&task.field_lamports).unwrap_or_default());
    }
    let event = s.append_event(&NewEvent {
        task_id: id.clone(),
        actor_fingerprint: actor.clone(),
        op: "update".into(),
        payload: payload.to_string(),
        reason,
        before: before.map(|t| t.title),
        after: Some(task.title.clone()),
        signature: None,
    })?;
    crate::task_sync_net::broadcast_event(&event, &s);
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(task)
}

#[tauri::command]
pub fn v1_tasks_delete(
    state: tauri::State<'_, TaskState>,
    id: String,
    actor: String,
    reason: Option<String>,
) -> Result<(), String> {
    let reason = reason.unwrap_or_default().trim().to_owned();
    let mut s = store(&state)?;
    // Only the initiator may delete. Assigned/started tasks must carry a reason.
    s.assert_can_delete(&id, &actor, Some(&reason))?;
    let deleted_at = crate::task_store::now_secs();
    let payload = serde_json::json!({
        "_kind": "delete",
        "_data": {
            "id": id,
            "deletedBy": actor,
            "deleteReason": reason,
            "deletedAt": deleted_at,
        },
    })
    .to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: id.clone(),
        actor_fingerprint: actor.clone(),
        op: "delete".into(),
        payload,
        reason: Some(reason.clone()),
        before: None,
        after: None,
        signature: Some("owner-signed".into()),
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    s.soft_delete(&id, &actor, &reason)?;
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(())
}

/// Initiator-only restore from the "已删除" filter. Replicates a `restore`
/// event so every member's tombstone clears together.
#[tauri::command]
pub fn v1_tasks_restore(
    state: tauri::State<'_, TaskState>,
    id: String,
    actor: String,
) -> Result<Task, String> {
    let mut s = store(&state)?;
    let task = s.get(&id)?.ok_or_else(|| "任务不存在".to_owned())?;
    if task.deleted_at.is_none() {
        return Err("任务未被删除".to_owned());
    }
    if s.role_of(&id, &actor)?.as_deref() != Some("initiator") {
        return Err("只有发起人可以恢复任务".to_owned());
    }
    let payload = serde_json::json!({
        "_kind": "restore",
        "_data": { "id": id },
    })
    .to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: id.clone(),
        actor_fingerprint: actor.clone(),
        op: "restore".into(),
        payload,
        reason: None,
        before: None,
        after: None,
        signature: Some("owner-signed".into()),
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    let task = s.restore_task(&id, &actor)?;
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(task)
}

#[tauri::command]
pub fn v1_tasks_members(
    state: tauri::State<'_, TaskState>,
    id: String,
) -> Result<Vec<TaskMember>, String> {
    store(&state)?.members(&id)
}

#[tauri::command]
pub fn v1_tasks_role(
    state: tauri::State<'_, TaskState>,
    id: String,
    fingerprint: String,
) -> Result<Option<String>, String> {
    store(&state)?.role_of(&id, &fingerprint)
}

#[tauri::command]
pub fn v1_tasks_add_member(
    state: tauri::State<'_, TaskState>,
    id: String,
    actor: String,
    fingerprint: String,
    role: String,
    signature: Option<String>,
) -> Result<(), String> {
    let mut s = store(&state)?;
    let parsed = TaskRole::parse(&role).unwrap_or(TaskRole::Executor);
    s.add_member(&id, &fingerprint, parsed)?;
    // Carry a task snapshot so a newly added peer materialises the task even if
    // they never saw the original create event.
    let snapshot = s.get(&id).ok().flatten();
    // Carry the FULL roster, not just the newly added fingerprint. A peer that
    // receives this event may never have seen the original `create`; without
    // the full roster their local member table would contain only themselves,
    // which (a) hides every other member and (b) makes `handle_incoming`
    // reject later events from the creator (comments, replies, status…).
    let members_payload: Vec<serde_json::Value> = s.members(&id).unwrap_or_default()
        .iter()
        .map(|m| serde_json::json!({ "fingerprint": m.fingerprint, "role": m.role }))
        .collect();
    let payload = serde_json::json!({
        "_kind": "member_add", "_data": fingerprint, "_role": role,
        "_task": snapshot, "_members": members_payload,
    }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: id,
        actor_fingerprint: actor,
        op: "member_add".into(),
        payload,
        reason: None,
        before: None,
        after: Some(role.clone()),
        signature: signature.or_else(|| Some("owner-signed".into())),
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(())
}

#[tauri::command]
pub fn v1_tasks_remove_member(
    state: tauri::State<'_, TaskState>,
    id: String,
    actor: String,
    fingerprint: String,
    signature: Option<String>,
) -> Result<(), String> {
    let mut s = store(&state)?;
    s.remove_member(&id, &fingerprint)?;
    let payload = serde_json::json!({
        "_kind": "member_remove", "_data": fingerprint,
    }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: id,
        actor_fingerprint: actor,
        op: "member_remove".into(),
        payload,
        reason: None,
        before: None,
        after: None,
        signature: signature.or_else(|| Some("owner-signed".into())),
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(())
}

#[tauri::command]
pub fn v1_tasks_events(
    state: tauri::State<'_, TaskState>,
    id: String,
) -> Result<Vec<TaskEvent>, String> {
    store(&state)?.events(&id)
}

/// Daily activity counts from the task event log, for the board heatmap.
#[tauri::command]
pub fn v1_tasks_activity_by_day(
    state: tauri::State<'_, TaskState>,
    days: i64,
) -> Result<Vec<ActivityDay>, String> {
    store(&state)?.activity_by_day(days)
}

/// Receives a replicated task event from a peer. Validation (idempotency,
/// permission-signature checks, LWW replay) lives in `task_sync` and is fully
/// unit-tested there. The trusted local-network build accepts a non-empty
/// signature; a future release can swap in real identity-key verification by
/// changing only the validator closure.
#[tauri::command]
pub fn v1_tasks_receive_event(
    state: tauri::State<'_, TaskState>,
    event: TaskEvent,
) -> Result<String, String> {
    use crate::task_sync::{self, SyncValidator};
    let mut s = store(&state)?;
    let validator = SyncValidator {
        verify_signature: |_actor: &str, sig: &str| !sig.is_empty(),
    };
    let result = task_sync::receive(&mut *s, &event, &validator)?;
    drop(s);
    // A remote change just landed; refresh any open task center.
    crate::task_sync_net::notify_changed();
    Ok(format!("{result:?}"))
}

/// Opens (or focuses) the standalone task-center window. Async because window
/// creation blocks on the webview-ready event delivered by the main thread.
#[tauri::command]
pub async fn v1_tasks_open_window(
    app: tauri::AppHandle,
    task_id: Option<String>,
) -> Result<(), String> {
    const LABEL: &str = "tasks";
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(id) = task_id {
            let _ = app.emit_to(LABEL, "qbird://tasks-select", serde_json::json!({ "id": id }));
        }
        return Ok(());
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|error| error.to_string())?;
    let url = match &task_id {
        Some(id) => format!("tasks.html?id={id}"),
        None => "tasks.html".to_owned(),
    };
    const SIZE_KEY: &str = "ui_win_tasks";
    const DEF_W: f64 = 1120.0;
    const DEF_H: f64 = 760.0;
    const MIN_W: f64 = 820.0;
    const MIN_H: f64 = 560.0;
    let (saved_w, saved_h) = crate::app_state::saved_window_size(&app, SIZE_KEY)
        .unwrap_or((DEF_W, DEF_H));
    // Remembered size, clamped so a low-resolution screen is never fully covered.
    let (win_w, win_h) = crate::app_state::fit_window_to_work_area(
        &app, saved_w, saved_h, MIN_W, MIN_H,
    );
    let mut builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App(url.into()))
        .title("任务")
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
        crate::log_error!("创建任务窗口失败: {error}");
        error.to_string()
    })?;
    // Persist the size whenever the user resizes the window, so the next open
    // restores their preferred dimensions.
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

// ---- Comments (FR5) -------------------------------------------------------

#[tauri::command]
pub fn v1_tasks_comment_add(
    state: tauri::State<'_, TaskState>,
    task_id: String,
    author: String,
    body: String,
    scope: Option<String>,
    parent_id: Option<String>,
    source_refs: Option<Vec<crate::task_store::SourceRef>>,
) -> Result<crate::task_store::TaskComment, String> {
    let mut s = store(&state)?;
    let comment = s.add_comment(&crate::task_store::NewComment {
        task_id: task_id.clone(),
        author_fingerprint: author.clone(),
        body,
        scope,
        parent_id,
        source_refs: source_refs.unwrap_or_default(),
    })?;
    let payload = serde_json::json!({
        "_kind": "comment",
        "_data": comment.clone(),
    }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id,
        actor_fingerprint: author,
        op: "comment_add".into(),
        payload,
        reason: None, before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(comment)
}

#[tauri::command]
pub fn v1_tasks_comments(
    state: tauri::State<'_, TaskState>,
    task_id: String,
    fingerprint: String,
) -> Result<Vec<crate::task_store::TaskComment>, String> {
    store(&state)?.comments_for(&task_id, &fingerprint)
}

#[tauri::command]
pub fn v1_tasks_comment_edit(
    state: tauri::State<'_, TaskState>,
    id: String,
    actor: String,
    body: String,
) -> Result<crate::task_store::TaskComment, String> {
    let mut s = store(&state)?;
    let comment = s.edit_comment(&id, &actor, &body)?;
    let payload = serde_json::json!({ "_kind": "comment", "_data": comment.clone() }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: comment.task_id.clone(),
        actor_fingerprint: actor,
        op: "comment_edit".into(),
        payload,
        reason: None, before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(comment)
}

#[tauri::command]
pub fn v1_tasks_comment_delete(
    state: tauri::State<'_, TaskState>,
    id: String,
    actor: String,
    reason: Option<String>,
) -> Result<crate::task_store::TaskComment, String> {
    let reason = reason.unwrap_or_default().trim().to_owned();
    let mut s = store(&state)?;
    let comment = s.soft_delete_comment(&id, &actor, &reason)?;
    let payload = serde_json::json!({
        "_kind": "comment_delete",
        "_data": {
            "id": comment.id,
            "taskId": comment.task_id,
            "authorFingerprint": comment.author_fingerprint,
            "deletedBy": comment.deleted_by,
            "deleteReason": comment.delete_reason,
            "deletedAt": comment.deleted_at,
            "lamport": comment.lamport,
        }
    }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: comment.task_id.clone(),
        actor_fingerprint: actor,
        op: "comment_delete".into(),
        payload,
        reason: Some(reason), before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(comment)
}

// ---- Subtasks (FR11) ------------------------------------------------------

#[tauri::command]
pub fn v1_tasks_subtask_add(
    state: tauri::State<'_, TaskState>,
    task_id: String,
    title: String,
    body: Option<String>,
    source_refs: Option<Vec<crate::task_store::SourceRef>>,
    assignee: String,
    actor: String,
) -> Result<crate::task_store::TaskSubtask, String> {
    let mut s = store(&state)?;
    let sub = s.add_subtask(&crate::task_store::NewSubtask {
        parent_task_id: task_id.clone(), title,
        body: body.unwrap_or_default(),
        source_refs: source_refs.unwrap_or_default(),
        assignee_fingerprint: assignee,
    })?;
    let payload = serde_json::json!({ "_kind": "subtask", "_data": sub.clone() }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id, actor_fingerprint: actor, op: "subtask_add".into(),
        payload, reason: None, before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(sub)
}

#[tauri::command]
pub fn v1_tasks_subtask_update(
    state: tauri::State<'_, TaskState>,
    id: String,
    task_id: String,
    title: String,
    body: Option<String>,
    source_refs: Option<Vec<crate::task_store::SourceRef>>,
    assignee: String,
    actor: String,
) -> Result<crate::task_store::TaskSubtask, String> {
    let mut s = store(&state)?;
    let sub = s.update_subtask(&id, &title, body.as_deref().unwrap_or(""), &assignee,
        source_refs.as_deref().unwrap_or(&[]))?;
    let payload = serde_json::json!({ "_kind": "subtask", "_data": sub.clone() }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id, actor_fingerprint: actor, op: "subtask_edit".into(),
        payload, reason: None, before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(sub)
}

/// Set the designated approver for a task (notification only, no permission gate).
#[tauri::command]
pub fn v1_tasks_set_approver(
    state: tauri::State<'_, TaskState>,
    id: String,
    approver: String,
    actor: String,
) -> Result<crate::task_store::Task, String> {
    let mut s = store(&state)?;
    let task = s.set_approver(&id, &approver)?;
    let payload = serde_json::json!({ "_kind": "approver", "_data": approver }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: id, actor_fingerprint: actor, op: "set_approver".into(),
        payload, reason: None, before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(task)
}

#[tauri::command]
pub fn v1_tasks_subtasks(
    state: tauri::State<'_, TaskState>,
    task_id: String,
    fingerprint: String,
) -> Result<Vec<crate::task_store::TaskSubtask>, String> {
    store(&state)?.subtasks_for(&task_id, &fingerprint)
}

#[tauri::command]
pub fn v1_tasks_subtask_toggle(
    state: tauri::State<'_, TaskState>,
    id: String,
    task_id: String,
    done: bool,
    actor: String,
) -> Result<crate::task_store::TaskSubtask, String> {
    let mut s = store(&state)?;
    let sub = s.set_subtask_done(&id, done)?;
    let payload = serde_json::json!({ "_kind": "subtask", "_data": sub.clone() }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id, actor_fingerprint: actor,
        op: if done { "subtask_done" } else { "subtask_reopen" }.into(),
        payload, reason: None, before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(sub)
}

#[tauri::command]
pub fn v1_tasks_subtask_progress(
    state: tauri::State<'_, TaskState>,
    task_id: String,
) -> Result<(i64, i64), String> {
    store(&state)?.subtask_progress(&task_id)
}

// ---- Task links (FR13) ----------------------------------------------------

#[tauri::command]
pub fn v1_tasks_link_add(
    state: tauri::State<'_, TaskState>,
    task_id: String,
    related_task_id: String,
    kind: String,
) -> Result<crate::task_store::TaskLink, String> {
    let mut s = store(&state)?;
    let link = s.add_link(&task_id, &related_task_id, &kind)?;
    let payload = serde_json::json!({ "_kind": "link", "_data": link.clone() }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id, actor_fingerprint: String::new(), op: "link_add".into(),
        payload, reason: None, before: None, after: None, signature: None,
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(link)
}

#[tauri::command]
pub fn v1_tasks_links(
    state: tauri::State<'_, TaskState>,
    task_id: String,
) -> Result<Vec<(crate::task_store::TaskLink, String, String)>, String> {
    store(&state)?.links_for(&task_id)
}

#[tauri::command]
pub fn v1_tasks_link_remove(
    state: tauri::State<'_, TaskState>,
    id: String,
) -> Result<(), String> {
    store(&state)?.remove_link(&id)
}

// ---- Export / import (FR8) ------------------------------------------------

#[tauri::command]
pub fn v1_tasks_export(state: tauri::State<'_, TaskState>) -> Result<String, String> {
    store(&state)?.export_json()
}

#[tauri::command]
pub fn v1_tasks_import(
    state: tauri::State<'_, TaskState>,
    json: String,
) -> Result<usize, String> {
    store(&state)?.import_json(&json)
}

#[tauri::command]
pub fn v1_tasks_export_to(
    state: tauri::State<'_, TaskState>,
    path: String,
) -> Result<(), String> {
    use std::io::Write as _;
    let json = store(&state)?.export_json()?;
    let mut file = std::fs::File::create(&path).map_err(|e| format!("创建任务包失败: {e}"))?;
    file.write_all(json.as_bytes())
        .map_err(|e| format!("写入任务包失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn v1_tasks_import_from(
    state: tauri::State<'_, TaskState>,
    path: String,
) -> Result<usize, String> {
    let json = std::fs::read_to_string(&path)
        .map_err(|e| format!("读取任务包失败: {e}"))?;
    store(&state)?.import_json(&json)
}

// ---- Archive report (FR10) ------------------------------------------------

#[tauri::command]
pub fn v1_tasks_export_report(
    state: tauri::State<'_, TaskState>,
    id: String,
    path: String,
) -> Result<(), String> {
    use std::io::Write as _;
    let report = store(&state)?.export_report(&id)?;
    let mut file = std::fs::File::create(&path).map_err(|e| format!("创建报告失败: {e}"))?;
    file.write_all(report.as_bytes())
        .map_err(|e| format!("写入报告失败: {e}"))?;
    Ok(())
}

/// Return the full HTML report as a string (for in-app preview without saving).
#[tauri::command]
pub fn v1_tasks_report_html(
    state: tauri::State<'_, TaskState>,
    id: String,
    names: Option<std::collections::HashMap<String, String>>,
) -> Result<String, String> {
    let names = names.unwrap_or_default();
    store(&state)?.export_report_html(&id, &names)
}

/// Export a full task report as a self-contained HTML file (details, members,
/// subtasks, comments and an event timeline).
#[tauri::command]
pub fn v1_tasks_export_report_html(
    state: tauri::State<'_, TaskState>,
    id: String,
    path: String,
    names: Option<std::collections::HashMap<String, String>>,
) -> Result<(), String> {
    use std::io::Write as _;
    let names = names.unwrap_or_default();
    let report = store(&state)?.export_report_html(&id, &names)?;
    let mut file = std::fs::File::create(&path).map_err(|e| format!("创建 HTML 报告失败: {e}"))?;
    file.write_all(report.as_bytes())
        .map_err(|e| format!("写入 HTML 报告失败: {e}"))?;
    Ok(())
}

// ---- Ownership transfer (FR6) ---------------------------------------------

#[tauri::command]
pub fn v1_tasks_transfer(
    state: tauri::State<'_, TaskState>,
    id: String,
    current_initiator: String,
    new_initiator: String,
) -> Result<(), String> {
    let mut s = store(&state)?;
    s.transfer_ownership(&id, &current_initiator, &new_initiator)?;
    let payload = serde_json::json!({
        "_kind": "transfer", "_data": new_initiator, "_old": current_initiator,
    }).to_string();
    if let Ok(event) = s.append_event(&NewEvent {
        task_id: id, actor_fingerprint: current_initiator, op: "transfer".into(),
        payload, reason: None, before: None, after: Some(new_initiator),
        signature: Some("owner-signed".into()),
    }) {
        crate::task_sync_net::broadcast_event(&event, &s);
    }
    drop(s);
    crate::task_sync_net::flush_outbox();
    crate::task_sync_net::notify_changed();
    Ok(())
}
