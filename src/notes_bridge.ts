/// The only bridge between the main chat app (and the notes window) and the
/// experimental notes feature. Everything else about notes lives in
/// `notes_window.ts` / `notes.css` / `note_store.rs`, so the feature can be
/// removed by dropping those files plus the four thin seams that import this
/// module (forward picker, chat hooks, goto-message listener, more menu).
import { invoke, isTauri } from "@tauri-apps/api/core";
import { buildNoteDraft } from "./notes_draft";
import type {
  NoteDraft,
  NoteForwardPayload,
  NoteForwardSource,
  NoteSourceRef,
} from "./notes_draft";

export { buildNoteDraft } from "./notes_draft";
export type {
  NoteDraft,
  NoteForwardPayload,
  NoteForwardSource,
  NoteSourceRef,
} from "./notes_draft";

export type GotoMessageTarget = {
  kind: string;
  id: string;
  messageId: string;
  name: string;
};

// Master switch mirror: main.ts syncs it from `experiment_notes`. Forward
// picker hides its notes row while this is false, so a disabled experiment
// leaves no entry anywhere in the chat UI.
let experimentEnabled = false;

export function setNotesExperimentEnabled(enabled: boolean): void {
  experimentEnabled = enabled;
}

export function notesExperimentEnabled(): boolean {
  return experimentEnabled;
}

/** Opens (or focuses) the standalone notes center window. */
export async function openNotesWindow(itemId?: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("v1_notes_open_window", { itemId: itemId ?? null });
}

/**
 * Asks the main window to open a conversation and scroll to one message.
 * Restores the window first so a tray-hidden main window still answers.
 */
export async function gotoMessage(target: GotoMessageTarget): Promise<void> {
  if (!isTauri()) return;
  // Backend raises the main window and emits; a pure JS emitTo was unreliable
  // when the main window was hidden in the tray.
  await invoke("v1_notes_goto_message", { ...target });
}

/**
 * Turns selected chat messages into one note. Text becomes the note body,
 * image parts are copied into the note's attachment folder and other file
 * parts are recorded as `[文件]` body lines. Missing attachments are counted,
 * mirroring merged forwarding's `missingFiles` behaviour.
 */
export async function createNoteFromForward(
  payload: NoteForwardPayload,
  source: NoteForwardSource,
): Promise<{ id: string; missingFiles: number }> {
  let missingFiles = 0;
  const draft = buildNoteDraft(payload);

  const item = await invoke<{ id: string }>("v1_notes_create", {
    input: {
      kind: payload.kind,
      title: draft.title,
      body: draft.body,
      sourceKind: source.kind,
      sourceId: source.id,
      sourceName: source.name,
      sourceRefs: draft.refs,
    },
  });

  for (const part of draft.imageParts) {
    try {
      const attachment = await invoke<{ name: string; path: string } | null>(
        "v1_attachment_for_forward",
        { messageId: part.messageId },
      );
      if (!attachment) {
        missingFiles += 1;
        continue;
      }
      await invoke("v1_notes_attach_from_path", {
        itemId: item.id,
        path: attachment.path,
        fileName: attachment.name || part.fileName,
      });
    } catch {
      missingFiles += 1;
    }
  }
  return { id: item.id, missingFiles };
}
