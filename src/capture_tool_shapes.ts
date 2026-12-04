/// Rectangle and ellipse annotation tools.
/// Registers itself into the shared capture tool registry on import.

import type { EditOp } from "./capture_editor";
import { drawShape, SHAPE_COLORS } from "./capture_shape_geometry";
import type { ShapeData, ShapeKind } from "./capture_shape_geometry";
import { registerTool, type ToolContext } from "./capture_tools";
import { bindColourPicker, colourPickerHtml, normaliseHex, paintSwatches } from "./capture_color";
import { t } from "./i18n";

export { SHAPE_COLORS };
export const DEFAULT_SHAPE_COLOR = "#3b82f6";

const settings = {
  stroke: DEFAULT_SHAPE_COLOR,
  width: 2,
  fill: false,
  dashed: false,
};

let anchor: { x: number; y: number } | null = null;

function shapeOp(kind: ShapeKind, event: PointerEvent): EditOp {
  if (!anchor) anchor = { x: event.clientX, y: event.clientY };
  return {
    tool: kind,
    data: {
      x: Math.min(anchor.x, event.clientX),
      y: Math.min(anchor.y, event.clientY),
      w: Math.abs(event.clientX - anchor.x),
      h: Math.abs(event.clientY - anchor.y),
      stroke: settings.stroke,
      width: settings.width,
      fill: settings.fill,
      dashed: settings.dashed,
    } satisfies ShapeData,
  };
}

function bind(kind: ShapeKind): void {
  registerTool({
    id: kind,
    label: kind === "rect" ? "capture.tool.rect" : "capture.tool.ellipse",
    onDown: (event, context: ToolContext) => {
      anchor = { x: event.clientX, y: event.clientY };
      context.setDraft(shapeOp(kind, event));
    },
    onMove: (event, context) => {
      if (!anchor) return;
      context.setDraft(shapeOp(kind, event));
    },
    onUp: (event, context) => {
      const op = shapeOp(kind, event);
      anchor = null;
      const data = op.data as ShapeData;
      if (data.w >= 3 && data.h >= 3) context.commit(op);
      else context.setDraft(null);
    },
    render: (ctx, op) => drawShape(ctx, op, kind),
    properties: (host) => {
      host.innerHTML =
        `<button type="button" data-shape-fill class="prop-toggle${settings.fill ? " on" : ""}" title="${t("capture.fill")}">${t("capture.fill")}</button>` +
        `<button type="button" data-shape-dash class="prop-toggle${settings.dashed ? " on" : ""}" title="${t("capture.dash")}">${t("capture.dash")}</button>` +
        `<input type="range" data-shape-width min="1" max="12" value="${settings.width}" title="${t("capture.width")}">` +
        SHAPE_COLORS.map(
          (color) =>
            `<button type="button" class="swatch${color === settings.stroke ? " on" : ""}" data-shape-color="${color}" data-swatch="${color}" title="${color}"></button>`,
        ).join("") +
        colourPickerHtml("shape", settings.stroke);
      paintSwatches(host);
      host
        .querySelector<HTMLButtonElement>("[data-shape-fill]")
        ?.addEventListener("click", (event) => {
          settings.fill = !settings.fill;
          (event.currentTarget as HTMLElement).classList.toggle("on", settings.fill);
        });
      host
        .querySelector<HTMLButtonElement>("[data-shape-dash]")
        ?.addEventListener("click", (event) => {
          settings.dashed = !settings.dashed;
          (event.currentTarget as HTMLElement).classList.toggle("on", settings.dashed);
        });
      host
        .querySelector<HTMLInputElement>("[data-shape-width]")
        ?.addEventListener("input", (event) => {
          settings.width = Number((event.currentTarget as HTMLInputElement).value);
        });
      const applyColour = (hex: string): void => {
        settings.stroke = hex;
        for (const swatch of host.querySelectorAll(".swatch")) {
          swatch.classList.toggle("on", swatch.getAttribute("data-shape-color") === hex);
        }
        const input = host.querySelector<HTMLInputElement>("[data-shape-colour-value]");
        if (input) input.value = normaliseHex(hex);
      };
      for (const button of host.querySelectorAll<HTMLButtonElement>("[data-shape-color]")) {
        button.addEventListener("click", () => {
          applyColour(button.dataset.shapeColor ?? DEFAULT_SHAPE_COLOR);
        });
      }
      bindColourPicker(host, "shape", applyColour);
    },
  });
}

bind("rect");
bind("ellipse");
