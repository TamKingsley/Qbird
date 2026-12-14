/// Task bodies support both the original plain Markdown and the same WYSIWYG
/// rich HTML the notes center uses (marked by RICH_SENTINEL). Keeping one
/// helper here means every task surface — detail, comments, previews — agrees
/// on how a body is rendered without duplicating format checks.
import { isRichBody, noteSnippet, unwrapRichHtml } from "./notes_richtext.ts";
import { renderMarkdown } from "./markdown.ts";

/** Trusted HTML for a stored task body (safe to inject via innerHTML). */
export function taskBodyHtml(body: string): string {
  return isRichBody(body) ? unwrapRichHtml(body) : renderMarkdown(body);
}

/** One-line, tag-free preview for cards and subtask briefs. */
export function taskBodySnippet(body: string, max = 60): string {
  if (!body) return "";
  const text = isRichBody(body) ? noteSnippet(body) : body.replace(/\s+/g, " ").trim();
  return text.slice(0, max);
}
