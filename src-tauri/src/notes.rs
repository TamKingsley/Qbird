//! Tauri command layer for the experimental notes/todos feature.
//!
//! Talks only to `note_store::NoteStore` — never to the chat `Store` — so the
//! feature stays removable: drop this module, `note_store`, the two frontend
//! entry points and the four thin seams in the main app.
//!
//! Note: commands that create windows must be async. A sync command runs on
//! the main thread while a window build blocks waiting for the webview ready
//! event that only the main thread can deliver (deadlock, see
//! `app_state::v1_open_records_window`).

use crate::note_store::{NewNote, NoteImage, NoteItem, NotePatch, NoteStore};
use serde::Serialize;
use std::path::Path;
use tauri::Emitter;

/// Managed state. `None` means notes.db could not be opened: the feature is
/// disabled but the chat app keeps running. The store is behind a Mutex so the
/// managed state satisfies Tauri's `Send + Sync` requirement.
pub struct NoteState(pub Option<std::sync::Arc<std::sync::Mutex<NoteStore>>>);

fn store<'a>(
    state: &'a tauri::State<'_, NoteState>,
) -> Result<std::sync::MutexGuard<'a, NoteStore>, String> {
    let inner = state.0.as_ref().ok_or_else(|| "便签存储不可用".to_owned())?;
    inner.lock().map_err(|_| "便签存储不可用".to_owned())
}

#[derive(Serialize)]
pub struct NoteImagePreview {
    pub name: String,
    pub data_url: String,
}

#[tauri::command]
pub fn v1_notes_list(state: tauri::State<'_, NoteState>) -> Result<Vec<NoteItem>, String> {
    store(&state)?.list()
}

#[tauri::command]
pub fn v1_notes_get(state: tauri::State<'_, NoteState>, id: String) -> Result<Option<NoteItem>, String> {
    store(&state)?.get(&id)
}

#[tauri::command]
pub fn v1_notes_create(state: tauri::State<'_, NoteState>, input: NewNote) -> Result<NoteItem, String> {
    store(&state)?.create(&input)
}

#[tauri::command]
pub fn v1_notes_update(
    state: tauri::State<'_, NoteState>,
    id: String,
    patch: NotePatch,
) -> Result<NoteItem, String> {
    store(&state)?.update(&id, &patch)
}

#[tauri::command]
pub fn v1_notes_delete(state: tauri::State<'_, NoteState>, id: String) -> Result<(), String> {
    store(&state)?.delete(&id)
}

#[tauri::command]
pub fn v1_notes_set_done(
    state: tauri::State<'_, NoteState>,
    id: String,
    done: bool,
) -> Result<NoteItem, String> {
    store(&state)?.set_done(&id, done)
}

#[tauri::command]
pub fn v1_notes_save_image(
    state: tauri::State<'_, NoteState>,
    item_id: String,
    bytes: Vec<u8>,
    extension: String,
    file_name: Option<String>,
) -> Result<NoteImage, String> {
    let name = file_name.unwrap_or_default();
    store(&state)?.add_image_bytes(&item_id, &bytes, &extension, &name)
}

/// Copies an existing local file (a forwarded chat attachment, resolved by the
/// caller through `v1_attachment_for_forward`) into the note's folder.
#[tauri::command]
pub fn v1_notes_attach_from_path(
    state: tauri::State<'_, NoteState>,
    item_id: String,
    path: String,
    file_name: Option<String>,
) -> Result<NoteImage, String> {
    let source = Path::new(&path);
    let name = file_name
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            source
                .file_name()
                .map(|value| value.to_string_lossy().into_owned())
        })
        .unwrap_or_default();
    store(&state)?.attach_from_path(&item_id, source, &name)
}

#[tauri::command]
pub fn v1_notes_delete_image(state: tauri::State<'_, NoteState>, id: String) -> Result<(), String> {
    store(&state)?.delete_image(&id)
}

/// Serves a stored note image as a data URL, mirroring `v1_read_attachment`.
/// Bounded by the store's 16 MiB write limit so the IPC payload stays finite.
#[tauri::command]
pub fn v1_notes_image(
    state: tauri::State<'_, NoteState>,
    image_id: String,
) -> Result<Option<NoteImagePreview>, String> {
    let store = store(&state)?;
    for item in store.list()? {
        for image in item.images {
            if image.id != image_id {
                continue;
            }
            let extension = Path::new(&image.path)
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let mime = match extension.as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                "bmp" => "image/bmp",
                _ => return Ok(None),
            };
            let bytes = std::fs::read(&image.path).map_err(|_| "无法读取便签图片".to_owned())?;
            return Ok(Some(NoteImagePreview {
                name: image.file_name,
                data_url: format!("data:{mime};base64,{}", crate::files::base64_encode(&bytes)),
            }));
        }
    }
    Ok(None)
}

