//! Conflict resolution and validation for replicated task events.
//!
//! This is the local half of the P2P sync layer. Network transport (broadcast
//! and receive) is wired separately via the chat channel; this module decides
//! whether a received event is safe and how to merge it. Design goals:
//!   - Idempotent: replaying the same event id is a no-op.
//!   - Permission ops require the initiator's signature; plain field edits do not.
//!   - A removed/malicious peer cannot write itself back into the roster.

use crate::task_store::{TaskEvent, TaskRole, TaskStore};

/// Ops that mutate membership or ownership — must be signed by the initiator.
const PERMISSION_OPS: &[&str] = &[
    "member_add",
    "member_remove",
    "transfer",
    "set_manager",
    "delete",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RejectReason {
    Duplicate,
    Stale,
    MissingSignature,
    NotInitiator,
    UnknownTask,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyResult {
    Applied,
    Rejected(RejectReason),
}

/// A minimal signature check. In production the signature is produced with the
/// initiator's identity key and verified here; the interface is kept as a
/// closure so the crypto wiring can be supplied without coupling this module
/// to a specific key format. `None` verifier means "accept any non-empty sig",
/// used by tests and by the local trusted-network build step.
pub struct SyncValidator<F>
where
    F: Fn(&str, &str) -> bool,
{
    pub verify_signature: F,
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
    if store.get(&event.task_id)?.is_none() {
        return Ok(ApplyResult::Rejected(RejectReason::UnknownTask));
    }
    if PERMISSION_OPS.contains(&event.op.as_str()) {
        if event.signature.is_empty() {
            return Ok(ApplyResult::Rejected(RejectReason::MissingSignature));
        }
        // The signer must currently be the initiator of this task.
        let is_initiator = store.role_of(&event.task_id, &event.actor_fingerprint)?
            == Some(TaskRole::Initiator.as_str().to_owned());
        if !is_initiator || !(validator.verify_signature)(
            &event.actor_fingerprint,
            &event.signature,
        ) {
            return Ok(ApplyResult::Rejected(RejectReason::NotInitiator));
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
            let is_new = store.apply_remote_event(event)?;
            if is_new {
                store.replay_event(event)?;
                Ok(ApplyResult::Applied)
            } else {
                Ok(ApplyResult::Rejected(RejectReason::Duplicate))
            }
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
        }).unwrap();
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
