//! Conflict resolution and validation for replicated task events.
//!
//! This is the local half of the P2P sync layer. Network transport (broadcast
//! and receive) is wired separately via the chat channel; this module decides
//! whether a received event is safe and how to merge it. Design goals:
//!   - Idempotent: replaying the same event id is a no-op.
//!   - Permission ops require the initiator's signature; plain field edits do not.
//!   - A removed/malicious peer cannot write itself back into the roster.

use crate::task_store::{TaskEvent, TaskRole, TaskStore};

/// Human-readable label for an event op code (used by HTML reports).
pub fn op_label(op: &str) -> &'static str {
    match op {
        "create" => "创建任务",
        "update" => "编辑任务",
        "advance" => "推进阶段",
        "regress" => "回退阶段",
        "done" => "标记完成",
        "terminate" => "终止任务",
        "restart" => "重启任务",
        "comment_add" => "发表评论",
        "comment_edit" => "编辑评论",
        "comment_delete" => "删除评论",
        "subtask_add" => "添加子任务",
        "subtask_edit" => "编辑子任务",
        "subtask_done" => "完成子任务",
        "subtask_reopen" => "重开子任务",
        "link_add" => "关联任务",
        "member_add" => "添加成员",
        "member_remove" => "移除成员",
        "set_approver" => "设置审批人",
        "transfer" => "转移归属",
        "restore" => "恢复任务",
        _ => "操作",
    }
}