#[tauri::command]
pub fn v1_notes_snooze(state: tauri::State<'_, NoteState>, id: String, until: i64) -> Result<NoteItem, String> {
    store(&state)?.snooze(&id, until)
}

/// Durable write flush: called when the notes window closes.
#[tauri::command]
pub fn v1_notes_flush(state: tauri::State<'_, NoteState>) -> Result<(), String> {
    store(&state)?.checkpoint()
}

/// Opens (or focuses) the notes center window. Async for the same reason as
/// `v1_open_records_window`: a sync build on the main thread deadlocks.
/// `item_id` pre-selects one note (reminder "查看" jumps here).
#[tauri::command]
pub async fn v1_notes_open_window(app: tauri::AppHandle, item_id: Option<String>) -> Result<(), String> {
    use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
    const LABEL: &str = "notes";
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(id) = item_id {
            let _ = app.emit_to(LABEL, "qbird://notes-select", serde_json::json!({ "id": id }));
        }
        return Ok(());
    }
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|error| error.to_string())?;
    let url = match &item_id {
        Some(id) => format!("notes.html?id={id}"),
        None => "notes.html".to_owned(),
    };
    const SIZE_KEY: &str = "ui_win_notes";
    const DEF_W: f64 = 1000.0;
    const DEF_H: f64 = 680.0;
    const MIN_W: f64 = 720.0;
    const MIN_H: f64 = 480.0;
    let (saved_w, saved_h) = crate::app_state::saved_window_size(&app, SIZE_KEY)
        .unwrap_or((DEF_W, DEF_H));
    // Remembered size, clamped so a low-resolution screen is never fully covered.
    let (win_w, win_h) = crate::app_state::fit_window_to_work_area(
        &app, saved_w, saved_h, MIN_W, MIN_H,
    );
    let mut builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App(url.into()))
        .title("便签")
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
        crate::log_error!("创建便签窗口失败: {error}");
        error.to_string()
    })?;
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

fn sticky_label(id: &str) -> String {
    format!("sticky-{id}")
}

/// Opens (or focuses) a note's desktop-sticky window: always on top, out of
/// the taskbar. Marks the note pinned and restores its saved geometry.
#[tauri::command]
pub async fn v1_notes_open_sticky(
    app: tauri::AppHandle,
    state: tauri::State<'_, NoteState>,
    id: String,
) -> Result<(), String> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let label = sticky_label(&id);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let (x, y, w, h) = {
        let store = store(&state)?;
        let item = store.get(&id)?.ok_or_else(|| "便签不存在".to_owned())?;
        store.update(&id, &NotePatch { pin_desktop: Some(true), ..Default::default() })?;
        (item.win_x, item.win_y, item.win_w, item.win_h)
    };
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .map_err(|error| error.to_string())?;
    let mut builder = WebviewWindowBuilder::new(
        &app,
        &label,
        WebviewUrl::App(format!("sticky.html?id={id}").into()),
    )
    .title("便签")
    .inner_size(w.unwrap_or(320) as f64, h.unwrap_or(300) as f64)
    .min_inner_size(220.0, 180.0)
    .always_on_top(true)
    .skip_taskbar(true)
    .decorations(false)
    .resizable(true)
    .icon(icon)
    .map_err(|error| error.to_string())?;
    match (x, y) {
        (Some(x), Some(y)) => builder = builder.position(x as f64, y as f64),
        _ => {
            // First pin: park it to the right of the main window.
            if let Some(main) = app.get_webview_window("main") {
                if let (Ok(position), Ok(size)) = (main.outer_position(), main.outer_size()) {
                    builder = builder.position(
                        (position.x as f64) + (size.width as f64) - 360.0,
                        (position.y as f64) + 40.0,
                    );
                }
            }
        }
    }
    builder.build().map_err(|error| {
        crate::log_error!("创建桌面便签失败({label}): {error}");
        error.to_string()
    })?;
    Ok(())
}

/// Toggles whether a sticky window stays above all other windows. Persisted
/// choice lives in the frontend localStorage; this command only applies it.
#[tauri::command]
pub fn v1_notes_set_always_on_top(
    app: tauri::AppHandle,
    id: String,
    on_top: bool,
) -> Result<(), String> {
    use tauri::Manager;
    let window = app
        .get_webview_window(&sticky_label(&id))
        .ok_or_else(|| "便签窗口不存在".to_owned())?;
    window.set_always_on_top(on_top).map_err(|error| error.to_string())
}

