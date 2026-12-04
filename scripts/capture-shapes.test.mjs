import assert from "node:assert/strict";
import test from "node:test";
import { drawShape, SHAPE_COLORS } from "../src/capture_shape_geometry.ts";

function mockCtx() {
  const calls = [];
  const ctx = {};
  for (const name of [
    "save", "restore", "beginPath", "rect", "ellipse", "fill", "stroke", "setLineDash",
  ]) {
    ctx[name] = (...args) => calls.push([name, ...args]);
  }
  return { ctx, calls };
}

const op = {
  tool: "rect",
  data: { x: 10, y: 20, w: 100, h: 50, stroke: "#fff", width: 2, fill: false, dashed: false },
};

test("rectangle draws a rect and stroke", () => {
  const { ctx, calls } = mockCtx();
  drawShape(ctx, op, "rect");
  assert.deepEqual(calls.find((c) => c[0] === "rect"), ["rect", 10, 20, 100, 50]);
  assert.equal(calls.filter((c) => c[0] === "stroke").length, 1);
  assert.equal(calls.filter((c) => c[0] === "fill").length, 0);
});

test("ellipse draws an ellipse centered in bounds", () => {
  const { ctx, calls } = mockCtx();
  drawShape(ctx, op, "ellipse");
  assert.deepEqual(calls.find((c) => c[0] === "ellipse"), ["ellipse", 60, 45, 50, 25, 0, 0, Math.PI * 2]);
});

test("fill mode fills before stroking", () => {
  const { ctx, calls } = mockCtx();
  drawShape(ctx, { ...op, data: { ...op.data, fill: true } }, "rect");
  const fill = calls.findIndex((c) => c[0] === "fill");
  const stroke = calls.findIndex((c) => c[0] === "stroke");
  assert.ok(fill >= 0);
  assert.ok(stroke > fill);
});

test("dashed mode sets a dash pattern", () => {
  const { ctx, calls } = mockCtx();
  drawShape(ctx, { ...op, data: { ...op.data, dashed: true } }, "rect");
  assert.deepEqual(calls.find((c) => c[0] === "setLineDash"), ["setLineDash", [6, 4]]);
});

test("shape color palette has distinct swatches", () => {
  assert.equal(new Set(SHAPE_COLORS).size, SHAPE_COLORS.length);
  assert.ok(SHAPE_COLORS.length >= 5);
});
