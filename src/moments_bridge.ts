/// The only bridge between the main chat app and the experimental friend
/// circle. Everything else about moments lives in `moments_window.ts`,
/// `moments.css` and the Rust modules, so the feature can be removed by
/// dropping those files plus the few seams that import this module.
import { invoke, isTauri } from "@tauri-apps/api/core";

export type MomentsVisibility = "public" | "friends" | "groups" | "specified" | "private";

export type MomentsSettings = {
  notifyMode: "all" | "followed" | "off";
  followed: string[];
};

// Master switch mirror: main.ts syncs it from `experiment_moments`.
let experimentEnabled = false;

export function setMomentsExperimentEnabled(enabled: boolean): void {
  experimentEnabled = enabled;
}

export function momentsExperimentEnabled(): boolean {
  return experimentEnabled;
}

/** Opens (or focuses) the standalone friend-circle window. */
export async function openMomentsWindow(): Promise<void> {
  if (!isTauri()) return;
  await invoke("v1_moments_open_window");
}

/** Marks the sidebar badge as seen after the user opens moments. */
export async function markMomentsSeen(): Promise<void> {
  if (!isTauri()) return;
  await invoke("v1_moments_mark_seen").catch(() => undefined);
}

/** True for image formats whose animation must be preserved in a thumbnail. */
export function isAnimatedImageMime(mimeOrDataUrl: string): boolean {
  return (
    /^data:image\/(gif|webp)/i.test(mimeOrDataUrl) || /^image\/(gif|webp)$/i.test(mimeOrDataUrl)
  );
}

/** True for HEIC/HEIF, which must be converted before the webview can show it. */
export function isHeicMime(mimeOrName: string): boolean {
  return /heic|heif/i.test(mimeOrName);
}

/**
 * Pure helper: whether a newly arriving moment should surface a soft badge
 * given local preferences. Kept here (and unit-tested) so the UI and the Rust
 * gate cannot disagree about "off" and "followed".
 */
export function shouldRaiseBadge(
  settings: MomentsSettings,
  authorFingerprint: string,
  isReaction: boolean,
): boolean {
  if (settings.notifyMode === "off") return false;
  if (settings.notifyMode === "followed" && !isReaction) {
    return settings.followed.includes(authorFingerprint);
  }
  return true;
}
