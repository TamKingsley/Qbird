//! Cross-platform "reveal in file manager" helpers.
//!
//! Windows uses the Shell API (`SHOpenFolderAndSelectItems`) so the file is
//! selected even when its path contains spaces or non-ASCII characters, with
//! `explorer /select,"…"` as a second attempt; macOS uses `open -R`. Linux has
//! no portable "select" call (`xdg-open` only opens a folder), so it opens the
//! containing directory; a freedesktop FileManager1 D-Bus call can be added
//! later if selection is ever needed there.

use std::path::Path;

const OPEN_ERROR: &str = "无法打开文件所在目录";

/// Opens the system file manager with `path` selected where the platform
/// supports it, falling back to opening the containing directory.
pub fn reveal_path(path: &Path) -> Result<(), String> {
    if select_in_file_manager(path) {
        return Ok(());
    }
    let parent = path.parent().ok_or_else(|| OPEN_ERROR.to_owned())?;
    open_directory(parent)
}

/// Opens the directory itself, without selecting an item.
pub fn open_directory(dir: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let spawned = std::process::Command::new("explorer").arg(dir).spawn();
    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open").arg(dir).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = std::process::Command::new("xdg-open").arg(dir).spawn();
    spawned.map(|_| ()).map_err(|_| OPEN_ERROR.to_owned())
}

#[cfg(target_os = "windows")]
fn select_in_file_manager(path: &Path) -> bool {
    shell_select(path) || explorer_select(path)
}

#[cfg(target_os = "macos")]
fn select_in_file_manager(path: &Path) -> bool {
    // `open -R` reveals the item in Finder with the file selected.
    std::process::Command::new("open").arg("-R").arg(path).spawn().is_ok()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn select_in_file_manager(_path: &Path) -> bool {
    // xdg-open cannot select an item; only open_directory is available.
    false
}

/// Selects the file through the Shell API. Returns false when the call fails
/// so the caller can fall back to `explorer /select`.
#[cfg(target_os = "windows")]
fn shell_select(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows_sys::Win32::UI::Shell::{ILFree, SHOpenFolderAndSelectItems, SHParseDisplayName};

    const RPC_E_CHANGED_MODE: i32 = 0x8001_0106u32 as i32;

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        // SHOpenFolderAndSelectItems needs COM initialized on this thread.
        // S_OK/S_FALSE mean this call now owns a reference that must be
        // released; RPC_E_CHANGED_MODE means COM lives in another apartment
        // and the call can still proceed.
        let init = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let owned = init == 0 || init == 1;
        let mut selected = false;
        if owned || init == RPC_E_CHANGED_MODE {
            let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
            if SHParseDisplayName(wide.as_ptr(), std::ptr::null_mut(), &mut pidl, 0, std::ptr::null_mut()) == 0
                && !pidl.is_null()
            {
                // cidl == 0: pidlFolder is the single item to select.
                selected = SHOpenFolderAndSelectItems(pidl, 0, std::ptr::null(), 0) == 0;
                ILFree(pidl);
            }
        }
        if owned {
            CoUninitialize();
        }
        selected
    }
}

/// Second Windows attempt: `explorer /select,"<path>"`. The quotes must wrap
/// only the path, so the argument is passed raw; `arg()` would quote the whole
/// token and Explorer would miss the `/select,` switch entirely (issue #147).
#[cfg(target_os = "windows")]
fn explorer_select(path: &Path) -> bool {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("explorer")
        .raw_arg(explorer_select_arg(path))
        .spawn()
        .is_ok()
}

#[cfg(target_os = "windows")]
fn explorer_select_arg(path: &Path) -> String {
    format!("/select,\"{}\"", path.to_string_lossy())
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::explorer_select_arg;
    use std::path::Path;

    #[test]
    fn explorer_select_quotes_only_the_path() {
        let arg = explorer_select_arg(Path::new(r"C:\Users\Tam\My Files\a b.txt"));
        assert_eq!(arg, "/select,\"C:\\Users\\Tam\\My Files\\a b.txt\"");
    }
}
