//! Direct-chat window shake ("nudge"), first version.
//!
//! A shake travels as an ordinary `Payload::Text` whose body is a reserved
//! marker. Adding a new Payload variant would make older peers reject the frame
//! (`deny_unknown_fields`) and drop the connection; a reserved text degrades to
//! a harmless bubble on peers that do not understand it. Shakes are ephemeral:
//! the receiving side emits an event instead of storing a message.
//!
//! Limits are enforced on both sides: at most one shake per cooldown window per
//! peer, so a faulty or malicious contact cannot keep shaking the window.

use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tauri::{Emitter, Manager};

pub const SHAKE_MARKER: &str = "\u{2063}QBITR-SHAKE-V1\u{2063}";
const COOLDOWN: Duration = Duration::from_secs(10);
const MAX_SHAKE_PEERS: usize = 512;
const SHAKE_EVENT: &str = "qbird://shake";

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static SENT: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
static RECEIVED: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

/// Setting key. Prefixed with `ui_` so it uses the existing key/value table and
/// needs no migration; a missing value means the feature is enabled by default.
pub const RECEIVE_SETTING: &str = "ui_shake_receive";

pub fn attach(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

pub fn is_shake(body: &str) -> bool {
    body == SHAKE_MARKER
}

fn unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

/// Returns the decoded `enabled` flag; absent setting means enabled.
pub fn receive_enabled(value: Option<&str>) -> bool {
    value != Some("off")
}

/// Rejects a peer until the cooldown elapses. The map is bounded so a long-lived
/// process cannot grow it without limit from many different fingerprints.
fn allow(map: &Mutex<Option<HashMap<String, Instant>>>, peer: &str) -> bool {
    let Ok(mut guard) = map.lock() else { return false };
    let entries = guard.get_or_insert_with(HashMap::new);
    let now = Instant::now();
    if entries.len() >= MAX_SHAKE_PEERS {
        entries.retain(|_, at| now.duration_since(*at) < COOLDOWN);
    }
    if entries.get(peer).is_some_and(|at| now.duration_since(*at) < COOLDOWN) {
        return false;
    }
    entries.insert(peer.to_owned(), now);
    true
}

/// Gate on the send side. `false` means the local user is shaking too fast.
pub fn allow_send(peer: &str) -> bool {
    allow(&SENT, peer)
}

/// Records an accepted incoming shake and notifies the main window.
/// The caller checks `RECEIVE_SETTING` before invoking this, so a disabled
/// preference never reaches the UI. Returns `false` when throttled.
pub fn incoming(peer: &str) -> bool {
    if !allow(&RECEIVED, peer) {
        return false;
    }
    let Some(app) = APP.get() else { return false };
    let _ = app.emit_to(
        "main",
        SHAKE_EVENT,
        serde_json::json!({ "peer": peer, "ts": unix_seconds() }),
    );
    true
}

/// Brings the main window forward and jumps to the given direct conversation.
/// Reuses the notice path so the conversation switch runs through the same
/// tested `qbird://open-chat` event as clicking a new-message popup.
pub fn raise_conversation(app: &tauri::AppHandle, peer: &str) {
    let _ = app.emit_to(
        "main",
        "qbird://open-chat",
        serde_json::json!({ "kind": "direct", "id": peer }),
    );
}

/// Shakes the main window by nudging its position a few times and restoring it.
/// Skipped while maximized or minimized: a maximized window cannot be moved and
/// moving a minimized one would pop it up unexpectedly. The caller gets a
/// boolean so the UI can still show the capsule when no visual shake happened.
#[tauri::command]
pub fn v1_shake_window(app: tauri::AppHandle) -> bool {
    let Some(window) = app.get_webview_window("main") else { return false };
    if window.is_maximized().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return false;
    }
    let Ok(origin) = window.outer_position() else { return false };
    // Eight short offsets with alternating directions read as a shake without
    // sending the window far from where the user left it.
    const OFFSETS: [(i32, i32); 8] = [
        (9, 0), (-7, 4), (6, -3), (-5, 2), (4, -2), (-3, 1), (2, 0), (0, 0),
    ];
    for (dx, dy) in OFFSETS {
        let _ = window.set_position(tauri::PhysicalPosition::new(origin.x + dx, origin.y + dy));
        std::thread::sleep(Duration::from_millis(60));
    }
    let _ = window.set_position(origin);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_marker_is_exact_and_distinct_from_text() {
        assert!(is_shake(SHAKE_MARKER));
        assert!(!is_shake(""));
        assert!(!is_shake("hello"));
        assert!(!is_shake(&format!("{SHAKE_MARKER}!")));
    }

    #[test]
    fn receive_defaults_to_enabled_unless_explicitly_off() {
        assert!(receive_enabled(None));
        assert!(receive_enabled(Some("on")));
        assert!(!receive_enabled(Some("off")));
    }

    #[test]
    fn cooldown_allows_first_then_blocks_until_window_passes() {
        let map: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
        assert!(allow(&map, "peer-a"));
        assert!(!allow(&map, "peer-a"));
        assert!(allow(&map, "peer-b"));
        // A peer outside the window is eligible again once the entry is stale.
        if let Some(entries) = map.lock().unwrap().as_mut() {
            entries.insert("peer-a".to_owned(), Instant::now() - COOLDOWN - Duration::from_secs(1));
        }
        assert!(allow(&map, "peer-a"));
    }
}
