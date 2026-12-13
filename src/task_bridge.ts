/// The only bridge between the main chat app and the experimental task
/// feature. Everything else about tasks lives in `task_center.ts` / `task.css`
/// / `task_store.rs`, so the feature can be removed by dropping those files
/// plus this bridge and the two thin seams in main.ts (rail button + handler).
import { invoke, isTauri } from "@tauri-apps/api/core";

/** Opens (or focuses) the standalone task-center window. */
export async function openTaskWindow(taskId?: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("v1_tasks_open_window", { taskId: taskId ?? null });
}
