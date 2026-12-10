import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";
import { SHOW_GROUP_NAMES_PREF, aliasKey, remarkKey, parseShowGroupNames } from "./group_prefs";

/// Shared chat display preference: whether timestamps include seconds.
/// Loaded once per window; the settings page updates it live.

let showSeconds = false;
let loaded = false;

export async function loadChatDisplay(): Promise<void> {
  try {
    const settings = await invoke<{ show_seconds: boolean }>("v1_chat_display_settings");
    showSeconds = settings.show_seconds;
  } catch {
    showSeconds = false;
  }
  loaded = true;
}

export function isLoaded(): boolean {
  return loaded;
}

export function setShowSeconds(value: boolean): void {
  showSeconds = value;
}

export function getShowSeconds(): boolean {
  return showSeconds;
}

/// Interface preferences live in the backend settings table (not localStorage),
/// so a reinstall that keeps the data directory keeps the layout too. Both
/// calls swallow failures: a missing preference must never break the panel.
export async function readUiPref(key: string): Promise<string | null> {
  try { return await invoke<string | null>('v1_ui_pref', { key }); } catch { return null; }
}

export async function writeUiPref(key: string, value: string | null): Promise<void> {
  try { await invoke('v1_set_ui_pref', { key, value }); } catch { /* the panel keeps its in-memory state */ }
}

/// Group settings panel preferences. The first is shared with the avatar
/// double-click in the message list; the two notes never leave this device.
export async function readShowGroupNames(): Promise<boolean> {
  return parseShowGroupNames(await readUiPref(SHOW_GROUP_NAMES_PREF));
}

export async function writeShowGroupNames(value: boolean): Promise<void> {
  await writeUiPref(SHOW_GROUP_NAMES_PREF, value ? "1" : "0");
}

/// Screenshot preference: hide the main window while capturing. Defaults to true
/// so Qbird itself never lands in its own screenshot; the general settings tab
/// can turn it off to capture the chat window on purpose.
///
/// The key MUST carry the `ui_` prefix: `v1_ui_pref`/`v1_set_ui_pref` reject
/// every other prefix so UI code can never rewrite feature flags. The old
/// `capture.hideMain` key was silently rejected on both read and write, which
/// made the settings checkbox a no-op.
const CAPTURE_HIDE_MAIN_PREF = "ui_capture_hide_main";

export async function readCaptureHideMain(): Promise<boolean> {
  return (await readUiPref(CAPTURE_HIDE_MAIN_PREF)) !== "0";
}

export async function writeCaptureHideMain(value: boolean): Promise<void> {
  await writeUiPref(CAPTURE_HIDE_MAIN_PREF, value ? "1" : "0");
}

export async function readGroupAlias(groupId: string): Promise<string> {
  return (await readUiPref(aliasKey(groupId))) ?? "";
}

export async function writeGroupAlias(groupId: string, value: string): Promise<void> {
  await writeUiPref(aliasKey(groupId), value);
}

export async function readGroupRemark(groupId: string): Promise<string> {
  return (await readUiPref(remarkKey(groupId))) ?? "";
}

export async function writeGroupRemark(groupId: string, value: string): Promise<void> {
  await writeUiPref(remarkKey(groupId), value);
}

/// Formats a unix-seconds stamp: HH:mm[:ss] today, otherwise with the date.
export function formatStamp(seconds: number): string {
  const date = new Date(seconds * 1000);
  const pad = (n: number) => `${n}`.padStart(2, "0");
  const time = getShowSeconds()
    ? `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    : `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return time;
  const sameYear = date.getFullYear() === now.getFullYear();
  const day = sameYear
    ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${time}`;
}
