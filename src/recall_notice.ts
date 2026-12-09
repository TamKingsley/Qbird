/**
 * A recalled message is a timeline event, not a chat bubble. Render it as a
 * centered, avatar-free system notice so it is never mistaken for a message
 * that is still part of the conversation.
 */
export function appendRecallNotice(row: HTMLElement, text: string): void {
  row.classList.add("recall-notice-row");
  const note = document.createElement("div");
  note.className = "recall-notice";
  note.setAttribute("role", "note");
  note.textContent = text;
  row.append(note);
}
