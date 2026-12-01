/// Manual and automatic mosaic (redaction) tool.

import type { EditOp } from "./capture_editor";
import {
  detectTextRegions,
  type MosaicData,
} from "./capture_mosaic_geometry";
import { registerTool, type ToolContext } from "./capture_tools";

export { detectTextRegions };

export const AUTO_MOSAIC_SHORTCUT = "Shift+[";
export const MOSAIC_SHORTCUT = "Shift+7";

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

function drawDraft(ctx: CanvasRenderingContext2D, op: EditOp): void {
  const data = op.data as MosaicData;
  ctx.save();
  ctx.fillStyle = "rgba(90, 90, 90, 0.55)";
  ctx.fillRect(data.x, data.y, data.w, data.h);
  ctx.restore();
}

registerTool({
  id: "mosaic",
  label: "Mosaic",
  icon: "▦",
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
      `<label class="prop-label">Block</label>` +
      `<input type="range" data-mosaic-block min="4" max="40" value="${settings.block}" title="Mosaic block size">` +
      `<button type="button" data-mosaic-auto class="prop-toggle" title="Auto mosaic (${AUTO_MOSAIC_SHORTCUT})">Auto</button>`;
    host.querySelector<HTMLInputElement>("[data-mosaic-block]")?.addEventListener("input", (event) => {
      settings.block = Number((event.currentTarget as HTMLInputElement).value);
    });
    host.querySelector<HTMLButtonElement>("[data-mosaic-auto]")?.addEventListener("click", () => {
      runAutoMosaic(host);
    });
  },
});

/// Detects text rows in the selected region and asks the shell to commit
/// one mosaic op per row. The shell owns `commit` so the tool stays decoupled.
function runAutoMosaic(host: HTMLElement): void {
  const canvas = document.querySelector<HTMLCanvasElement>("canvas.annotation-layer");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const width = canvas.width;
  const height = canvas.height;
  const pixels = ctx.getImageData(0, 0, width, height).data;
  const regions = detectTextRegions(pixels, width, height);
  host.dispatchEvent(
    new CustomEvent("mosaic-auto", { bubbles: true, detail: { regions, block: settings.block, width, height } }),
  );
}
