/// Pure parsing for the notes center quick-capture box: one line in, a note
/// draft out. Dependency-free so plain node tests can cover it, same idea as
/// notes_draft.ts for chat forwards.
export type QuickCaptureDraft = {
  title: string;
  body: string;
  tags: string[];
};

// A tag starts at the beginning or after whitespace, so "C#" stays text.
// CJK, latin letters, digits, "_" and "-" are valid tag characters; trailing
// Chinese/ASCII punctuation is left in the body instead of becoming a tag.
const TAG_PATTERN = /(?:^|\s)#([\p{L}\p{N}_-]+)/gu;

/** Turns a single quick-capture line into a note draft without requiring a title. */
export function parseQuickCapture(raw: string): QuickCaptureDraft | null {
  const text = raw.trim();
  if (!text) return null;

  const tags: string[] = [];
  const body = text
    .replace(TAG_PATTERN, (_match: string, tag: string) => {
      if (!tags.includes(tag)) tags.push(tag);
      return " ";
    })
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  if (!body) return null;

  // First line is a convenient title, but it stays in the body too: the user
  // never has to decide on a title before the thought is saved.
  const firstLine = body.split(/\r?\n/).find((line) => line.trim()) ?? "";
  const title = firstLine
    .replace(/^\s*(?:#{1,6}\s*|[-*+]\s+|\d+[.)]\s+|>\s*)/, "")
    .trim()
    .slice(0, 24);
  return { title: title || "速记", body, tags };
}
