/// Pure erase helpers: decide which annotation operations a stroke removes.
/// Erasing never touches the base screenshot, only the annotation layer.

import type { EditOp } from "./capture_editor";

export type EraseData = {
  x: number;
  y: number;
  radius: number;
  indices: number[];
  points?: { x: number; y: number }[];
};

type Bounds = { x: number; y: number; w: number; h: number };

/// Returns a conservative bounding box for an op's data, or null for unknown shapes.
export function opBounds(op: EditOp): Bounds | null {
  const data = op.data as Record<string, unknown>;
  if (op.tool === "rect" || op.tool === "ellipse" || op.tool === "mosaic") {
    const { x, y, w, h } = data as Bounds;
    if (typeof x === "number" && typeof y === "number" && typeof w === "number" && typeof h === "number") {
      return { x, y, w, h };
    }
  }
  if (op.tool === "arrow") {
    const d = data as { x1: number; y1: number; x2: number; y2: number };
    return {
      x: Math.min(d.x1, d.x2),
      y: Math.min(d.y1, d.y2),
      w: Math.abs(d.x2 - d.x1),
      h: Math.abs(d.y2 - d.y1),
    };
  }
  if (op.tool === "pen") {
    const d = data as { points: { x: number; y: number }[] };
    if (!d.points?.length) return null;
    const xs = d.points.map((p) => p.x);
    const ys = d.points.map((p) => p.y);
    return {
      x: Math.min(...xs),
      y: Math.min(...ys),
      w: Math.max(...xs) - Math.min(...xs),
      h: Math.max(...ys) - Math.min(...ys),
    };
  }
  if (op.tool === "text" || op.tool === "number") {
    const d = data as { x: number; y: number; size?: number };
    const r = Math.max(12, d.size ?? 20);
    return { x: d.x - r / 2, y: d.y - r / 2, w: r, h: r };
  }
  return null;
}

export function boundsIntersectCircle(
  bounds: Bounds,
  center: { x: number; y: number },
  radius: number,
): boolean {
  const nearestX = Math.max(bounds.x, Math.min(center.x, bounds.x + bounds.w));
  const nearestY = Math.max(bounds.y, Math.min(center.y, bounds.y + bounds.h));
  return Math.hypot(center.x - nearestX, center.y - nearestY) <= radius;
}

/// Indices of operations touched by an erase stroke at `center`.
export function erasedIndices(
  ops: EditOp[],
  center: { x: number; y: number },
  radius: number,
): number[] {
  const result: number[] = [];
  ops.forEach((op, index) => {
    if (op.tool === "eraser") return;
    const bounds = opBounds(op);
    if (bounds && boundsIntersectCircle(bounds, center, radius)) result.push(index);
  });
  return result;
}

/// Returns the visible op indices after applying all erase ops in order.
export function visibleOps(ops: EditOp[]): number[] {
  const visible = new Set(ops.map((_op, index) => index));
  ops.forEach((op, index) => {
    if (op.tool !== "eraser") return;
    const data = op.data as EraseData;
    for (const removed of data.indices ?? []) {
      if (removed < index) visible.delete(removed);
    }
  });
  return [...visible].filter((index) => ops[index].tool !== "eraser").sort((a, b) => a - b);
}
