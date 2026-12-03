import assert from "node:assert/strict";
import test from "node:test";
import { boundsIntersectCircle, erasedIndices, opBounds, visibleOps } from "../src/capture_erase_geometry.ts";

const rect = { tool: "rect", data: { x: 10, y: 10, w: 40, h: 40 } };
const arrow = { tool: "arrow", data: { x1: 100, y1: 100, x2: 140, y2: 100 } };
const pen = { tool: "pen", data: { points: [{ x: 200, y: 200 }, { x: 220, y: 220 }] } };
const text = { tool: "text", data: { x: 300, y: 300, size: 20 } };
const ops = [rect, arrow, pen, text];

test("op bounds cover rect, arrow, pen and text", () => {
  assert.deepEqual(opBounds(rect), { x: 10, y: 10, w: 40, h: 40 });
  assert.deepEqual(opBounds(arrow), { x: 100, y: 100, w: 40, h: 0 });
  assert.deepEqual(opBounds(pen), { x: 200, y: 200, w: 20, h: 20 });
  assert.deepEqual(opBounds(text), { x: 290, y: 290, w: 20, h: 20 });
});

test("circle intersection uses nearest point on bounds", () => {
  assert.equal(boundsIntersectCircle({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5 }, 3), true);
  assert.equal(boundsIntersectCircle({ x: 0, y: 0, w: 10, h: 10 }, { x: 30, y: 30 }, 3), false);
  assert.equal(boundsIntersectCircle({ x: 0, y: 0, w: 10, h: 10 }, { x: 15, y: 5 }, 5), true);
});

test("erase stroke finds only intersecting annotations", () => {
  assert.deepEqual(erasedIndices(ops, { x: 20, y: 20 }, 5), [0]);
  assert.deepEqual(erasedIndices(ops, { x: 120, y: 100 }, 5), [1]);
  assert.deepEqual(erasedIndices(ops, { x: 210, y: 210 }, 5), [2]);
  assert.deepEqual(erasedIndices(ops, { x: 500, y: 500 }, 5), []);
});

test("erased ops disappear from visible list, eraser itself is never visible", () => {
  const withErase = [...ops, { tool: "eraser", data: { x: 20, y: 20, radius: 5, indices: [0] } }];
  assert.deepEqual(visibleOps(withErase), [1, 2, 3]);
});

test("erase only affects ops committed before it", () => {
  const withLateErase = [
    rect,
    { tool: "eraser", data: { x: 20, y: 20, radius: 5, indices: [1] } },
    arrow,
  ];
  assert.deepEqual(visibleOps(withLateErase), [0, 2]);
});
