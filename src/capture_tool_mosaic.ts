/// Manual and automatic mosaic (redaction) tool.

import type { EditOp } from "./capture_editor";
import { detectTextRegions, type MosaicData } from "./capture_mosaic_geometry";
import { registerTool, type ToolContext } from "./capture_tools";
import { t } from "./i18n";

export { detectTextRegions };

export const AUTO_MOSAIC_SHORTCUT = "Shift+A";
export const MOSAIC_SHORTCUT = "M";

const settings = { block: 12 };
let anchor: { x: number; y: number } | null = null;

export type MosaicOp = EditOp & { data: MosaicData & { automatic?: boolean } };

function isMosaicOp(op: EditOp): op is MosaicOp {
  return op.tool === "mosaic";
}

export function mosaicOps(ops: EditOp[]): MosaicOp[] {
  return ops.filter(isMosaicOp);
}

function regionFrom(event: PointerEvent, block: number): MosaicData {
  if (!anchor) anchor = { x: event.clientX, y: event.clientY };
  return {
    x: Math.min(anchor.x, event.clientX),
    y: Math.min(anchor.y, event.clientY),
    w: Math.abs(event.clientX - anchor.x),
    h: Math.abs(event.clientY - anchor.y),
    block,
  };
}

/// On-screen preview while dragging. The exported image is pixelated for real
/// in the shell's export step so the source pixels are not recoverable.
function drawDraft(ctx: CanvasRenderingContext2D, op: EditOp): void {
  const data = op.data as MosaicData;
  ctx.save();
  ctx.fillStyle = "rgba(90, 90, 90, 0.55)";
  ctx.fillRect(data.x, data.y, data.w, data.h);
  ctx.restore();
}

registerTool({
  id: "mosaic",
  label: "capture.tool.mosaic",
  onDown: (event, context) => {
    anchor = { x: event.clientX, y: event.clientY };
    context.setDraft({ tool: "mosaic", data: regionFrom(event, settings.block) });
  },
  onMove: (event, context) => {
    if (!anchor) return;
    context.setDraft({ tool: "mosaic", data: regionFrom(event, settings.block) });
  },
  onUp: (event, context) => {
    const data = regionFrom(event, settings.block);
    anchor = null;
    if (data.w >= 4 && data.h >= 4) context.commit({ tool: "mosaic", data });
    else context.setDraft(null);
  },
  render: drawDraft,
  properties: (host) => {
    host.innerHTML =
      `<label class="prop-label">${t("capture.block")}</label>` +
      `<input type="range" data-mosaic-block min="4" max="40" value="${settings.block}" title="${t("capture.block")}">` +
      `<button type="button" data-mosaic-auto class="prop-toggle" title="${t("capture.autoHint")} (${AUTO_MOSAIC_SHORTCUT})">${t("capture.auto")}</button>`;
    host.querySelector<HTMLInputElement>("[data-mosaic-block]")?.addEventListener("input", (event) => {
      settings.block = Number((event.currentTarget as HTMLInputElement).value);
    });
    host.querySelector<HTMLButtonElement>("[data-mosaic-auto]")?.addEventListener("click", (event) => {
      // The shell owns the screenshot pixels, so it performs the detection and
      // commits one mosaic op per detected row.
      (event.currentTarget as HTMLElement).dispatchEvent(
        new CustomEvent("mosaic-auto", { bubbles: true, detail: { block: settings.block } }),
      );
    });
  },
});
