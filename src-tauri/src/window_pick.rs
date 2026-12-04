//! Top-level window rectangles for the capture overlay's window-picking mode.
//!
//! QQ / WeChat / PixPin let you click a window instead of dragging a region. The
//! overlay covers the whole screen, so `WindowFromPoint` would always return the
//! overlay itself; instead we enumerate every visible top-level window once and
//! let the front end hit-test locally against the physical rectangles.
//!
//! Coordinates are physical pixels on the virtual desktop, matching what
//! `capture::capture` returns (the origin may be negative on multi-monitor
//! setups). The list is ordered front-to-back, so the first match is topmost.

#[derive(serde::Serialize, Clone)]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub title: String,
}

#[cfg(windows)]
pub fn windows() -> Vec<WindowRect> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT, TRUE};
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    };

    fn wide(raw: &[u16]) -> String {
        OsString::from_wide(raw).to_string_lossy().into_owned()
    }

    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let out = &mut *(lparam as *mut Vec<WindowRect>);
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return TRUE;
        }
        // Skip Qbird's own windows (main + this overlay) so the overlay never
        // highlights itself.
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == std::process::id() {
            return TRUE;
        }
        // The desktop, taskbar and shell helper windows are not useful targets.
        let mut class = [0u16; 64];
        let class_len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        if class_len > 0 {
            let name = wide(&class[..class_len as usize]);
            if matches!(
                name.as_str(),
                "Progman"
                    | "WorkerW"
                    | "Shell_TrayWnd"
                    | "Shell_SecondaryTrayWnd"
                    | "Windows.UI.Core.CoreWindow"
            ) {
                return TRUE;
            }
        }
        // DWM's extended frame bounds exclude the invisible resize border and
        // drop shadow; fall back to GetWindowRect when composition is disabled.
        let mut rect = RECT::default();
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            &mut rect as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        );
        if hr < 0 && GetWindowRect(hwnd, &mut rect) == 0 {
            return TRUE;
        }
        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        if width < 8 || height < 8 {
            return TRUE;
        }
        let mut buffer = vec![0u16; GetWindowTextLengthW(hwnd).max(0) as usize + 1];
        let title_len = GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32).max(0) as usize;
        out.push(WindowRect {
            x: rect.left,
            y: rect.top,
            width,
            height,
            title: wide(&buffer[..title_len]),
        });
        TRUE
    }

    let mut out: Vec<WindowRect> = Vec::new();
    unsafe {
        EnumWindows(Some(collect), &mut out as *mut _ as LPARAM);
    }
    out
}

#[cfg(not(windows))]
pub fn windows() -> Vec<WindowRect> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_rect_keeps_negative_origin() {
        // A window on a monitor left of the primary one has a negative x; the
        // overlay relies on that being preserved rather than clamped to zero.
        let rect = WindowRect { x: -1920, y: 0, width: 1200, height: 800, title: "demo".into() };
        assert_eq!(rect.x + rect.width as i32, -720);
    }
}
