/// Pure pen/arrow drawing helpers, free of registry imports for unit testing.

import type { EditOp } from "./capture_editor";

export type PenData = {
  points: { x: number; y: number }[];
  stroke: string;
  width: number;
  alpha: number;
};
export type ArrowData = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  width: number;
  dashed: boolean;
};

export const PEN_COLORS = ["#3b82f6", "#ef4444", "#eab308", "#22c55e", "#1f2937", "#ffffff"];

export function drawPen(ctx: CanvasRenderingContext2D, op: EditOp): void {
  const data = op.data as PenData;
  if (data.points.length < 2) return;
  ctx.save();
  ctx.strokeStyle = data.stroke;
  ctx.lineWidth = data.width;
  ctx.globalAlpha = data.alpha;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(data.points[0].x, data.points[0].y);
  for (let i = 1; i < data.points.length; i += 1) {
    ctx.lineTo(data.points[i].x, data.points[i].y);
  }
  ctx.stroke();
  ctx.restore();
}

export function drawArrow(ctx: CanvasRenderingContext2D, op: EditOp): void {
  const data = op.data as ArrowData;
  const angle = Math.atan2(data.y2 - data.y1, data.x2 - data.x1);
  const head = Math.max(8, data.width * 3);
  ctx.save();
  ctx.strokeStyle = data.stroke;
  ctx.fillStyle = data.stroke;
  ctx.lineWidth = data.width;
  ctx.setLineDash(data.dashed ? [6, 4] : []);
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(data.x1, data.y1);
  ctx.lineTo(data.x2, data.y2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(data.x2, data.y2);
  ctx.lineTo(
    data.x2 - head * Math.cos(angle - Math.PI / 6),
    data.y2 - head * Math.sin(angle - Math.PI / 6),
  );
  ctx.lineTo(
    data.x2 - head * Math.cos(angle + Math.PI / 6),
    data.y2 - head * Math.sin(angle + Math.PI / 6),
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
