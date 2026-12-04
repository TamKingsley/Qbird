/// Freehand pen and arrow annotation tools.
/// Registers itself into the shared capture tool registry on import.

import type { EditOp } from "./capture_editor";
import { drawPen, drawArrow, PEN_COLORS } from "./capture_pen_geometry";
import type { PenData, ArrowData } from "./capture_pen_geometry";
import { registerTool, type ToolContext } from "./capture_tools";
import { bindColourPicker, colourPickerHtml, normaliseHex, paintSwatches } from "./capture_color";
import { t } from "./i18n";

const settings = { stroke: "#3b82f6", width: 3, alpha: 1, dashed: false };
let points: { x: number; y: number }[] = [];
let arrowStart: { x: number; y: number } | null = null;

function penOp(): EditOp {
  return {
    tool: "pen",
    data: {
      points: [...points],
      stroke: settings.stroke,
      width: settings.width,
      alpha: settings.alpha,
    },
  };
}

function arrowOp(event: PointerEvent): EditOp {
  if (!arrowStart) arrowStart = { x: event.clientX, y: event.clientY };
  return {
    tool: "arrow",
    data: {
      x1: arrowStart.x,
      y1: arrowStart.y,
      x2: event.clientX,
      y2: event.clientY,
      stroke: settings.stroke,
      width: settings.width,
      dashed: settings.dashed,
    } satisfies ArrowData,
  };
}

function properties(host: HTMLElement): void {
  host.innerHTML =
    `<input type="range" data-pen-width min="1" max="16" value="${settings.width}" title="${t("capture.width")}">` +
    `<button type="button" data-pen-dash class="prop-toggle${settings.dashed ? " on" : ""}" title="${t("capture.dash")}">${t("capture.dash")}</button>` +
    PEN_COLORS.map(
      (color) =>
        `<button type="button" class="swatch${color === settings.stroke ? " on" : ""}" data-pen-color="${color}" data-swatch="${color}" title="${color}"></button>`,
    ).join("") +
    colourPickerHtml("pen", settings.stroke);
  paintSwatches(host);
  host.querySelector<HTMLInputElement>("[data-pen-width]")?.addEventListener("input", (event) => {
    settings.width = Number((event.currentTarget as HTMLInputElement).value);
  });
  host.querySelector<HTMLButtonElement>("[data-pen-dash]")?.addEventListener("click", (event) => {
    settings.dashed = !settings.dashed;
    (event.currentTarget as HTMLElement).classList.toggle("on", settings.dashed);
  });
  const applyColour = (hex: string): void => {
    settings.stroke = hex;
    for (const swatch of host.querySelectorAll(".swatch")) {
      swatch.classList.toggle("on", swatch.getAttribute("data-pen-color") === hex);
    }
    const input = host.querySelector<HTMLInputElement>("[data-pen-colour-value]");
    if (input) input.value = normaliseHex(hex);
  };
  for (const button of host.querySelectorAll<HTMLButtonElement>("[data-pen-color]")) {
    button.addEventListener("click", () => applyColour(button.dataset.penColor ?? "#3b82f6"));
  }
  bindColourPicker(host, "pen", applyColour);
}

registerTool({
  id: "pen",
  label: "capture.tool.pen",
  onDown: (event, context) => {
    points = [{ x: event.clientX, y: event.clientY }];
    context.setDraft(penOp());
  },
  onMove: (event, context) => {
    const last = points[points.length - 1];
    if (last && Math.hypot(last.x - event.clientX, last.y - event.clientY) < 2) return;
    points.push({ x: event.clientX, y: event.clientY });
    context.setDraft(penOp());
  },
  onUp: (_event, context) => {
    if (points.length >= 2) context.commit(penOp());
    else context.setDraft(null);
    points = [];
  },
  render: (ctx, op) => drawPen(ctx, op),
  properties,
});

registerTool({
  id: "arrow",
  label: "capture.tool.arrow",
  onDown: (event, context) => {
    arrowStart = { x: event.clientX, y: event.clientY };
    context.setDraft(arrowOp(event));
  },
  onMove: (event, context) => context.setDraft(arrowOp(event)),
  onUp: (event, context) => {
    const op = arrowOp(event);
    const data = op.data as ArrowData;
    arrowStart = null;
    if (Math.hypot(data.x2 - data.x1, data.y2 - data.y1) >= 5) context.commit(op);
    else context.setDraft(null);
  },
  render: (ctx, op) => drawArrow(ctx, op),
  properties,
});
