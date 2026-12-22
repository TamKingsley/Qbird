//! Incoming-message notices. The backend never decides whether to show a popup;
//! it only forwards the event so the frontend can apply the user's setting.
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager};

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
/// Tray handle shared with the notice flasher.
static TRAY: Mutex<Option<tauri::tray::TrayIcon<tauri::Wry>>> = Mutex::new(None);
/// Alternate icon with a red badge, built once from the application icon.
static ALERT_ICON: OnceLock<tauri::image::Image<'static>> = OnceLock::new();

pub fn attach(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

pub fn set_tray(tray: tauri::tray::TrayIcon<tauri::Wry>) {
    if let Ok(mut slot) = TRAY.lock() { *slot = Some(tray); }
}

pub fn set_alert_icon(base: &tauri::image::Image<'_>) {
    let (width, height) = (base.width(), base.height());
    let mut rgba = base.rgba().to_vec();
    if width > 4 && height > 4 {
        let radius = (width.min(height) / 3).max(2) as i32;
        let cx = width as i32 - radius - 1;
        let cy = radius + 1;
        for y in 0..height as i32 {
            for x in 0..width as i32 {
                let (dx, dy) = (x - cx, y - cy);
                if dx * dx + dy * dy <= radius * radius {
                    let index = ((y as u32 * width + x as u32) * 4) as usize;
                    rgba[index] = 226;
                    rgba[index + 1] = 74;
                    rgba[index + 2] = 58;
                    rgba[index + 3] = 255;
                }
            }
        }
    }
    let _ = ALERT_ICON.set(tauri::image::Image::new_owned(rgba, width, height));
}

/// Bounded preview text; the UI shows at most one line.
pub fn preview(body: &str) -> String {
    let mut text = String::new();
    for ch in body.chars() {
        if text.chars().count() >= 80 { text.push('…'); break; }
        if ch.is_control() { continue; }
        text.push(ch);
    }
    text
}

pub fn incoming(kind: &str, id: &str, preview: String) {
    let Some(app) = APP.get() else { return };
    // Target the main window only: the popup window listens for the same event
    // name but receives its payload via v1_show_notice, so a global broadcast
    // would paint the popup twice and double the pending count.
    let _ = app.emit_to("main", "qbird://notice", serde_json::json!({
        "kind": kind,
        "id": id,
        "preview": preview,
        "ts": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_secs()).unwrap_or(0),
    }));
}

/// An authenticated peer sent `ContactRemoved`: tell the open UI at once, so
/// an already-open conversation seals its composer instead of waiting for a
/// page reopen. No popup/tray flash — this is a trust-state change, not a chat.
pub fn contact_removed(peer: &str, at: i64) {
    let Some(app) = APP.get() else { return };
    let _ = app.emit_to("main", "qbird://contact-removed", serde_json::json!({
        "peer": peer,
        "at": at,
    }));
}

/// An authenticated peer is typing (direct chat: `group_id` is empty; group
/// chat: the peer is an active member of `group_id`). Ephemeral UI hint only:
/// no history row, no unread, no popup. The frontend times it out after ~3 s.
pub fn typing(peer: &str, group_id: &str) {
    let Some(app) = APP.get() else { return };
    let _ = app.emit_to("main", "qbird://typing", serde_json::json!({
        "peer": peer,
        "group_id": group_id,
    }));
}

/// Flashes the tray icon with the alert badge for a few seconds.
#[tauri::command]
pub fn v1_flash_tray(label: String) {
    let Some(tray) = TRAY.lock().ok().and_then(|slot| slot.clone()) else { return };
    let Some(alert) = ALERT_ICON.get().cloned() else { return };
    let app = tray.app_handle().clone();
    let base = app.default_window_icon().map(|icon| tauri::image::Image::new_owned(
        icon.rgba().to_vec(), icon.width(), icon.height()));
    let text = if label.trim().is_empty() { "Qbird 青鸟".to_string() } else { format!("Qbird · {} 发来消息", label.trim()) };
    let _ = tray.set_tooltip(Some(text.as_str()));
    std::thread::spawn(move || {
        for _ in 0..6 {
            let _ = tray.set_icon(Some(alert.clone()));
            std::thread::sleep(std::time::Duration::from_millis(350));
            if let Some(base) = base.as_ref() { let _ = tray.set_icon(Some(base.clone())); }
            std::thread::sleep(std::time::Duration::from_millis(350));
        }
        let _ = tray.set_tooltip(Some("Qbird 青鸟"));
    });
}

