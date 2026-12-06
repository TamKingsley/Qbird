//! Native titlebar theming.
//!
//! Tauri's `setTheme` routes through tao, which on Windows occasionally leaves
//! the caption bar on its previous colour once a window is already visible —
//! most visibly when the system is in dark mode but the app is set to light.
//! Setting `DWMWA_USE_IMMERSIVE_DARK_MODE` directly is the same switch
//! Explorer uses for its own windows and takes effect immediately.

/// Applies `dark` to every app window except the capture overlay, which is
/// undecorated and deliberately dark while a selection is in progress.
#[tauri::command]
pub fn v1_set_titlebar_dark(app: tauri::AppHandle, dark: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri::Manager;
        for window in app.webview_windows().values() {
            if window.label() == "capture" {
                continue;
            }
            apply_dark_titlebar(window, dark);
        }
    }
    #[cfg(not(windows))]
    let _ = (app, dark);
    Ok(())
}

#[cfg(windows)]
fn apply_dark_titlebar(window: &tauri::WebviewWindow, dark: bool) {
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;

    let Ok(hwnd) = window.hwnd() else { return };
    // Tauri returns the `windows` crate's HWND wrapper; windows-sys wants the
    // raw pointer (same unwrap as `v1_flash_window`).
    let raw = hwnd.0;
    let value: i32 = if dark { 1 } else { 0 };
    let size = std::mem::size_of::<i32>() as u32;
    unsafe {
        // 20 since Windows 10 20H1, 19 on earlier builds. Setting both is
        // harmless: the unsupported one just returns an error.
        let _ = DwmSetWindowAttribute(raw, 20, &value as *const i32 as *const _, size);
        let _ = DwmSetWindowAttribute(raw, 19, &value as *const i32 as *const _, size);
    }
}