/// Unpins: closes the sticky window and clears `pin_desktop`.
#[tauri::command]
pub async fn v1_notes_close_sticky(
    app: tauri::AppHandle,
    state: tauri::State<'_, NoteState>,
    id: String,
) -> Result<(), String> {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window(&sticky_label(&id)) {
        let _ = window.close();
    }
    store(&state)?.update(&id, &NotePatch { pin_desktop: Some(false), ..Default::default() })?;
    Ok(())
}

/// Persists the sticky window's current geometry (logical px) into the note.
/// The frontend calls this on move/resize, debounced.
#[tauri::command]
pub fn v1_notes_save_geometry(
    app: tauri::AppHandle,
    state: tauri::State<'_, NoteState>,
    id: String,
) -> Result<(), String> {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(&sticky_label(&id)) else {
        return Ok(());
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let position = window.outer_position().map_err(|error| error.to_string())?;
    let size = window.outer_size().map_err(|error| error.to_string())?;
    store(&state)?.update(
        &id,
        &NotePatch {
            win_x: Some((position.x as f64 / scale).round() as i64),
            win_y: Some((position.y as f64 / scale).round() as i64),
            win_w: Some((size.width as f64 / scale).round() as i64),
            win_h: Some((size.height as f64 / scale).round() as i64),
            ..Default::default()
        },
    )?;
    Ok(())
}

/// Reopens the sticky windows whose notes are still pinned. Runs once from
/// `lib.rs` setup, right after the main window exists.
pub fn restore_sticky_windows(app: &tauri::AppHandle, state: &NoteState) {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let Some(inner) = state.0.as_ref() else { return };
    let Ok(store) = inner.lock() else { return };
    let Ok(items) = store.list() else { return };
    for item in items.iter().filter(|item| item.pin_desktop) {
        let label = sticky_label(&item.id);
        if app.get_webview_window(&label).is_some() {
            continue;
        }
        let icon = match tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png")) {
            Ok(icon) => icon,
            Err(_) => continue,
        };
        let built = WebviewWindowBuilder::new(
            app,
            &label,
            WebviewUrl::App(format!("sticky.html?id={}", item.id).into()),
        )
        .title("便签")
        .inner_size(item.win_w.unwrap_or(320) as f64, item.win_h.unwrap_or(300) as f64)
        .min_inner_size(220.0, 180.0)
        .always_on_top(true)
        .skip_taskbar(true)
        .decorations(false)
        .resizable(true)
        .icon(icon);
        let Ok(mut builder) = built else {
            crate::log_error!("恢复桌面便签失败({label}): 图标无效");
            continue;
        };
        if let (Some(x), Some(y)) = (item.win_x, item.win_y) {
            builder = builder.position(x as f64, y as f64);
        }
        if builder.build().is_err() {
            crate::log_error!("恢复桌面便签失败({label})");
        }
    }
}

/// Reads/writes the standalone notes export file chosen by the user in the
/// notes window. Kept deliberately narrow (JSON, bounded size) so the frontend
/// can back up notes and reminders without a general-purpose filesystem API.
#[tauri::command]
pub fn v1_notes_read_json(path: String) -> Result<String, String> {
    let path = Path::new(&path);
    if path.extension().and_then(|value| value.to_str()) != Some("json") {
        return Err("便签备份文件必须是 .json".to_owned());
    }
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err("便签备份文件过大".to_owned());
    }
    String::from_utf8(bytes).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn v1_notes_write_json(path: String, content: String) -> Result<(), String> {
    let path = Path::new(&path);
    if path.extension().and_then(|value| value.to_str()) != Some("json") {
        return Err("便签备份文件必须是 .json".to_owned());
    }
    if content.len() > 64 * 1024 * 1024 {
        return Err("便签数据超过备份大小限制".to_owned());
    }
    std::fs::write(path, content).map_err(|error| error.to_string())
}

/// Raises the main window and hands the conversation/message target to it.
/// The backend is used here (instead of a window-to-window emit) so the event
/// survives the main window being hidden in the tray.
#[tauri::command]
pub fn v1_notes_goto_message(
    app: tauri::AppHandle,
    kind: String,
    id: String,
    message_id: String,
    name: String,
) -> Result<(), String> {
    crate::show_main_window(&app);
    app.emit_to(
        "main",
        "qbird://goto-message",
        serde_json::json!({
            "kind": kind,
            "id": id,
            "messageId": message_id,
            "name": name,
        }),
    )
    .map_err(|error| error.to_string())
}