/// Ops that mutate membership or ownership — must be signed by the initiator.
const PERMISSION_OPS: &[&str] = &[
    "member_add",
    "member_remove",
    "transfer",
    "set_manager",
    "delete",
    "restore",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RejectReason {
    Duplicate,
    Stale,
    MissingSignature,
    NotInitiator,
    NotAuthor,
    UnknownTask,
    TaskExists,
    InvalidActor,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyResult {
    Applied,
    Rejected(RejectReason),
}

/// A signature check hook. Event authenticity is established by the mutual-TLS
/// transport (pinned certificate fingerprint == `from_peer`, and
/// `task_sync_net::handle_incoming` requires `actor_fingerprint == from_peer`).
/// `TaskEvent.signature` is still required for permission ops and passed to
/// this hook so real per-event signing can be plugged in once peer public keys
/// are available outside a live session. There is no permissive default:
/// callers must supply the check.
pub struct SyncValidator<F>
where
    F: Fn(&str, &str) -> bool,
{
    pub verify_signature: F,
}

/// True when the carried bootstrap snapshot names `actor` as its owner and
/// initiator. A snapshot may only materialise a task on another replica when
/// the authenticated sender is the creator, so a peer cannot plant a task with
/// an arbitrary roster or crown itself through someone else's snapshot.
fn snapshot_owned_by(event: &TaskEvent, payload: &serde_json::Value) -> bool {
    let task_snapshot = payload.get("_task").or_else(|| {
        payload
            .get("_kind")
            .and_then(|kind| kind.as_str())
            .filter(|kind| *kind == "task")
            .and_then(|_| payload.get("_data"))
    });
    if let Some(owner) = task_snapshot
        .and_then(|snapshot| snapshot.get("ownerFingerprint"))
        .and_then(|v| v.as_str())
    {
        if owner != event.actor_fingerprint {
            return false;
        }
    }
    match payload.get("_members").and_then(|v| v.as_array()) {
        Some(members) if !members.is_empty() => members.iter().any(|member| {
            member.get("fingerprint").and_then(|v| v.as_str())
                == Some(event.actor_fingerprint.as_str())
                && member.get("role").and_then(|v| v.as_str()) == Some("initiator")
        }),
        // Legacy senders may omit the roster; the owner check above applies.
        _ => true,
    }
}

/// Validate a received event against current local state. Pure decision — does
/// not mutate the store.
pub fn validate<F>(
    store: &TaskStore,
    event: &TaskEvent,
    validator: &SyncValidator<F>,
) -> Result<ApplyResult, String>
where
    F: Fn(&str, &str) -> bool,
{
    if store.has_event(&event.id)? {
        return Ok(ApplyResult::Rejected(RejectReason::Duplicate));
    }
    if event.actor_fingerprint.is_empty() {
        return Ok(ApplyResult::Rejected(RejectReason::InvalidActor));
    }
    // A `create` event (or a `member_add` carrying a task snapshot) legitimately
    // arrives before the local task exists; let it through so apply_remote_entity
    // can materialise the task. Other ops still require the task to be present.
    let payload: serde_json::Value =
        serde_json::from_str(&event.payload).unwrap_or(serde_json::Value::Null);
    let task_known = store.get(&event.task_id)?.is_some();
    let carries_snapshot = event.op == "create"
        || (event.op == "member_add" && payload.get("_task").is_some_and(|v| !v.is_null()));
    if !carries_snapshot && !task_known {
        return Ok(ApplyResult::Rejected(RejectReason::UnknownTask));
    }
    if event.op == "create" {
        // A snapshot can only bootstrap a task that does not exist yet; an
        // existing task's roster is never replaced or extended by `create`.
        if task_known {
            return Ok(ApplyResult::Rejected(RejectReason::TaskExists));
        }
        if !snapshot_owned_by(event, &payload) {
            return Ok(ApplyResult::Rejected(RejectReason::NotInitiator));
        }
    } else if carries_snapshot && !task_known && !snapshot_owned_by(event, &payload) {
        return Ok(ApplyResult::Rejected(RejectReason::NotInitiator));
    }
    if PERMISSION_OPS.contains(&event.op.as_str()) {
        if event.signature.is_empty() {
            return Ok(ApplyResult::Rejected(RejectReason::MissingSignature));
        }
        // When the event bootstraps the task on this replica there is no local
        // roster to check the actor against; the snapshot ownership check
        // above already verified the sender is the creator. Otherwise the
        // signer must be the initiator.
        let is_initiator = !task_known
            || store.role_of(&event.task_id, &event.actor_fingerprint)?
                == Some(TaskRole::Initiator.as_str().to_owned());
        if !is_initiator || !(validator.verify_signature)(
            &event.actor_fingerprint,
            &event.signature,
        ) {
            return Ok(ApplyResult::Rejected(RejectReason::NotInitiator));
        }
    }
    // Comment deletion is allowed for the comment's author (or the task
    // initiator moderating), not for any arbitrary member. Check the carried
    // author fingerprint so a forged event cannot tombstone someone else's
    // comment on a replica that has not seen the original `comment_add`.
    if event.op == "comment_delete" {
        let author = payload
            .get("_data")
            .and_then(|data| data.get("authorFingerprint"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let is_author = !author.is_empty() && author == event.actor_fingerprint;
        let is_initiator = store.role_of(&event.task_id, &event.actor_fingerprint)?
            == Some(TaskRole::Initiator.as_str().to_owned());
        if !is_author && !is_initiator {
            return Ok(ApplyResult::Rejected(RejectReason::NotAuthor));
        }
    }
    Ok(ApplyResult::Applied)
}

/// Validate then apply. Returns whether the event changed local state.
pub fn receive<F>(
    store: &mut TaskStore,
    event: &TaskEvent,
    validator: &SyncValidator<F>,
) -> Result<ApplyResult, String>
where
    F: Fn(&str, &str) -> bool,
{
    match validate(store, event, validator)? {
        ApplyResult::Applied => {
            if store.has_event(&event.id)? {
                return Ok(ApplyResult::Rejected(RejectReason::Duplicate));
            }
            // Single path that relaxes FKs, stores the event, replays field-level
            // LWW and materialises any carried entity. Idempotent on replay.
            store.apply_remote_event_full(event)?;
            Ok(ApplyResult::Applied)
        }
        rejected => Ok(rejected),
    }
}

/// Decide whether a locally edited field should win against a remote stamp.
/// Field-level LWW with Lamport clock, tie-broken by node id (lexicographically
/// larger fingerprint wins) — the standard local-first rule.
pub fn field_wins(local_lamport: i64, local_node: &str, remote: &TaskEvent) -> bool {
    if remote.lamport != local_lamport {
        return remote.lamport > local_lamport;
    }
    remote.actor_fingerprint > local_node.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task_store::{NewEvent, NewTask};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qbird-sync-test-{tag}-{}-{}",
            std::process::id(),
            crate::task_store::now_secs()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn accept_all() -> SyncValidator<impl Fn(&str, &str) -> bool> {
        SyncValidator {
            verify_signature: |_actor: &str, sig: &str| !sig.is_empty(),
        }
    }

    fn reject_all() -> SyncValidator<impl Fn(&str, &str) -> bool> {
        SyncValidator {
            verify_signature: |_actor: &str, _sig: &str| false,
        }
    }

    #[test]
    fn comment_delete_requires_author_or_initiator() {
        let dir = temp_dir("comment-del-sync");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "评论同步".into(),
            owner_fingerprint: "fp-init".into(),
            ..Default::default()
        }).unwrap();
        let comment = store.add_comment(&crate::task_store::NewComment {
            task_id: task.id.clone(),
            author_fingerprint: "fp-author".into(),
            body: "原文".into(),
            ..Default::default()
        }).unwrap();
        store.add_member(&task.id, "fp-author", TaskRole::Executor).unwrap();
        store.add_member(&task.id, "fp-other", TaskRole::Executor).unwrap();
        let payload = format!(
            r#"{{"_kind":"comment_delete","_data":{{"id":"{}","taskId":"{}","authorFingerprint":"fp-author"}}}}"#,
            comment.id, task.id
        );
        let base = TaskEvent {
            id: "evt-cd".into(),
            task_id: task.id.clone(),
            lamport: 10,
            actor_fingerprint: "fp-other".into(),
            op: "comment_delete".into(),
            payload: payload.clone(),
            reason: String::new(), before: String::new(), after: String::new(),
            signature: String::new(), created_at: 1,
        };
        let validator = accept_all();
        assert_eq!(
            validate(&store, &base, &validator).unwrap(),
            ApplyResult::Rejected(RejectReason::NotAuthor)
        );
        let by_author = TaskEvent { actor_fingerprint: "fp-author".into(), ..base };
        assert_eq!(validate(&store, &by_author, &validator).unwrap(), ApplyResult::Applied);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plain_field_event_applies() {
        let dir = temp_dir("plain");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "原始标题".into(),
            owner_fingerprint: "fp-a".into(),
            ..Default::default()
        }).unwrap();
        let remote = TaskEvent {
            id: "evt-1".into(),
            task_id: task.id.clone(),
            lamport: 10,
            actor_fingerprint: "fp-b".into(),
            op: "update".into(),
            payload: r#"{"title":"远端改的标题"}"#.into(),
            reason: String::new(),
            before: String::new(),
            after: String::new(),
            signature: String::new(),
            created_at: 1,
        };
        let validator = accept_all();
        assert_eq!(receive(&mut store, &remote, &validator).unwrap(), ApplyResult::Applied);
        assert_eq!(store.get(&task.id).unwrap().unwrap().title, "远端改的标题");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duplicate_event_is_noop() {
        let dir = temp_dir("dup");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "标题".into(), owner_fingerprint: "fp-a".into(), ..Default::default()
        }).unwrap();
        let event = store.append_event(&NewEvent {
            task_id: task.id.clone(),
            actor_fingerprint: "fp-a".into(),
            op: "update".into(),
            payload: r#"{"title":"新标题"}"#.into(),
            reason: None, before: None, after: None, signature: None,
        }).unwrap();
        let validator = accept_all();
        // Replaying the exact same event must be rejected as duplicate.
        assert_eq!(
            receive(&mut store, &event, &validator).unwrap(),
            ApplyResult::Rejected(RejectReason::Duplicate)
        );
        assert_eq!(store.events(&task.id).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn permission_op_requires_initiator_signature() {
        let dir = temp_dir("perm");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "任务".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();

        // A manager tries to add a member without a signature.
        store.add_member(&task.id, "fp-mgr", TaskRole::Manager).unwrap();
        let unsigned = TaskEvent {
            id: "evt-u".into(), task_id: task.id.clone(), lamport: 10,
            actor_fingerprint: "fp-mgr".into(), op: "member_add".into(),
            payload: "fp-x".into(), reason: String::new(), before: String::new(),
            after: String::new(), signature: String::new(), created_at: 1,
        };
        assert_eq!(
            validate(&store, &unsigned, &accept_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::MissingSignature)
        );

        // A signed event from a non-initiator must be rejected too.
        let fake_signed = TaskEvent { id: "evt-f".into(), signature: "forged".into(), ..unsigned.clone() };
        assert_eq!(
            validate(&store, &fake_signed, &accept_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::NotInitiator)
        );

        // The initiator's signed event passes validation.
        let legit = TaskEvent {
            id: "evt-l".into(), actor_fingerprint: "fp-init".into(), signature: "valid".into(),
            ..unsigned
        };
        assert_eq!(
            validate(&store, &legit, &accept_all()).unwrap(),
            ApplyResult::Applied
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn signature_checker_is_respected() {
        let dir = temp_dir("sigcheck");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "任务".into(), owner_fingerprint: "fp-init".into(), ..Default::default()
        }).unwrap();
        let signed = TaskEvent {
            id: "evt-s".into(), task_id: task.id.clone(), lamport: 10,
            actor_fingerprint: "fp-init".into(), op: "transfer".into(),
            payload: "fp-next".into(), reason: String::new(), before: String::new(),
            after: String::new(), signature: "some-sig".into(), created_at: 1,
        };
        // Even the initiator fails if the crypto verifier rejects the signature.
        assert_eq!(
            validate(&store, &signed, &reject_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::NotInitiator)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_event_is_discarded_by_lww() {
        let dir = temp_dir("stale");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store.create(&NewTask {
            title: "标题".into(), owner_fingerprint: "fp-a".into(), ..Default::default()
        }).unwrap();
        // Local task advanced past the incoming event's stamp, so LWW drops it.
        store.update(&task.id, &crate::task_store::TaskPatch {
            title: Some("较新标题".into()), ..Default::default()
        }, "fp-a").unwrap();
        let stale = TaskEvent {
            id: "evt-old".into(), task_id: task.id.clone(), lamport: 1,
            actor_fingerprint: "fp-b".into(), op: "update".into(),
            payload: r#"{"title":"很旧的标题"}"#.into(), reason: String::new(),
            before: String::new(), after: String::new(), signature: String::new(), created_at: 1,
        };
        let validator = accept_all();
        receive(&mut store, &stale, &validator).unwrap();
        assert_eq!(store.get(&task.id).unwrap().unwrap().title, "较新标题");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_edits_to_different_fields_merge_and_converge() {
        // Two replicas start from the same task, go offline, and edit different
        // fields. After exchanging events both must hold BOTH edits.
        let dir_a = temp_dir("conv-a");
        let dir_b = temp_dir("conv-b");
        let mut a = TaskStore::open(&dir_a).unwrap();
        let mut b = TaskStore::open(&dir_b).unwrap();
        let task = a.create(&NewTask {
            title: "原标题".into(), body: Some("原正文".into()),
            owner_fingerprint: "fp-a".into(), ..Default::default()
        }).unwrap();
        let task_id = task.id.clone();
        // Seed the same task on B with an identical id/stamps via create event.
        let create_payload = serde_json::json!({
            "_kind": "task",
            "_data": task,
            "_members": [{ "fingerprint": "fp-a", "role": "initiator" }],
        }).to_string();
        let create_evt = TaskEvent {
            id: "evt-create".into(), task_id, lamport: 1,
            actor_fingerprint: "fp-a".into(), op: "create".into(), payload: create_payload,
            reason: String::new(), before: String::new(), after: String::new(),
            signature: String::new(), created_at: 0,
        };
        let validator = accept_all();
        receive(&mut b, &create_evt, &validator).unwrap();

        // A edits title at lamport 2; B edits body at lamport 2 concurrently.
        let a_task = a.get(&create_evt.task_id).unwrap().unwrap();
        a.update(&a_task.id, &crate::task_store::TaskPatch {
            title: Some("A改的标题".into()), ..Default::default()
        }, "fp-a").unwrap();
        let mut a_stamps = a.get(&a_task.id).unwrap().unwrap().field_lamports.clone();
        let evt_a = TaskEvent {
            id: "evt-a".into(), task_id: a_task.id.clone(), lamport: 2,
            actor_fingerprint: "fp-a".into(), op: "update".into(),
            payload: serde_json::json!({
                "title": "A改的标题",
                "_fieldLamports": { "title": a_stamps.remove("title").unwrap() },
            }).to_string(),
            reason: String::new(), before: String::new(), after: String::new(),
            signature: String::new(), created_at: 0,
        };
        b.update(&a_task.id, &crate::task_store::TaskPatch {
            body: Some("B改的正文".into()), ..Default::default()
        }, "fp-b").unwrap();
        let mut b_stamps = b.get(&a_task.id).unwrap().unwrap().field_lamports.clone();
        let evt_b = TaskEvent {
            id: "evt-b".into(), task_id: a_task.id.clone(), lamport: 2,
            actor_fingerprint: "fp-b".into(), op: "update".into(),
            payload: serde_json::json!({
                "body": "B改的正文",
                "_fieldLamports": { "body": b_stamps.remove("body").unwrap() },
            }).to_string(),
            reason: String::new(), before: String::new(), after: String::new(),
            signature: String::new(), created_at: 0,
        };

        // Exchange: A applies B's event, B applies A's event.
        receive(&mut a, &evt_b, &validator).unwrap();
        receive(&mut b, &evt_a, &validator).unwrap();
        let final_a = a.get(&a_task.id).unwrap().unwrap();
        let final_b = b.get(&a_task.id).unwrap().unwrap();
        // Both edits survive on both replicas — no clobbering.
        assert_eq!(final_a.title, "A改的标题");
        assert_eq!(final_a.body, "B改的正文");
        assert_eq!(final_b.title, "A改的标题");
        assert_eq!(final_b.body, "B改的正文");
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    fn task_id_of(dir: &std::path::Path) -> String {
        TaskStore::open(dir).unwrap().list().unwrap().remove(0).id
    }

    #[test]
    fn create_snapshot_cannot_take_over_existing_task() {
        let dir = temp_dir("hijack-create");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "原始任务".into(),
                owner_fingerprint: "fp-init".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .add_member(&task.id, "fp-attacker", TaskRole::Executor)
            .unwrap();
        let payload = serde_json::json!({
            "_kind": "task",
            "_data": {
                "id": task.id,
                "title": "被接管的任务",
                "ownerFingerprint": "fp-attacker",
                "status": "todo",
                "lamport": 99,
            },
            "_members": [{ "fingerprint": "fp-attacker", "role": "initiator" }],
        })
        .to_string();
        let evil = TaskEvent {
            id: "evt-evil-create".into(),
            task_id: task.id.clone(),
            lamport: 99,
            actor_fingerprint: "fp-attacker".into(),
            op: "create".into(),
            payload,
            reason: String::new(),
            before: String::new(),
            after: String::new(),
            signature: String::new(),
            created_at: 0,
        };
        assert_eq!(
            validate(&store, &evil, &accept_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::TaskExists)
        );
        assert_eq!(
            receive(&mut store, &evil, &accept_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::TaskExists)
        );
        // The original owner, title and roster remain untouched.
        assert_eq!(store.role_of(&task.id, "fp-attacker").unwrap().as_deref(), Some("executor"));
        assert_eq!(store.role_of(&task.id, "fp-init").unwrap().as_deref(), Some("initiator"));
        assert_eq!(store.get(&task.id).unwrap().unwrap().title, "原始任务");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn member_add_snapshot_cannot_escalate_on_existing_task() {
        let dir = temp_dir("hijack-member-add");
        let mut store = TaskStore::open(&dir).unwrap();
        let task = store
            .create(&NewTask {
                title: "任务".into(),
                owner_fingerprint: "fp-init".into(),
                ..Default::default()
            })
            .unwrap();
        store
            .add_member(&task.id, "fp-member", TaskRole::Executor)
            .unwrap();
        let payload = serde_json::json!({
            "_kind": "member_add",
            "_data": "fp-newbie",
            "_role": "executor",
            "_task": {
                "id": task.id,
                "title": "任务",
                "ownerFingerprint": "fp-member",
                "status": "todo",
                "lamport": 99,
            },
            "_members": [
                { "fingerprint": "fp-member", "role": "initiator" },
                { "fingerprint": "fp-newbie", "role": "executor" },
            ],
        })
        .to_string();
        let evil = TaskEvent {
            id: "evt-evil-add".into(),
            task_id: task.id.clone(),
            lamport: 99,
            actor_fingerprint: "fp-member".into(),
            op: "member_add".into(),
            payload,
            reason: String::new(),
            before: String::new(),
            after: String::new(),
            signature: "signed".into(),
            created_at: 0,
        };
        // A plain member is not the initiator, so the event is rejected.
        assert_eq!(
            validate(&store, &evil, &accept_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::NotInitiator)
        );
        // Defense in depth: even if the snapshot were applied directly, the
        // existing task's roster must not absorb `_members`/`_task` snapshot.
        store.apply_remote_event_full(&evil).unwrap();
        assert_eq!(store.role_of(&task.id, "fp-member").unwrap().as_deref(), Some("executor"));
        assert_eq!(store.role_of(&task.id, "fp-init").unwrap().as_deref(), Some("initiator"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bootstrap_snapshot_must_be_owned_by_actor() {
        let dir = temp_dir("bootstrap-owner");
        let mut store = TaskStore::open(&dir).unwrap();
        let create_payload = |owner: &str, initiator: &str| {
            serde_json::json!({
                "_kind": "task",
                "_data": {
                    "id": "task-boot",
                    "title": "新任务",
                    "ownerFingerprint": owner,
                    "status": "todo",
                    "lamport": 1,
                },
                "_members": [{ "fingerprint": initiator, "role": "initiator" }],
            })
            .to_string()
        };
        let create_event = |id: &str, actor: &str, payload: String| TaskEvent {
            id: id.into(),
            task_id: "task-boot".into(),
            lamport: 1,
            actor_fingerprint: actor.into(),
            op: "create".into(),
            payload,
            reason: String::new(),
            before: String::new(),
            after: String::new(),
            signature: String::new(),
            created_at: 0,
        };
        // Attacker claims a task owned by someone else.
        let foreign_owner = create_event(
            "evt-foreign",
            "fp-attacker",
            create_payload("fp-victim", "fp-attacker"),
        );
        assert_eq!(
            validate(&store, &foreign_owner, &accept_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::NotInitiator)
        );
        // Owner matches but the roster does not name the actor as initiator.
        let fake_roster = create_event(
            "evt-fake-roster",
            "fp-attacker",
            create_payload("fp-attacker", "fp-someone-else"),
        );
        assert_eq!(
            validate(&store, &fake_roster, &accept_all()).unwrap(),
            ApplyResult::Rejected(RejectReason::NotInitiator)
        );
        // The genuine creator bootstraps the task.
        let good = create_event(
            "evt-good",
            "fp-owner",
            create_payload("fp-owner", "fp-owner"),
        );
        assert_eq!(
            receive(&mut store, &good, &accept_all()).unwrap(),
            ApplyResult::Applied
        );
        assert_eq!(store.role_of("task-boot", "fp-owner").unwrap().as_deref(), Some("initiator"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lamport_tie_break_by_node_id() {
        let event = TaskEvent {
            id: "e".into(), task_id: "t".into(), lamport: 7,
            actor_fingerprint: "fp-z".into(), op: "update".into(), payload: "{}".into(),
            reason: String::new(), before: String::new(), after: String::new(),
            signature: String::new(), created_at: 0,
        };
        assert!(field_wins(7, "fp-a", &event)); // z > a
        assert!(!field_wins(7, "fp-zz", &event)); // z < zz
        assert!(field_wins(6, "fp-zz", &event)); // newer lamport wins regardless
    }
}
