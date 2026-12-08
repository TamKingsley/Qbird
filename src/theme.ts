/// Appearance state shared by all four WebViews.
///
/// Two orthogonal preferences:
///   palette: classic | blush      (colour family, stored as ui_theme)
///   mode:    system | light | dark (brightness, stored as ui_appearance)
///
/// The backend settings table is the source of truth; localStorage is a
/// synchronous mirror so the boot script can paint the right colours before
/// the first async invoke resolves. A Tauri event keeps every window in sync.
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readUiPref, writeUiPref } from "./chat_prefs";
import { nativeThemeFor, type Appearance } from "./theme_bridge";

export type { Appearance } from "./theme_bridge";
export type Palette = "classic" | "blush";

const PALETTE_KEY = "qbird.theme";
const APPEARANCE_KEY = "qbird.appearance";
const THEME_EVENT = "qbird://theme-changed";
const PALETTE_PREF = "ui_theme";
const APPEARANCE_PREF = "ui_appearance";

let palette: Palette = "classic";
let appearance: Appearance = "system";
let initialized = false;

function readMirror(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeMirror(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

export function getPalette(): Palette {
  return palette;
}

export function getAppearance(): Appearance {
  return appearance;
}

export function isDarkAppearance(): boolean {
  if (appearance === "dark") return true;
  if (appearance === "light") return false;
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

function paintDocument(): void {
  const root = document.documentElement;
  root.dataset.palette = palette;
  root.dataset.theme = isDarkAppearance() ? "dark" : "light";
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", root.dataset.theme);
}

function applyToDocument(): void {
  paintDocument();
  syncTitlebar();
}

function syncTitlebar(): void {
  // The native Windows caption bar only has a light/dark switch — it cannot
  // take the palette colour, so it follows brightness only. Two paths on
  // purpose: Tauri's setTheme covers the normal case, and the DWM command
  // re-applies the attribute for a window that was already visible when the
  // theme changed (setTheme alone sometimes leaves the old caption colour).
  // Rejections are swallowed per-call: `void promise` escapes the try/catch.
  try {
    const nativeTheme = nativeThemeFor(appearance);
    if (nativeTheme === null) {
      // A fixed window theme also pins WebView2's `prefers-color-scheme`
      // (wry maps it to ICoreWebView2Profile.SetPreferredColorScheme). That
      // makes the media query report the old mode forever, so follow-system
      // must release the pin with `null` (tao maps it back to AUTO) before
      // reading matchMedia again.
      void getCurrentWindow()
        .setTheme(null)
        .then(() => {
          paintDocument();
          return invoke("v1_set_titlebar_dark", { dark: isDarkAppearance() });
        })
        .catch(() => undefined);
      return;
    }
    const dark = nativeTheme === "dark";
    void getCurrentWindow()
      .setTheme(nativeTheme)
      .catch(() => undefined);
    void invoke("v1_set_titlebar_dark", { dark }).catch(() => undefined);
  } catch {
    /* non-Tauri preview */
  }
}

export function applyTheme(nextPalette: Palette, nextAppearance: Appearance): void {
  palette = nextPalette;
  appearance = nextAppearance;
  writeMirror(PALETTE_KEY, palette);
  writeMirror(APPEARANCE_KEY, appearance);
  applyToDocument();
}

export async function setPalette(value: Palette): Promise<void> {
  applyTheme(value, appearance);
  await writeUiPref(PALETTE_PREF, value);
  await emit(THEME_EVENT, { palette, appearance });
}

export async function setAppearance(value: Appearance): Promise<void> {
  applyTheme(palette, value);
  await writeUiPref(APPEARANCE_PREF, value);
  await emit(THEME_EVENT, { palette, appearance });
}

type ThemePayload = { palette?: Palette; appearance?: Appearance };

export async function initTheme(): Promise<void> {
  if (initialized) return;
  initialized = true;
  applyToDocument();

  await listen<ThemePayload>(THEME_EVENT, (event) => {
    const nextPalette = event.payload.palette ?? palette;
    const nextAppearance = event.payload.appearance ?? appearance;
    palette = nextPalette;
    appearance = nextAppearance;
    writeMirror(PALETTE_KEY, palette);
    writeMirror(APPEARANCE_KEY, appearance);
    applyToDocument();
  });

  if (typeof window.matchMedia === "function") {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    query.addEventListener("change", () => {
      if (appearance === "system") applyToDocument();
    });
  }

  const [storedPalette, storedAppearance] = await Promise.all([
    readUiPref(PALETTE_PREF),
    readUiPref(APPEARANCE_PREF),
  ]);
  if (storedPalette === "blush" || storedPalette === "classic") palette = storedPalette;
  if (
    storedAppearance === "system" ||
    storedAppearance === "light" ||
    storedAppearance === "dark"
  ) {
    appearance = storedAppearance;
  }
  writeMirror(PALETTE_KEY, palette);
  writeMirror(APPEARANCE_KEY, appearance);
  applyToDocument();
}
