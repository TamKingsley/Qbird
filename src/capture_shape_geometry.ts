/// Pure shape drawing helper, free of registry imports so it can be unit-tested.

import type { EditOp } from "./capture_editor";

export type ShapeKind = "rect" | "ellipse";
export type ShapeData = {
  x: number;
  y: number;
  w: number;
  h: number;
  stroke: string;
  width: number;
  fill: boolean;
  dashed: boolean;
};

export const SHAPE_COLORS = ["#3b82f6", "#ef4444", "#eab308", "#22c55e", "#1f2937", "#ffffff"];

export function drawShape(
  ctx: CanvasRenderingContext2D,
  op: EditOp,
  kind: ShapeKind,
): void {
  const data = op.data as ShapeData;
  ctx.save();
  ctx.strokeStyle = data.stroke;
  ctx.lineWidth = data.width;
  ctx.setLineDash(data.dashed ? [6, 4] : []);
  if (data.fill) {
    ctx.globalAlpha = 0.2;
    ctx.fillStyle = data.stroke;
  }
  ctx.beginPath();
  if (kind === "rect") {
    ctx.rect(data.x, data.y, data.w, data.h);
  } else {
    ctx.ellipse(
      data.x + data.w / 2,
      data.y + data.h / 2,
      Math.abs(data.w / 2),
      Math.abs(data.h / 2),
      0,
      0,
      Math.PI * 2,
    );
  }
  if (data.fill) {
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  ctx.stroke();
  ctx.restore();
}
