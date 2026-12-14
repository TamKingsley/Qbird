/// Lightweight rich-text storage: notes keep their plain Markdown body for
/// old entries, while WYSIWYG notes are marked with a sentinel so both the
/// notes center and the desktop sticky render them the same way.
export const RICH_SENTINEL = "<!--qbird-richtext-->";

export function isFormatBlockTag(tagName: string): boolean {
  return ["P", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "BLOCKQUOTE", "DIV"].includes(
    tagName.toUpperCase(),
  );
}

/** A format block is never the editable host itself, even though both are DIVs. */
export function isFormatBlockElement(element: Element, editor: Element): boolean {
  return element !== editor && isFormatBlockTag(element.tagName);
}

export function isRichBody(body: string): boolean {
  return body.startsWith(RICH_SENTINEL);
}

/** Sanitize pasted HTML down to formatting Qbird itself can render safely. */
export function sanitizeRichHtml(html: string): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const allowed = new Set([
    "P",
    "DIV",
    "BR",
    "B",
    "STRONG",
    "I",
    "EM",
    "U",
    "S",
    "STRIKE",
    "UL",
    "OL",
    "LI",
    "H1",
    "H2",
    "H3",
    "BLOCKQUOTE",
    "CODE",
    "PRE",
    "A",
    "SPAN",
    "IMG",
  ]);
  const clean = (parent: Element): void => {
    for (const child of [...parent.children]) {
      if (child.tagName === "IMG" && !child.hasAttribute("data-note-image")) {
        child.remove();
        continue;
      }
      if (!allowed.has(child.tagName)) {
        child.replaceWith(...child.childNodes);
        continue;
      }
      for (const attr of [...child.attributes]) {
        const name = attr.name.toLowerCase();
        const keep =
          name === "data-note-image" ||
          (name === "src" && child.tagName === "IMG" && /^data:image\//i.test(attr.value)) ||
          (name === "href" && child.tagName === "A" && /^https?:\/\//i.test(attr.value));
        if (!keep) child.removeAttribute(attr.name);
      }
      clean(child);
    }
  };
  clean(doc.body);
  return doc.body.innerHTML;
}

export function wrapRichHtml(html: string): string {
  return RICH_SENTINEL + sanitizeRichHtml(html);
}

export function unwrapRichHtml(body: string): string {
  return isRichBody(body) ? sanitizeRichHtml(body.slice(RICH_SENTINEL.length)) : "";
}

/** Plain-text preview for the note list, regardless of storage format. */
export function noteSnippet(body: string): string {
  const raw = isRichBody(body) ? body.slice(RICH_SENTINEL.length) : body;
  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}
