/// Bridge between the main chat app and the experimental QRoost shared
/// directories window. Everything else about QRoost lives in
/// `qroost_window.ts`, `qroost.css` and the Rust `qroost` module, so the
/// feature can be removed by dropping those files plus the thin seams here.
import { invoke, isTauri } from "@tauri-apps/api/core";

// Master switch mirror: main.ts syncs it from `experiment_qroost`.
let experimentEnabled = false;

export function setQroostExperimentEnabled(enabled: boolean): void {
  experimentEnabled = enabled;
}

export function qroostExperimentEnabled(): boolean {
  return experimentEnabled;
}

/** Opens (or focuses) the standalone QRoost window. */
export async function openQroostWindow(): Promise<void> {
  if (!isTauri()) return;
  await invoke("v1_qroost_open_window");
}
