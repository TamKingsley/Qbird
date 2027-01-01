pub mod address;
pub mod app_state;
pub mod avatar;
pub mod base64;
pub mod network_info;
pub mod note_store;
pub mod task_store;
pub mod task_sync;
pub mod task_sync_net;
pub mod moments_store;
pub mod moments_sync;
mod notes;
mod tasks;
mod moments;
mod notes_reminder;
pub mod qroost;
pub mod notice;
mod titlebar;
mod tray_lang;
pub mod plugins;
pub mod backup;
pub mod user_archive;
pub mod data_archive;
mod auto_address;
pub mod certificate;
pub mod capture;
pub mod window_pick;
pub mod chat_transport;
pub mod chatfile;
pub mod diagnostics;
pub mod discovery;
pub mod files;
pub mod identity;
pub mod lock;
pub mod logging;
pub mod probe;
pub mod probe_service;
pub mod protocol;
pub mod retry_queue;
pub mod reveal;
pub mod shake;
pub mod stickers;
pub mod update_source;
pub mod voice;
pub mod scan;
pub mod storage;
pub mod tls;

// The library test executable does not inherit Tauri's application manifest.
// Common Controls v6 is required for TaskDialogIndirect on Windows.
#[cfg(all(test, target_os = "windows", target_env = "msvc"))]
core::arch::global_asm!(r#"
    .section .drectve
    .ascii " /MANIFEST:EMBED"
    .ascii " /MANIFESTDEPENDENCY:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\""
"#);

use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager, WindowEvent};

/// Keeps the tray icon alive: the icon is removed as soon as the last handle drops.
pub struct TrayHandle(#[allow(dead_code)] tauri::tray::TrayIcon<tauri::Wry>);

pub(crate) fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Reads the saved close behavior. A missing or unreadable value falls back to
/// asking, so a corrupt setting can never trap the user inside the app.
fn saved_close_action(app: &tauri::AppHandle) -> String {
    let state = app.state::<app_state::AppState>();
    let Ok(store) = state.store.lock() else { return "ask".to_owned() };
    store.get_setting(app_state::CLOSE_ACTION_KEY).ok().flatten().unwrap_or_else(|| "ask".to_owned())
}

/// Tray icon with a menu to reopen the window or quit while it is hidden.
fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let lang = tray_lang::read_language_pub(app);
    let (tooltip, _, _) = tray_lang::tray_texts(&lang);
    let menu = tray_lang::build_tray_menu(app, &lang)?;
    let mut builder = TrayIconBuilder::with_id("qbird-tray")
        .tooltip(tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
        notice::set_alert_icon(icon);
    }
    let tray = builder.build(app)?;
    notice::set_tray(tray.clone());
    let _ = app.manage(TrayHandle(tray));
    Ok(())
}

/// The window is never closed by the default handler: either the saved behavior is
/// applied directly, or the frontend is asked to show the tray/quit prompt.
fn install_close_behavior(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    let handle = app.clone();
    window.on_window_event(move |event| {
        let WindowEvent::CloseRequested { api, .. } = event else { return };
        api.prevent_close();
        match saved_close_action(&handle).as_str() {
            "quit" => handle.exit(0),
            "tray" => {
                if let Some(window) = handle.get_webview_window("main") { let _ = window.hide(); }
            }
            _ => {
                show_main_window(&handle);
                let _ = handle.emit(app_state::CLOSE_REQUESTED_EVENT, ());
            }
        }
    });
}

/// Marker written into the install directory by the NSIS installer. Its presence
/// makes the executable keep its data in `<install dir>\data` instead of the
/// per-user app data directory, so the chosen install path is also the data path.
pub const PORTABLE_MARKER: &str = "qbird.portable";
const PORTABLE_DATA_DIR: &str = "data";