/// Flashes the taskbar/window button for new messages. Windows uses the native
/// `FlashWindowEx`; other platforms rely on the tray flash already in place.
/// Never flashes when the main window already has foreground focus.
#[tauri::command]
pub fn v1_flash_window(app: tauri::AppHandle) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            FlashWindowEx, GetForegroundWindow, FLASHWINFO, FLASHW_ALL, FLASHW_TIMERNOFG,
        };
        let Some(window) = app.get_webview_window("main") else { return };
        let Ok(hwnd) = window.hwnd() else { return };
        // Tauri returns the `windows` crate's HWND wrapper; windows-sys expects
        // the raw pointer, so unwrap it once for both the compare and the call.
        let raw = hwnd.0;
        if unsafe { GetForegroundWindow() } == raw { return; }
        let mut info = FLASHWINFO {
            cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
            hwnd: raw,
            dwFlags: FLASHW_ALL | FLASHW_TIMERNOFG,
            uCount: 0,
            dwTimeout: 0,
        };
        unsafe { FlashWindowEx(&mut info); }
    }
    #[cfg(not(windows))]
    let _ = app;
}

/// Places the popup at the bottom-right of the monitor's *work area*, so the
/// Windows taskbar never covers it.
fn position_notice(window: &tauri::WebviewWindow) {
    let monitor = window.current_monitor().ok().flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let size = window.outer_size().unwrap_or(tauri::PhysicalSize::new(360, 120));
    let area_x = area.position.x as f64 / scale;
    let area_y = area.position.y as f64 / scale;
    let area_w = area.size.width as f64 / scale;
    let area_h = area.size.height as f64 / scale;
    let win_w = size.width as f64 / scale;
    let win_h = size.height as f64 / scale;
    let x = area_x + area_w - win_w - 16.0;
    let y = area_y + area_h - win_h - 16.0;
    let _ = window.set_position(tauri::LogicalPosition::new(x, y));
}

#[tauri::command]
pub fn v1_show_notice(app: tauri::AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let Some(window) = app.get_webview_window("notice") else { return Ok(()) };
    position_notice(&window);
    // Dedicated event name: the main window listens on `qbird://notice` for real
    // incoming messages. Reusing that name here made the popup payload bounce
    // back into handleIncomingNotice, which called v1_show_notice again — an
    // endless loop (observed: 6000+ repaints, sender name clobbered).
    let _ = app.emit_to("notice", "qbird://notice-popup", payload);
    let _ = window.show();
    Ok(())
}

/// Resizes the popup to fit its current content and keeps it anchored to the
/// bottom-right corner. Called by the popup after each render.
#[tauri::command]
pub fn v1_resize_notice(app: tauri::AppHandle, height: f64) -> Result<(), String> {
    let Some(window) = app.get_webview_window("notice") else { return Ok(()) };
    let h = height.clamp(80.0, 560.0);
    let _ = window.set_size(tauri::LogicalSize::new(360.0, h));
    position_notice(&window);
    Ok(())
}

#[tauri::command]
pub fn v1_hide_notice(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("notice") { let _ = window.hide(); }
}

/// True when the main window is minimized or hidden (e.g. in the tray), i.e. the
/// user is not looking at it. `document.hasFocus()` only tells "unfocused", which
/// also covers "another app is in front" — raising the window there would steal
/// focus mid-task, so the DM raise path must gate on this real background state.
#[tauri::command]
pub fn v1_main_window_in_background(app: tauri::AppHandle) -> bool {
    match app.get_webview_window("main") {
        Some(window) => {
            window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true)
        }
        None => false,
    }
}

/// Opens the conversation behind a notice and brings the main window forward.
#[tauri::command]
pub fn v1_open_notice(app: tauri::AppHandle, payload: serde_json::Value) {
    if let Some(window) = app.get_webview_window("notice") { let _ = window.hide(); }
    // Task notifications open the task center at the given task instead of a chat.
    if payload.get("kind").and_then(|v| v.as_str()) == Some("task") {
        let task_id = payload.get("id").and_then(|v| v.as_str()).unwrap_or("").to_owned();
        let _ = app.emit_to("main", "qbird://open-tasks", serde_json::json!({ "id": task_id }));
        return;
    }
    crate::show_main_window(&app);
    let _ = app.emit_to("main", "qbird://open-chat", payload);
}
