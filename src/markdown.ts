/// Minimal, dependency-free Markdown renderer for note bodies.
///
/// Design goals:
///  - Deterministic and safe: HTML is escaped FIRST, then a small whitelist of
///    constructs is re-introduced. No user text ever becomes a raw tag, and
///    links only allow http/https/mailto (no javascript: or data: URLs).
///  - Plain text (the common case for forwarded chat lines) renders unchanged,
///    preserving line breaks — so enabling this never mangles existing notes.
///  - Pure function with no runtime imports, so plain node tests can cover it
///    the same way `notes_draft.ts` is tested.
///
/// Supported: headings (#..######), bold (**), italic (*), strike (~~), inline
/// code (`), fenced code blocks (```), unordered/ordered lists, GFM task lists
/// (- [ ] / - [x]), blockquotes, horizontal rules (---), links [text](url),
/// and hard line breaks.

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only these URL schemes may appear in a rendered link. */
export function safeLinkUrl(raw: string): string | null {
  const url = raw.trim();
  if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) return url;
  return null;
}

const CODE_TOKEN = "\u0000";

/**
 * Renders inline markup within a single (unescaped) text fragment. Returns
 * trusted HTML safe to inject via innerHTML.
 */
export function renderInline(text: string): string {
  // 1. Pull inline code out first so Markdown markers inside it stay literal.
  const codes: string[] = [];
  let work = text.replace(/`([^`]+)`/g, (_all, body: string) => {
    codes.push(`<code>${escapeHtml(body)}</code>`);
    return `${CODE_TOKEN}${codes.length - 1}${CODE_TOKEN}`;
  });

  // 2. Escape everything else before re-introducing any markup.
  work = escapeHtml(work);

  // 2b. Images from inline data URLs (used by task/comment picture posts).
  //     Only data:image/... is allowed so no remote/script URL can be injected.
  work = work.replace(
    /!\[([^\]]*)\]\((data:image\/[^)\s]+)\)/g,
    (all, alt: string, rawUrl: string) => {
      const src = rawUrl.replace(/&amp;/g, "&");
      return `<img class="md-inline-image" src="${src}" alt="${alt}" loading="lazy">`;
    },
  );

  // 3. Links. URL is validated against the scheme whitelist; a bad URL keeps
  //    the label text but drops the anchor so it can never be navigated.
  //    `work` is already HTML-escaped, so `&` in the URL arrives as `&amp;`;
  //    restore it before validating and escaping exactly once, otherwise
  //    `?a=1&b=2` would be emitted as `?a=1&amp;amp;b=2`.
  work = work.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_all, label: string, rawUrl: string) => {
    const url = safeLinkUrl(rawUrl.replace(/&amp;/g, "&"));
    return url
      ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
  });

  // 4. Emphasis. Bold runs before italic so ** is consumed before single *.
  work = work.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  work = work.replace(/~~(.+?)~~/g, "<del>$1</del>");
  work = work.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");

  // 5. Restore inline code tokens.
  work = work.replace(
    new RegExp(`${CODE_TOKEN}(\\d+)${CODE_TOKEN}`, "g"),
    (_all, index: string) => codes[Number(index)] ?? "",
  );
  return work;
}

/** True when the text uses at least one supported block construct. */
export function hasMarkdown(text: string): boolean {
  return (
    /(^|\n)\s*(#{1,6}\s|>|[-*+]\s|\d+\.\s|```|---\s*$)/.test(text) ||
    /(\*\*|~~|`|\[[^\]]+\]\([^)]+\))/.test(text)
  );
}

/**
 * Renders a full Markdown document to trusted HTML. Everything not recognized
 * becomes an escaped paragraph, so plain chat lines survive verbatim.
 */
export function renderMarkdown(source: string): string {
  if (!source) return "";
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  type ListItem = { text: string; task: boolean; checked: boolean };
  let list: { ordered: boolean; items: ListItem[] } | null = null;
  let quote: string[] = [];

  const flushParagraph = (): void => {
    if (!paragraph.length) return;
    out.push(`<p>${paragraph.map(renderInline).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = (): void => {
    if (!list) return;
    const tag = list.ordered ? "ol" : "ul";
    const hasTask = list.items.some((item) => item.task);
    const body = list.items
      .map((item) => {
        if (!item.task) return `<li>${renderInline(item.text)}</li>`;
        const box = item.checked
          ? `<span class="md-task-box checked" aria-hidden="true">✓</span>`
          : `<span class="md-task-box" aria-hidden="true"></span>`;
        return `<li class="md-task">${box}<span>${renderInline(item.text)}</span></li>`;
      })
      .join("");
    out.push(`<${tag}${hasTask ? ' class="md-task-list"' : ""}>${body}</${tag}>`);
    list = null;
  };
  const flushQuote = (): void => {
    if (!quote.length) return;
    out.push(`<blockquote>${quote.map(renderInline).join("<br>")}</blockquote>`);
    quote = [];
  };
  const flushAll = (): void => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // Fenced code block: content is escaped verbatim, no inline markup.
    if (/^\s*```/.test(line)) {
      flushAll();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    // Horizontal rule.
    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushAll();
      out.push("<hr>");
      continue;
    }

    // Heading.
    const heading = /^\s*(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushAll();
      const level = Math.min((heading[1] ?? "#").length, 6);
      out.push(`<h${level}>${renderInline(heading[2] ?? "")}</h${level}>`);
      continue;
    }

    // Blockquote (consecutive > lines merge into one quote).
    const quoted = /^\s*>\s?(.*)$/.exec(line);
    if (quoted) {
      flushParagraph();
      flushList();
      quote.push(quoted[1] ?? "");
      continue;
    }
    flushQuote();

    // Lists.
    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line);
    const ordered = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      const thisOrdered = !!ordered;
      if (!list || list.ordered !== thisOrdered) {
        flushList();
        list = { ordered: thisOrdered, items: [] };
      }
      let text = (unordered ?? ordered)?.[1] ?? "";
      let task = false;
      let checked = false;
      // GFM task list: "- [ ] todo" / "- [x] done" (only on bullet lists).
      const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(text);
      if (!thisOrdered && taskMatch) {
        task = true;
        checked = (taskMatch[1] ?? " ").toLowerCase() === "x";
        text = taskMatch[2] ?? "";
      }
      list.items.push({ text, task, checked });
      continue;
    }
    flushList();

    // Blank line ends a paragraph; non-blank accumulates into it.
    if (!line.trim()) {
      flushParagraph();
    } else {
      paragraph.push(line);
    }
  }
  flushAll();
  return out.join("");
}