/// Resolve the data directory for release builds.
/// - A bare `qbird.exe` without the marker keeps using the per-user app data dir.
/// - An installed build (marker present) uses `<exe dir>\data`.
/// First start of an installed build copies identity and database from the old
/// per-user location once, without deleting the original files.
fn resolve_data_dir(exe_dir: &Path, default_dir: PathBuf) -> std::io::Result<PathBuf> {
    if !exe_dir.join(PORTABLE_MARKER).is_file() {
        return Ok(default_dir);
    }
    let data_dir = exe_dir.join(PORTABLE_DATA_DIR);
    std::fs::create_dir_all(&data_dir)?;
    // The install directory is the data directory, so an unwritable install must
    // fail loudly instead of silently losing every write later.
    let probe = data_dir.join(".qbird-write-test");
    std::fs::write(&probe, b"probe").map_err(|error| std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        format!("安装目录不可写：{}。请把 Qbird 安装到当前用户可写的目录后重试（{error}）", data_dir.display()),
    ))?;
    let _ = std::fs::remove_file(&probe);
    migrate_legacy_data(&default_dir, &data_dir);
    Ok(data_dir)
}

/// Copy a previous per-user identity and database into a fresh install data dir.
/// Attachments keep their absolute paths, so they stay readable from the old
/// location; they are deliberately not copied to keep first start fast.
fn migrate_legacy_data(legacy: &Path, target: &Path) {
    let migrated = target.join("qbird.sqlite3");
    if migrated.exists() { return; }
    let legacy_db = legacy.join("qbird.sqlite3");
    let legacy_identity = legacy.join("identity.bin");
    // A database without its identity would start in the "identity missing" error
    // state, so migrate only complete pairs.
    if !legacy_db.is_file() || !legacy_identity.is_file() { return; }
    let copy_stickers = || -> std::io::Result<()> {
        let source = legacy.join("stickers");
        let dest = target.join("stickers");
        if !source.is_dir() { return Ok(()); }
        std::fs::create_dir_all(&dest)?;
        for entry in std::fs::read_dir(&source)? {
            let entry = entry?;
            if entry.file_type()?.is_file() {
                std::fs::copy(entry.path(), dest.join(entry.file_name()))?;
            }
        }
        Ok(())
    };
    crate::log_info!("从旧位置迁移数据: {} -> {}", legacy.display(), target.display());
    let result = std::fs::copy(&legacy_identity, target.join("identity.bin"))
        .and_then(|_| std::fs::copy(&legacy_db, &migrated))
        .and_then(|_| copy_stickers());
    match result {
        Ok(()) => {
            // Remember where the data came from so the UI can explain why a fresh
            // install already shows old records.
            let _ = std::fs::write(target.join("migration-source.txt"), legacy.to_string_lossy().as_bytes());
        }
        Err(_) => {
            // Never leave a half migration: a copied database without a usable identity
            // would block startup.
            let _ = std::fs::remove_file(target.join("identity.bin"));
            let _ = std::fs::remove_file(&migrated);
            crate::log_error!("迁移旧数据失败，已回滚");
        }
    }
}

/// A second launch must never become a second instance: it would add another main
/// window, another tray icon, and another listener that competes for the same data
/// directory. The plugin keeps a named lock (`<identifier>-sim`) for the running
/// process, and a later launch forwards its arguments to the first instance and
/// exits before any window, tray or listener exists.
fn single_instance_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_single_instance::init(|app, _args, _cwd| {
        crate::log_info!("检测到 Qbird 已在运行，唤起已有窗口并退出新进程");
        show_main_window(app);
    })
}

