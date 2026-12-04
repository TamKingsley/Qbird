// Persisted layout for the right-hand conversation sidebars (the group info
// panel today, the direct info panel next). Kept dependency-free so the
// defaults, the clamping and the round-trip can be covered by a plain node
// test, the same way group_exit.ts is.

export type SidePanelPrefs = { open: boolean; width: number };

export const SIDE_PANEL_DEFAULT_WIDTH = 280;
export const SIDE_PANEL_MIN_WIDTH = 240;
export const SIDE_PANEL_MAX_WIDTH = 420;

/// The message column never goes narrower than this, so a small window
/// collapses the sidebar instead of crushing the conversation.
export const SIDE_PANEL_MIN_VIEWPORT = 720;

export const DEFAULT_SIDE_PANEL: SidePanelPrefs = {
  open: true,
  width: SIDE_PANEL_DEFAULT_WIDTH,
};

export function clampSideWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_PANEL_DEFAULT_WIDTH;
  return Math.min(SIDE_PANEL_MAX_WIDTH, Math.max(SIDE_PANEL_MIN_WIDTH, Math.round(width)));
}

/// Any stored value may be missing, truncated or written by an older build, so
/// every field falls back on its own instead of discarding the whole blob.
export function parseSidePanel(raw: string | null): SidePanelPrefs {
  if (!raw) return { ...DEFAULT_SIDE_PANEL };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SIDE_PANEL };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_SIDE_PANEL };
  }
  const source = parsed as { open?: unknown; width?: unknown };
  return {
    open: typeof source.open === "boolean" ? source.open : DEFAULT_SIDE_PANEL.open,
    width: clampSideWidth(
      typeof source.width === "number" ? source.width : SIDE_PANEL_DEFAULT_WIDTH,
    ),
  };
}

export function serializeSidePanel(prefs: SidePanelPrefs): string {
  return JSON.stringify({ open: prefs.open, width: clampSideWidth(prefs.width) });
}

export function shouldAutoCollapse(viewportWidth: number): boolean {
  return (
    Number.isFinite(viewportWidth) && viewportWidth > 0 && viewportWidth < SIDE_PANEL_MIN_VIEWPORT
  );
}

/// Direct conversations use their own key so resizing one sidebar does not
/// move the other. The parsing/clamping is shared.
export const DIRECT_INFO_PREF = "ui_direct_info";
export function defaultInfoPanel(): SidePanelPrefs {
  return { ...DEFAULT_SIDE_PANEL };
}
export function parseInfoPanel(raw: string | null): SidePanelPrefs {
  return parseSidePanel(raw);
}
export function serializeInfoPanel(prefs: SidePanelPrefs): string {
  return serializeSidePanel(prefs);
}
