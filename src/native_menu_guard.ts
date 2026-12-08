/// WebView2 falls back to Chromium's own browser menu (返回 / 刷新 / 另存为 /
/// 打印 / 更多工具 / 共享) on every element that has no handler of its own.
/// None of it belongs to a desktop chat client: 刷新 drops in-flight UI state and
/// 共享 opens the Windows share sheet pointing at http://tauri.localhost/.
///
/// Suppress that fallback globally, but keep the native menu where the user
/// genuinely needs clipboard commands — text fields and the rich composer.
const NATIVE_MENU_HOSTS = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

/// True when the right-click landed somewhere that still deserves the native
/// editing menu (copy / paste / spellcheck).
export function wantsNativeMenu(target: EventTarget | null): boolean {
  const node = target as Element | null;
  if (!node || typeof node.closest !== "function") return false;
  return node.closest(NATIVE_MENU_HOSTS) !== null;
}

/// Capture phase, so it also covers elements whose own handler only reacts to
/// specific targets. It never stops propagation: the app's custom menus call
/// `preventDefault` themselves and must keep working.
export function installNativeMenuGuard(target: Document = document): void {
  target.addEventListener(
    "contextmenu",
    (event) => {
      if (wantsNativeMenu(event.target)) return;
      event.preventDefault();
    },
    true,
  );
}
