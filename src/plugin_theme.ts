/// Theme tokens handed to a preview plugin.
///
/// A plugin frame is sandboxed into an opaque origin, so it cannot read the
/// app's stylesheets and `prefers-color-scheme` inside it answers for the OS,
/// not for Qbird. Without this payload every plugin invents its own palette and
/// the panel stops matching the window it sits in.
///
/// Only resolved values travel — the plugin has no access to `theme.css`, so a
/// variable name alone would be useless to it.
export type PluginTheme = {
  palette: "classic" | "blush";
  mode: "light" | "dark";
  /// CSS custom property name -> resolved value, keyed without the leading `--`
  /// and camel-cased (`surface-warm` becomes `surfaceWarm`).
  tokens: Record<string, string>;
};

/// The subset of `theme.css` a preview plausibly draws with. Deliberately not
/// "every token": each one sent becomes API a plugin may depend on, and ink /
/// warning colours mean nothing inside a document preview.
export const PLUGIN_THEME_TOKENS = {
  bg: "--bg",
  surface: "--surface",
  surfaceWarm: "--surface-warm",
  surfaceSunken: "--surface-sunken",
  surfaceHover: "--surface-hover",
  line: "--line",
  text: "--text",
  text2: "--text-2",
  text3: "--text-3",
  accent: "--accent",
  accentSoft: "--accent-soft",
  accentWash: "--accent-wash",
  accentTint: "--accent-tint",
  onAccent: "--on-accent",
  focusRing: "--focus-ring",
} as const;

/// Builds the payload from a variable reader, so the mapping is testable
/// without a browser. Empty values are dropped rather than sent as `""`: the
/// plugin's own fallback is better than an empty colour.
export function pluginThemeFrom(
  read: (name: string) => string,
  palette: string | undefined,
  mode: string | undefined,
): PluginTheme {
  const tokens: Record<string, string> = {};
  for (const [key, name] of Object.entries(PLUGIN_THEME_TOKENS)) {
    const value = read(name).trim();
    if (value) tokens[key] = value;
  }
  return {
    palette: palette === "blush" ? "blush" : "classic",
    mode: mode === "dark" ? "dark" : "light",
    tokens,
  };
}

/// Reads the live values off the document, so a palette swap needs no wiring in
/// the settings page: whatever `theme.ts` painted is what the plugin receives.
export function readPluginTheme(root: HTMLElement = document.documentElement): PluginTheme {
  const style = getComputedStyle(root);
  return pluginThemeFrom(
    (name) => style.getPropertyValue(name),
    root.dataset.palette,
    root.dataset.theme,
  );
}
