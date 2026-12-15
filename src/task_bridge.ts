/// The only bridge between the main chat app and the experimental task
/// feature. Everything else about tasks lives in `task_center.ts` / `task.css`
/// / `task_store.rs`, so the feature can be removed by dropping those files
/// plus this bridge and the two thin seams in main.ts (rail button + handler).
import { invoke, isTauri } from "@tauri-apps/api/core";
import { buildNoteDraft, type NoteForwardPayload } from "./notes_draft";

/** Opens (or focuses) the standalone task-center window. */
export async function openTaskWindow(taskId?: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("v1_tasks_open_window", { taskId: taskId ?? null });
}

/**
 * Create a task from a chat forward selection. The selected messages become
 * `sourceRefs`, so the task links back to the original bubbles. The draft is
 * shared with notes (title/body/refs) to keep both targets consistent.
 */
export async function createTaskFromForward(payload: NoteForwardPayload): Promise<{ id: string }> {
  const draft = buildNoteDraft(payload);
  let ownerFingerprint = "local";
  try {
    ownerFingerprint = (await invoke<string>("identity_fingerprint")) || "local";
  } catch {
    // A missing identity must not block saving the task.
  }
  return invoke<{ id: string }>("v1_tasks_create", {
    input: {
      title: draft.title,
      body: draft.body,
      ownerFingerprint,
      dueAt: null,
      dueReminders: [],
      remindAt: null,
      sourceRefs: draft.refs.map((ref) => ({
        messageId: ref.messageId,
        sender: ref.sender,
        ts: ref.ts,
        preview: ref.preview,
      })),
    },
  });
}
