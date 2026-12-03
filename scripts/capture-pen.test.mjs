import assert from "node:assert/strict";
import test from "node:test";
import { drawArrow, drawPen, PEN_COLORS } from "../src/capture_pen_geometry.ts";

function mockCtx() {
  const calls = [];
  const ctx = {};
  for (const name of [
    "save", "restore", "beginPath", "moveTo", "lineTo", "stroke", "fill", "setLineDash", "closePath",
  ]) {
    ctx[name] = (...args) => calls.push([name, ...args]);
  }
  return { ctx, calls };
}

test("pen with fewer than two points draws nothing", () => {
  const { ctx, calls } = mockCtx();
  drawPen(ctx, { data: { points: [{ x: 1, y: 1 }], stroke: "#fff", width: 2, alpha: 1 } });
  assert.equal(calls.length, 0);
});

test("pen draws a polyline through all points", () => {
  const { ctx, calls } = mockCtx();
  drawPen(ctx, {
    data: { points: [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 0 }], stroke: "#fff", width: 3, alpha: 1 },
  });
  assert.deepEqual(calls.find((c) => c[0] === "moveTo"), ["moveTo", 0, 0]);
  assert.equal(calls.filter((c) => c[0] === "lineTo").length, 2);
  assert.equal(calls.filter((c) => c[0] === "stroke").length, 1);
});

test("arrow draws line plus filled triangular head", () => {
  const { ctx, calls } = mockCtx();
  drawArrow(ctx, {
    data: { x1: 0, y1: 0, x2: 100, y2: 0, stroke: "#fff", width: 3, dashed: false },
  });
  assert.deepEqual(calls.find((c) => c[0] === "moveTo"), ["moveTo", 0, 0]);
  assert.equal(calls.filter((c) => c[0] === "fill").length, 1);
  assert.equal(calls.filter((c) => c[0] === "closePath").length, 1);
});

test("dashed arrow sets and clears the dash pattern", () => {
  const { ctx, calls } = mockCtx();
  drawArrow(ctx, {
    data: { x1: 0, y1: 0, x2: 10, y2: 10, stroke: "#fff", width: 2, dashed: true },
  });
  assert.deepEqual(calls.find((c) => c[0] === "setLineDash"), ["setLineDash", [6, 4]]);
  assert.equal(calls.filter((c) => c[0] === "setLineDash")[1][1].length, 0);
});

test("pen palette has distinct colors", () => {
  assert.equal(new Set(PEN_COLORS).size, PEN_COLORS.length);
});