pub fn run() {
    tauri::Builder::default()
        // Registered before every other plugin and before `setup`: the guard has to
        // abort a duplicate launch while the data directory and the tray are still
        // untouched.
        .plugin(single_instance_plugin())
        .plugin(tauri_plugin_dialog::init())
        // Plugin frames are loaded from their own URL rather than `srcdoc`: a
        // `srcdoc` document inherits the app policy below and would run with the
        // plugin's inline script stripped. Every response here carries its own
        // narrowed policy instead (no network, no navigation, no forms).
        .register_uri_scheme_protocol(crate::plugins::PROTOCOL, |ctx, request| {
            use std::borrow::Cow;
            use tauri::Manager;
            let empty: Cow<'static, [u8]> = Cow::Borrowed(&[]);
            let dir = ctx.app_handle().try_state::<app_state::AppState>().map(|state| state.plugin_data_dir());
            let Some(dir) = dir else {
                return tauri::http::Response::builder().status(503).body(empty).unwrap();
            };
            match crate::plugins::serve(&dir, request.uri().path()) {
                Ok(served) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", served.content_type)
                    .header("Content-Security-Policy", crate::plugins::PLUGIN_CSP)
                    .header("X-Content-Type-Options", "nosniff")
                    .header("Cache-Control", "no-store")
                    .body(Cow::Owned(served.body))
                    .unwrap_or_else(|_| tauri::http::Response::builder().status(500).body(empty).unwrap()),
                Err(error) => {
                    // A refused entry looks like a blank frame to the user, so the
                    // reason has to land in the log to be diagnosable.
                    crate::log_warn!("插件资源请求被拒绝: {} ({})", request.uri().path(), error);
                    tauri::http::Response::builder()
                        .status(404)
                        .header("Content-Type", "text/plain; charset=utf-8")
                        .body(empty)
                        .unwrap_or_else(|_| tauri::http::Response::new(Cow::Borrowed(&[])))
                }
            }
        })
        // Serves the pending capture to the overlay as an image response keyed
        // by capture id. The pixels never cross the IPC bridge as base64, which
        // used to add hundreds of milliseconds to every capture.
        .register_uri_scheme_protocol("qbird-shot", |ctx, request| {
            use std::borrow::Cow;
            use tauri::Manager;
            let empty: Cow<'static, [u8]> = Cow::Borrowed(&[]);
            let served = ctx.app_handle().try_state::<app_state::AppState>().and_then(|state| {
                let id = request.uri().path().trim_start_matches('/').parse::<u64>().ok()?;
                state.served_capture(id)
            });
            match served {
                Some((mime, body)) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", mime)
                    .header("Cache-Control", "no-store")
                    // The overlay draws the shot onto a canvas and exports it; the
                    // protocol host differs from the page origin, so without CORS
                    // the canvas is tainted and every confirm fails silently.
                    .header("Access-Control-Allow-Origin", "*")
                    .body(Cow::Owned(body))
                    .unwrap_or_else(|_| tauri::http::Response::builder().status(500).body(empty).unwrap()),
                None => tauri::http::Response::builder().status(404).body(empty).unwrap(),
            }
        })
        .setup(|app| {
            // Warm the capture overlay shortly after startup so the first
            // screenshot does not pay the WebView2 window-creation cost.
            app_state::prewarm_capture_window(app.handle());
            let default_dir = app.path().app_data_dir()?;
            let resolved = match std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)) {
                Some(exe_dir) => resolve_data_dir(&exe_dir, default_dir.clone())?,
                None => default_dir.clone(),
            };
            // Debug-only override for isolated desktop acceptance; release builds ignore it.
            #[cfg(debug_assertions)]
            let dir = std::env::var_os("QBIRD_TEST_DATA_DIR")
                .filter(|value| !value.is_empty()).map(std::path::PathBuf::from).unwrap_or(resolved);
            #[cfg(not(debug_assertions))]
            let dir = resolved;
            logging::init(&dir.join("logs"));
            crate::log_info!("数据目录: {}", dir.display());
            let state = match app_state::AppState::initialize(&dir) {
                Ok(state) => state,
                Err(error) => {
                    crate::log_error!("AppState 初始化失败: {error}");
                    return Err(Box::new(std::io::Error::other(error.to_string())));
                }
            };
            app.manage(state);
            // Notes/todos are experimental and isolated: a broken notes.db
            // disables the feature instead of taking the chat app down.
            match note_store::NoteStore::open_or_isolate(&dir) {
                Ok(store) => {
                    let shared = std::sync::Arc::new(std::sync::Mutex::new(store));
                    notes_reminder::spawn(app.handle().clone(), std::sync::Arc::clone(&shared));
                    let state = notes::NoteState(Some(shared));
                    app.manage(state);
                }
                Err(error) => {
                    crate::log_error!("便签存储不可用: {error}");
                    app.manage(notes::NoteState(None));
                }
            }

            // Tasks are experimental and isolated like notes: a broken tasks.db
            // disables only this feature instead of taking the chat app down.
            match task_store::TaskStore::open_or_isolate(&dir) {
                Ok(store) => {
                    let shared = std::sync::Arc::new(std::sync::Mutex::new(store));
                    task_sync_net::install(std::sync::Arc::clone(&shared), app.handle().clone());
                    task_sync_net::spawn_flusher();
                    app.manage(tasks::TaskState(Some(shared)));
                }
                Err(error) => {
                    crate::log_error!("任务存储不可用: {error}");
                    app.manage(tasks::TaskState(None));
                }
            }

            // Friend circle is experimental and isolated like tasks. Only the
            // author's own moments are persisted; peers keep a volatile cache
            // managed by moments_sync. A broken db disables only this feature.
            match moments_store::MomentsStore::open_or_isolate(&dir) {
                Ok(store) => {
                    let shared = std::sync::Arc::new(std::sync::Mutex::new(store));
                    moments_sync::install(std::sync::Arc::clone(&shared), app.handle().clone());
                    app.manage(moments::MomentsState(Some(shared)));
                }
                Err(error) => {
                    crate::log_error!("好友圈存储不可用: {error}");
                    app.manage(moments::MomentsState(None));
                }
            }

            // Create the main window only after AppState is managed: the config-created
            // windows used to race with the frontend's first invoke (state() before
            // manage() panics), which is the release-build flash crash on slower disks.
            {
                use tauri::{WebviewUrl, WebviewWindowBuilder};
                // 920px is the width where the rail (70), conversation list
                // (250), chat floor (320) and an open info drawer (240+) still
                // fit side by side. A narrower window used to push the drawer
                // past the edge, where .workspace clipped it. The 600px height
                // floor keeps the full rail (avatar, up to seven nav entries,
                // brand and the lock/menu cluster) visible without squashing
                // the avatar or clipping the bottom buttons.
                let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Qbird").inner_size(1100.0, 740.0).min_inner_size(920.0, 600.0)
                    .build().map_err(|error| Box::new(std::io::Error::other(error.to_string())))?;
                let _ = window.set_focus();

                // The notice popup is created once at startup and kept hidden. The
                // frontend used to call v1_show_notice on a window that never existed,
                // so the default "popup" mode silently did nothing.
                let notice = WebviewWindowBuilder::new(app, "notice", WebviewUrl::App("notify.html".into()))
                    .title("Qbird 提醒")
                    .inner_size(360.0, 132.0)
                    .decorations(false)
                    .resizable(false)
                    .always_on_top(true)
                    .skip_taskbar(true)
                    .transparent(true)
                    .visible(false)
                    .build().map_err(|error| Box::new(std::io::Error::other(error.to_string())))?;
                let _ = notice.set_focusable(false);
            }
            crate::log_info!("启动监听与守护线程已安排");
            app_state::start_listener_on_launch(app.handle().clone());
            app_state::watch_listener(app.handle().clone());
            setup_tray(app.handle())?;
            notice::attach(app.handle().clone());
            qroost::install(app.handle().clone());
            shake::attach(app.handle().clone());
            install_close_behavior(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_state::identity_fingerprint,
            app_state::v1_task_identity_status,
            app_state::v1_task_resend_to,
            app_state::v1_identity_id,
            app_state::v1_profile,
            app_state::v1_set_profile,
            app_state::v1_set_username,
            app_state::v1_onboarding_state,
            app_state::v1_complete_onboarding,
            app_state::v1_network_settings,
            app_state::v1_file_accept_settings,
            app_state::v1_set_file_accept_policy,
            app_state::v1_remember_file_source,
            app_state::v1_hold_file_transfer,
            app_state::v1_resume_file_transfer,
            app_state::v1_forget_file_sources,
            app_state::v1_file_recv_settings,
            app_state::v1_set_file_recv_dir,
            app_state::v1_set_file_recv_layout,
            app_state::v1_recv_layout_preview,
            app_state::v1_file_offer_requests,
            app_state::v1_group_file_offer_requests,
            app_state::v1_pending_file_offers,
            app_state::v1_resolve_file_offer,
            titlebar::v1_set_titlebar_dark,
            app_state::v1_begin_capture,
            app_state::v1_capture_trace,
            app_state::v1_capture_current,
            app_state::v1_capture_windows,
            app_state::v1_end_capture,
            app_state::v1_save_temp_image,
            app_state::v1_save_capture_as,
            app_state::v1_experiment_settings,
            app_state::v1_set_experiment_settings,
            notes::v1_notes_list,
            notes::v1_notes_get,
            notes::v1_notes_create,
            notes::v1_notes_update,
            notes::v1_notes_delete,
            notes::v1_notes_set_done,
            notes::v1_notes_save_image,
            notes::v1_notes_attach_from_path,
            notes::v1_notes_delete_image,
            notes::v1_notes_image,
            notes::v1_notes_read_json,
            notes::v1_notes_write_json,
            notes::v1_notes_snooze,
            notes::v1_notes_flush,
            notes::v1_notes_open_window,
            notes::v1_notes_goto_message,
            tasks::v1_tasks_list,
            tasks::v1_tasks_deleted,
            tasks::v1_tasks_mine,
            tasks::v1_tasks_get,
            tasks::v1_tasks_create,
            tasks::v1_tasks_update,
            tasks::v1_tasks_delete,
            tasks::v1_tasks_restore,
            tasks::v1_tasks_members,
            tasks::v1_tasks_role,
            tasks::v1_tasks_add_member,
            tasks::v1_tasks_remove_member,
            tasks::v1_tasks_events,
            tasks::v1_tasks_activity_by_day,
            tasks::v1_tasks_receive_event,
            tasks::v1_tasks_open_window,
            tasks::v1_tasks_comment_add,
            tasks::v1_tasks_comments,
            tasks::v1_tasks_comment_edit,
            tasks::v1_tasks_comment_delete,
            tasks::v1_tasks_subtask_add,
            tasks::v1_tasks_subtask_update,
            tasks::v1_tasks_set_approver,
            tasks::v1_tasks_subtasks,
            tasks::v1_tasks_subtask_toggle,
            tasks::v1_tasks_subtask_progress,
            tasks::v1_tasks_link_add,
            tasks::v1_tasks_links,
            tasks::v1_tasks_link_remove,
            tasks::v1_tasks_export,
            tasks::v1_tasks_import,
            tasks::v1_tasks_export_to,
            tasks::v1_tasks_import_from,
            tasks::v1_tasks_export_report,
            tasks::v1_tasks_export_report_html,
            tasks::v1_tasks_report_html,
            tasks::v1_tasks_transfer,
            moments::v1_moments_settings,
            moments::v1_moments_set_settings,
            moments::v1_moments_list,
            moments::v1_moments_publish,
            moments::v1_moments_set_visibility,
            moments::v1_moments_delete,
            moments::v1_moments_react,
            moments::v1_moments_delete_comment,
            moments::v1_moments_refresh,
            moments::v1_moments_mark_seen,
            moments::v1_moments_image_path,
            moments::v1_moments_read_image,
            moments::v1_moments_convert_heic,
            moments::v1_moments_original_image,
            moments::v1_moments_cached_image,
            moments::v1_moments_request_image,
            moments::v1_moments_export,
            moments::v1_moments_inspect_archive,
            moments::v1_moments_import_archive,
            moments::v1_moments_open_window,
            qroost::v1_qroost_list_shares,
            qroost::v1_qroost_create_share,
            qroost::v1_qroost_update_share,
            qroost::v1_qroost_delete_share,
            qroost::v1_qroost_open_share_dir,
            qroost::v1_qroost_grants,
            qroost::v1_qroost_set_grant,
            qroost::v1_qroost_remove_grant,
            qroost::v1_qroost_open_window,
            qroost::v1_qroost_refresh_received,
            qroost::v1_qroost_browse,
            qroost::v1_qroost_download,
            qroost::v1_qroost_open_file,
            qroost::v1_qroost_upload_local,
            qroost::v1_qroost_upload,
            app_state::v1_scan_blacklist,
            app_state::v1_set_scan_blacklist,
            app_state::v1_scan_range,
            app_state::v1_set_network_settings,
            app_state::v1_list_plugins,
            app_state::v1_plugins_master,
            app_state::v1_set_plugins_master,
            app_state::v1_install_plugin,
            app_state::v1_set_plugin_enabled,
            app_state::v1_set_plugin_extension_enabled,
            app_state::v1_remove_plugin,
            app_state::v1_plugin_preview,
            app_state::v1_local_preview,
            app_state::v1_attachment_base64,
            app_state::v1_group_attachment_base64,
            app_state::v1_attachment_bytes,
            app_state::v1_voice_bytes,
            app_state::v1_group_attachment_bytes,
            app_state::v1_open_external_url,
            update_source::v1_fetch_cnb_releases,
            app_state::v1_hover_settings,
            app_state::v1_set_hover_settings,
            app_state::v1_contact_network,
            app_state::v1_image_open_mode,
            app_state::v1_set_image_open_mode,
            app_state::v1_file_open_mode,
            app_state::v1_set_file_open_mode,
            app_state::v1_window_settings,
            app_state::v1_set_window_settings,
            app_state::v1_resolve_window_close,
            app_state::v1_composer_settings,
            app_state::v1_list_stickers,
            app_state::v1_add_sticker,
            app_state::v1_add_sticker_from_message,
            app_state::v1_add_group_sticker_from_message,
            app_state::v1_sticker_bytes,
            app_state::v1_sticker_path,
            app_state::v1_remove_sticker,
            app_state::v1_reveal_stickers_dir,
            app_state::v1_sticker_groups,
            app_state::v1_create_sticker_group,
            app_state::v1_remove_sticker_group,
            app_state::v1_set_sticker_group,
            app_state::v1_sticker_assignments,
            app_state::v1_export_stickers,
            app_state::v1_import_stickers,
            app_state::v1_set_composer_settings,
            app_state::v1_export_chat_archive,
            app_state::v1_import_chat_archive,
            app_state::v1_team_profile,
            app_state::v1_set_team_name,
            app_state::v1_team_logo,
            app_state::v1_set_team_logo,
            app_state::v1_clear_team_logo,
            app_state::v1_avatar,
            app_state::v1_peer_avatar,
            app_state::v1_fetch_peer_avatar,
            app_state::v1_set_avatar,
            app_state::v1_clear_avatar,
            app_state::v1_read_image_file,
            app_state::v1_set_contact_profile,
            app_state::v1_search_contacts,
            app_state::v1_list_contacts,
            app_state::v1_list_removed_contacts,
            app_state::v1_contact_trust_state,
            app_state::v1_accept_contact,
            app_state::v1_decline_contact,
            app_state::v1_contact_presence,
            app_state::v1_confirm_contact,
            app_state::v1_add_contact,
            app_state::v1_contact_sync_settings,
            app_state::v1_announce_contact,
            app_state::v1_set_contact_sync,
            app_state::v1_set_contact_address,
            app_state::v1_contact_address,
            app_state::v1_list_messages,
            app_state::v1_open_direct,
            app_state::v1_hide_direct,
            app_state::v1_list_direct,
            app_state::v1_queue_direct,
            app_state::v1_queue_forward_direct,
            app_state::v1_queue_direct_file,
            app_state::v1_queue_voice,
            app_state::v1_file_progress,
            app_state::v1_read_attachment,
            app_state::v1_read_text_attachment,
            app_state::v1_read_group_text_attachment,
            app_state::v1_workspace_state,
            app_state::v1_set_workspace_state,
            app_state::v1_open_attachment,
            app_state::v1_open_group_attachment,
            app_state::v1_reveal_attachment,
            app_state::v1_attachment_for_forward,
            app_state::v1_storage_usage,
            app_state::v1_create_backup,
            app_state::v1_inspect_backup,
            app_state::v1_restore_backup,
            app_state::v1_export_user_archive,
            app_state::v1_inspect_user_archive,
            app_state::v1_import_user_archive,
            app_state::v1_data_archive_export,
            app_state::v1_data_archive_import,
            app_state::v1_set_storage_quota,
            app_state::v1_deliver_direct,
            app_state::v1_send_shake,
            app_state::v1_send_typing,
            shake::v1_shake_window,
            app_state::v1_flush_direct,
            app_state::v1_open_self,
            app_state::v1_hide_self,
            app_state::v1_list_conversations,
            app_state::v1_delete_messages,
            app_state::v1_close_current_window,
            app_state::v1_open_records_window,
            app_state::v1_open_files_window,
            app_state::v1_list_conversation_files,
            app_state::v1_list_all_files,
            app_state::v1_file_conversations,
            app_state::v1_save_attachment_as,
            app_state::v1_files_goto_message,
            app_state::v1_files_open_preview,
            app_state::v1_list_self_messages,
            app_state::v1_send_self,
            app_state::v1_discovery_snapshot,
            app_state::v1_refresh_listener,
            app_state::v1_lan_people,
            app_state::v1_start_probe_service,
            app_state::v1_start_chat_service,
            app_state::v1_stop_probe_service,
            app_state::v1_probe_status,
            app_state::v1_network_diagnostics,
            app_state::v1_network_repair,
            app_state::v1_space_diagnostics,
            app_state::v1_read_logs,
            app_state::v1_chat_display_settings,
            app_state::v1_list_export_targets,
            app_state::v1_remove_contact,
            app_state::v1_peer_removed_at,
            app_state::v1_export_chat_archives,
            app_state::v1_set_chat_display,
            app_state::v1_ui_pref,
            app_state::v1_set_ui_pref,
            app_state::v1_migration_notice,
            app_state::v1_open_logs_dir,
            app_state::v1_create_group,
            app_state::v1_list_groups,
            app_state::v1_list_left_groups,
            app_state::v1_open_group_history,
            app_state::v1_group_invitations,
            app_state::v1_accept_group_invitation,
            app_state::v1_decline_group_invitation,
            app_state::v1_group_settings,
            app_state::v1_set_group_auto_join,
            app_state::v1_list_group_members,
            app_state::v1_open_group,
            app_state::v1_hide_group,
            app_state::v1_set_group_hidden,
            app_state::v1_set_conversation_muted,
            app_state::v1_set_conversation_pinned,
            app_state::v1_mark_conversation_unread,
            app_state::v1_queue_group,
            app_state::v1_queue_forward_group,
            app_state::v1_forward_entries,
            app_state::v1_forward_message_ids,
            app_state::v1_forward_thumbnail,
            app_state::v1_group_forward_thumbnail,
            app_state::v1_queue_direct_images,
            app_state::v1_queue_group_images,
            app_state::v1_queue_direct_mixed,
            app_state::v1_queue_group_mixed,
            app_state::v1_image_batches,
            app_state::v1_queue_group_file,
            app_state::v1_group_file_progress,
            app_state::v1_group_attachment_path,
            app_state::v1_read_group_attachment,
            app_state::v1_reveal_group_attachment,
            app_state::v1_group_attachment_for_forward,
            app_state::v1_transfer_group_owner,
            app_state::v1_group_notice,
            app_state::v1_set_group_notice,
            app_state::v1_dissolve_group,
            app_state::v1_search_direct,
            app_state::v1_clear_direct_history,
            app_state::v1_shared_groups,
            app_state::v1_search_group,
            app_state::v1_search_all,
            app_state::v1_search_chat_history,
            app_state::v1_system_idle_seconds,
            app_state::v1_lock_status,
            app_state::v1_lock_now,
            app_state::v1_set_lock_password,
            app_state::v1_set_lock_idle,
            app_state::v1_unlock,
            app_state::v1_list_group,
            app_state::v1_group_avatar,
            app_state::v1_set_group_avatar,
            app_state::v1_fetch_group_avatar,
            app_state::v1_search_groups,
            app_state::v1_request_join_group,
            app_state::v1_join_requests,
            app_state::v1_resolve_join_request,
            app_state::v1_add_group_member,
            app_state::v1_add_group_members,
            app_state::v1_set_group_admin,
            app_state::v1_group_history_preview,
            app_state::v1_sync_group_history,
            app_state::v1_group_sync_banner,
            app_state::v1_dismiss_group_sync_banner,
            app_state::v1_remove_group_member,
            app_state::v1_leave_group,
            app_state::v1_recall_message,
            app_state::v1_cancel_file_transfer,
            app_state::v1_list_dissolved_groups,
            app_state::v1_delete_group_history,
            app_state::v1_contact_requests,
            app_state::v1_sync_contact_requests,
            app_state::v1_respond_contact_request,
            app_state::v1_withdraw_contact_request,
            app_state::v1_lan_visibility,
            app_state::v1_set_lan_visibility,
            app_state::v1_notice_settings,
            tray_lang::v1_get_language,
            tray_lang::v1_set_language,
            app_state::v1_set_notice_settings,
            notice::v1_flash_tray,
            notice::v1_flash_window,
            notice::v1_show_notice,
            notice::v1_resize_notice,
            notice::v1_hide_notice,
            notice::v1_open_notice,
            notice::v1_main_window_in_background,
            app_state::v1_probe_peer
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Qbird");
}

#[cfg(test)]
mod data_dir_tests {
    use super::*;

    fn scratch(label: &str) -> PathBuf {
        let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("data-dir-tests").join(format!(
            "{label}-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    #[test]
    fn marker_moves_data_next_to_the_executable_and_migrates_once() {
        let base = scratch("portable");
        let exe = base.join("app");
        let legacy = base.join("legacy");
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::create_dir_all(legacy.join("stickers")).unwrap();
        std::fs::write(legacy.join("identity.bin"), b"key").unwrap();
        std::fs::write(legacy.join("qbird.sqlite3"), b"v1").unwrap();
        std::fs::write(legacy.join("stickers").join("a.png"), b"png").unwrap();

        // Without the marker a bare exe keeps using the per-user directory.
        assert_eq!(resolve_data_dir(&exe, legacy.clone()).unwrap(), legacy);

        std::fs::write(exe.join(PORTABLE_MARKER), b"portable").unwrap();
        let data = resolve_data_dir(&exe, legacy.clone()).unwrap();
        assert_eq!(data, exe.join(PORTABLE_DATA_DIR));
        assert_eq!(std::fs::read(data.join("identity.bin")).unwrap(), b"key");
        assert_eq!(std::fs::read(data.join("qbird.sqlite3")).unwrap(), b"v1");
        assert_eq!(std::fs::read(data.join("stickers").join("a.png")).unwrap(), b"png");

        // A second start must never overwrite the live database.
        std::fs::write(data.join("qbird.sqlite3"), b"v2").unwrap();
        resolve_data_dir(&exe, legacy.clone()).unwrap();
        assert_eq!(std::fs::read(data.join("qbird.sqlite3")).unwrap(), b"v2");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn migration_is_skipped_without_a_complete_identity_and_database_pair() {
        let base = scratch("incomplete");
        let exe = base.join("app");
        let legacy = base.join("legacy");
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("qbird.sqlite3"), b"v1").unwrap();
        std::fs::write(exe.join(PORTABLE_MARKER), b"portable").unwrap();

        let data = resolve_data_dir(&exe, legacy.clone()).unwrap();
        assert!(!data.join("qbird.sqlite3").exists());
        assert!(!data.join("identity.bin").exists());

        let _ = std::fs::remove_dir_all(&base);
    }
}
