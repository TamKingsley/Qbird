//! Reminder scheduler for the experimental notes feature.
//!
//! One background thread scans `next_fire_at` every 15 seconds. The schedule is
//! persisted *before* the notification fires (see `NoteStore::mark_fired`), so a
//! crash can skip one popup but never double-fire or lose a schedule. Reminders
//! fire only while Qbird runs; anything due during shutdown is surfaced once as
//! a "missed" reminder on the next startup.

use crate::note_store::{next_fire_after, now_secs, NoteItem, NoteStore};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A due reminder's firing plan: new `next_fire_at` (None ends the schedule) and
/// whether it was missed while the app was closed.
pub fn fire_plan(item: &NoteItem, now: i64, started: i64) -> Option<(Option<i64>, bool)> {
    let due_at = item.next_fire_at?;
    if due_at > now || item.done {
        return None;
    }
    let next = next_fire_after(item, now);
    // "Missed" means due before this app run began (with a small tolerance for
    // the scheduler's own startup latency).
    let missed = due_at < started - 120;
    Some((next, missed))
}

pub fn spawn(app: tauri::AppHandle, store: Arc<Mutex<NoteStore>>) {
    std::thread::spawn(move || {
        let started = now_secs();
        loop {
            std::thread::sleep(Duration::from_secs(15));
            let now = now_secs();
            let Ok(guard) = store.lock() else { continue };
            let Ok(due) = guard.due(now) else { continue };
            for item in due {
                let Some((next, missed)) = fire_plan(&item, now, started) else { continue };
                // Persist the new schedule first: a crash after this point only
                // skips the popup, never replays the reminder forever.
                if guard.mark_fired(&item.id, now, next).is_err() {
                    continue;
                }
                let title = if item.title.trim().is_empty() {
                    crate::notice::preview(&item.body)
                } else {
                    item.title.clone()
                };
                let payload = json!({
                    "kind": "note",
                    "id": item.id,
                    "name": if missed { "错过提醒" } else { "笔记提醒" },
                    "preview": if title.is_empty() { "笔记提醒".to_owned() } else { title },
                    "ts": now,
                });
                if let Err(error) = crate::notice::v1_show_notice(app.clone(), payload) {
                    crate::log_error!("便签提醒弹窗失败: {error}");
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(next_fire_at: Option<i64>, repeat: Option<i64>, done: bool) -> NoteItem {
        NoteItem {
            id: "n1".to_owned(),
            kind: "todo".to_owned(),
            title: "买牛奶".to_owned(),
            body: String::new(),
            done,
            done_at: None,
            pin_desktop: false,
            win_x: None,
            win_y: None,
            win_w: None,
            win_h: None,
            source_kind: None,
            source_id: None,
            source_name: None,
            source_refs: Vec::new(),
            remind_at: next_fire_at,
            repeat_interval_sec: repeat,
            next_fire_at,
            last_fired_at: None,
            color: "cream".to_owned(),
            tags: Vec::new(),
            sort: 0,
            created_at: 0,
            updated_at: 0,
            images: Vec::new(),
        }
    }

    #[test]
    fn future_and_done_items_never_fire() {
        assert_eq!(fire_plan(&item(Some(200), None, false), 100, 50), None);
        assert_eq!(fire_plan(&item(Some(50), None, true), 100, 50), None);
        assert_eq!(fire_plan(&item(None, None, false), 100, 50), None);
    }

    #[test]
    fn one_shot_fires_once_then_stops() {
        assert_eq!(fire_plan(&item(Some(50), None, false), 100, 80), Some((None, false)));
    }

    #[test]
    fn repeat_rolls_forward_and_flags_missed() {
        // Due long before this run started: one catch-up popup, flagged missed.
        assert_eq!(
            fire_plan(&item(Some(50), Some(600), false), 3000, 2900),
            Some((Some(3600), true)),
        );
        // Due during this run: normal popup, not missed.
        assert_eq!(
            fire_plan(&item(Some(2950), Some(600), false), 3000, 2900),
            Some((Some(3600), false)),
        );
    }
}
