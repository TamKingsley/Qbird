/// Pure helpers for text and sequence-number annotations.

import type { EditOp } from "./capture_editor";

export type TextData = {
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
  bold: boolean;
  italic: boolean;
  font: string;
};

export type NumberData = {
  x: number;
  y: number;
  value: number;
  color: string;
  size: number;
};

export const TEXT_COLORS = ["#ffffff", "#1f2937", "#ef4444", "#3b82f6", "#eab308", "#22c55e"];
export const TEXT_FONTS = ["Microsoft YaHei", "SimSun", "Arial", "Georgia"];

export function drawText(ctx: CanvasRenderingContext2D, op: EditOp): void {
  const data = op.data as TextData;
  ctx.save();
  const style = `${data.italic ? "italic " : ""}${data.bold ? "bold " : ""}${data.size}px ${data.font}`;
  ctx.font = style;
  ctx.fillStyle = data.color;
  ctx.textBaseline = "top";
  ctx.fillText(data.text, data.x, data.y);
  ctx.restore();
}

export function drawNumber(ctx: CanvasRenderingContext2D, op: EditOp): void {
  const data = op.data as NumberData;
  const radius = Math.max(10, data.size * 0.8);
  ctx.save();
  ctx.beginPath();
  ctx.arc(data.x, data.y, radius, 0, Math.PI * 2);
  ctx.fillStyle = data.color;
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold ${Math.round(radius)}px Arial`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(data.value), data.x, data.y + 1);
  ctx.restore();
}

/// Returns text bounds in CSS pixels using a measuring-capable context.
export function measureText(
  ctx: Pick<CanvasRenderingContext2D, "measureText">,
  data: TextData,
): { w: number; h: number } {
  const metrics = ctx.measureText(data.text);
  return { w: metrics.width, h: data.size * 1.3 };
}
