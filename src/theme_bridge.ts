/// Pure mapping from the user's brightness preference to the native window theme.
///
/// `null` is meaningful: Tauri/tao maps it to AUTO, which lets WebView2's
/// `prefers-color-scheme` follow the OS. Passing a fixed value pins the
/// WebView2 profile to that scheme, so "follow system" must never do it.
export type Appearance = "system" | "light" | "dark";

export function nativeThemeFor(appearance: Appearance): "light" | "dark" | null {
  return appearance === "system" ? null : appearance;
}
