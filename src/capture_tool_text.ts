/// Text and sequence-number annotation tools.

import type { EditOp } from "./capture_editor";
import {
  drawText,
  drawNumber,
  TEXT_COLORS,
  TEXT_FONTS,
  type TextData,
  type NumberData,
} from "./capture_text_geometry";
import { registerTool, type ToolContext } from "./capture_tools";

export { drawText, drawNumber, TEXT_COLORS, TEXT_FONTS };

const settings = {
  color: "#ffffff",
  size: 24,
  bold: false,
  italic: false,
  font: "Microsoft YaHei",
};
let numberValue = 1;
let editor: HTMLInputElement | null = null;
let editorPos = { x: 0, y: 0 };
let activeContext: ToolContext | null = null;

export function resetSequence(): void {
  numberValue = 1;
}

export function nextSequence(): number {
  const value = numberValue;
  numberValue += 1;
  return value;
}

function commitText(context: ToolContext): void {
  if (!editor) return;
  const text = editor.value.trim();
  if (text) {
    const op: EditOp = {
      tool: "text",
      data: {
        x: editorPos.x,
        y: editorPos.y,
        text,
        color: settings.color,
        size: settings.size,
        bold: settings.bold,
        italic: settings.italic,
        font: settings.font,
      } satisfies TextData,
    };
    context.commit(op);
  }
  editor.remove();
  editor = null;
  activeContext = null;
}

/// True while the inline text box has focus. The shell uses this to keep
/// keyboard shortcuts from stealing keystrokes meant for the text.
export function isEditingText(): boolean {
  return editor !== null;
}

function openTextEditor(event: PointerEvent, context: ToolContext): void {
  if (editor) commitText(context);
  editorPos = { x: event.clientX, y: event.clientY };
  editor = document.createElement("input");
  editor.className = "text-tool-input";
  editor.type = "text";
  editor.placeholder = "Type and press Enter";
  editor.style.left = `${editorPos.x}px`;
  editor.style.top = `${editorPos.y}px`;
  editor.style.font = `${settings.italic ? "italic " : ""}${settings.bold ? "bold " : ""}${settings.size}px ${settings.font}`;
  editor.style.color = settings.color;
  activeContext = context;
  document.body.append(editor);
  editor.focus();
  editor.addEventListener("keydown", (keyEvent) => {
    if (keyEvent.key === "Enter") {
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      commitText(context);
    } else if (keyEvent.key === "Escape") {
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      editor?.remove();
      editor = null;
      activeContext = null;
    }
  });
  editor.addEventListener("blur", () => {
    if (editor && activeContext) commitText(activeContext);
  });
}

function properties(host: HTMLElement): void {
  host.innerHTML =
    `<button type="button" data-text-bold class="prop-toggle${settings.bold ? " on" : ""}" title="Bold">B</button>` +
    `<button type="button" data-text-italic class="prop-toggle${settings.italic ? " on" : ""}" title="Italic">I</button>` +
    `<select data-text-font title="Font">${TEXT_FONTS.map(
      (font) => `<option value="${font}"${font === settings.font ? " selected" : ""}>${font}</option>`,
    ).join("")}</select>` +
    `<input type="number" data-text-size min="8" max="96" value="${settings.size}" title="Font size">` +
    TEXT_COLORS.map(
      (color) =>
        `<button type="button" class="swatch" data-text-color="${color}" style="background:${color}" title="${color}"></button>`,
    ).join("");
  host.querySelector<HTMLButtonElement>("[data-text-bold]")?.addEventListener("click", (event) => {
    settings.bold = !settings.bold;
    (event.currentTarget as HTMLElement).classList.toggle("on", settings.bold);
  });
  host.querySelector<HTMLButtonElement>("[data-text-italic]")?.addEventListener("click", (event) => {
    settings.italic = !settings.italic;
    (event.currentTarget as HTMLElement).classList.toggle("on", settings.italic);
  });
  host.querySelector<HTMLSelectElement>("[data-text-font]")?.addEventListener("change", (event) => {
    settings.font = (event.currentTarget as HTMLSelectElement).value;
  });
  host.querySelector<HTMLInputElement>("[data-text-size]")?.addEventListener("input", (event) => {
    settings.size = Math.max(8, Math.min(96, Number((event.currentTarget as HTMLInputElement).value)));
  });
  for (const button of host.querySelectorAll<HTMLButtonElement>("[data-text-color]")) {
    button.addEventListener("click", () => {
      settings.color = button.dataset.textColor ?? "#ffffff";
      for (const swatch of host.querySelectorAll(".swatch")) swatch.classList.remove("on");
      button.classList.add("on");
    });
  }
}

registerTool({
  id: "text",
  label: "Text",
  icon: "T",
  onDown: (event, context) => openTextEditor(event, context),
  render: (ctx, op) => drawText(ctx, op),
  properties,
});

registerTool({
  id: "number",
  label: "Number",
  icon: "①",
  onDown: (event, context) => {
    const op: EditOp = {
      tool: "number",
      data: {
        x: event.clientX,
        y: event.clientY,
        value: nextSequence(),
        color: "#ef4444",
        size: 20,
      } satisfies NumberData,
    };
    context.commit(op);
  },
  render: (ctx, op) => drawNumber(ctx, op),
});
