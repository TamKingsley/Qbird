/// Tiny Markdown entry shortcuts for the WYSIWYG editor. Typing a prefix at
/// the start of a line upgrades it to the matching rich format; the underlying
/// note stays rich HTML, so Markdown remains optional.
export type MarkdownShortcut = {
  tag: "h1" | "h2" | "h3" | "ul" | "ol" | "quote";
  prefixLength: number;
};

const PREFIXES: [string, MarkdownShortcut["tag"]][] = [
  ["# ", "h1"],
  ["## ", "h2"],
  ["### ", "h3"],
  ["- ", "ul"],
  ["* ", "ul"],
  ["1. ", "ol"],
  ["> ", "quote"],
];

export function markdownShortcut(lineBeforeCaret: string): MarkdownShortcut | null {
  for (const [prefix, tag] of PREFIXES) {
    if (lineBeforeCaret === prefix) return { tag, prefixLength: prefix.length };
  }
  return null;
}
