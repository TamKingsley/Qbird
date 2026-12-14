/// One-click Markdown formatting for people who do not want to memorise
/// syntax. Pure string editing so plain node tests can cover cursor placement.
export type FormatAction = "bold" | "heading" | "bullet" | "todo" | "quote" | "code";
export type FormatResult = { value: string; start: number; end: number };

/** Inserts or wraps markdown at the current selection and returns the new caret span. */
export function applyMarkdownFormat(
  value: string,
  start: number,
  end: number,
  action: FormatAction,
): FormatResult {
  const selected = value.slice(start, end);
  if (action === "bold" || action === "code") {
    const marker = action === "bold" ? "**" : "`";
    const text = selected || (action === "bold" ? "重要内容" : "代码");
    return {
      value: value.slice(0, start) + marker + text + marker + value.slice(end),
      start: start + marker.length,
      end: start + marker.length + text.length,
    };
  }
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const prefix = {
    heading: "## ",
    bullet: "- ",
    todo: "- [ ] ",
    quote: "> ",
  }[action];
  const rest = value.slice(lineStart);
  const lineEndIndex = rest.indexOf("\n");
  const lineEnd = lineEndIndex === -1 ? rest.length : lineEndIndex;
  const lineText = rest
    .slice(0, lineEnd)
    .replace(/^(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s*)?|>\s*)/, "");
  const body = prefix + (lineText || selected.replace(/\n/g, " ") || "内容");
  return {
    value: value.slice(0, lineStart) + body + value.slice(lineStart + lineEnd),
    start: lineStart + prefix.length,
    end: lineStart + body.length,
  };
}
