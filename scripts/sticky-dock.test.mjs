import assert from "node:assert/strict";
import test from "node:test";
import { clamp, revealPosition } from "../src/sticky_dock.ts";

const area = { x: 0, y: 0, width: 1920, height: 1080 };
const size = { width: 320, height: 240 };

test("left-docked note expands at the left edge, keeping its vertical position", () => {
  const pos = revealPosition("left", { x: -294, y: 300 }, size, area);
  assert.deepEqual(pos, { x: 0, y: 300 });
});

test("right-docked note expands flush to the right edge", () => {
  const pos = revealPosition("right", { x: 1894, y: 120 }, size, area);
  assert.deepEqual(pos, { x: 1600, y: 120 });
});

test("top-docked note expands at the top edge", () => {
  const pos = revealPosition("top", { x: 500, y: -214 }, size, area);
  assert.deepEqual(pos, { x: 500, y: 0 });
});

test("bottom-docked note expands flush to the bottom edge", () => {
  const pos = revealPosition("bottom", { x: 800, y: 1054 }, size, area);
  assert.deepEqual(pos, { x: 800, y: 840 });
});

test("reveal position is clamped inside the work area", () => {
  assert.deepEqual(revealPosition("left", { x: 0, y: -100 }, size, area), { x: 0, y: 0 });
  assert.deepEqual(revealPosition("left", { x: 0, y: 2000 }, size, area), { x: 0, y: 840 });
  assert.deepEqual(revealPosition("top", { x: -50, y: 0 }, size, area), { x: 0, y: 0 });
  assert.deepEqual(revealPosition("top", { x: 3000, y: 0 }, size, area), { x: 1600, y: 0 });
});

test("clamp handles inverted bounds without throwing", () => {
  // Inverted bounds collapse to the lower bound; the key is no NaN/throw.
  assert.equal(clamp(10, 50, 20), 50);
});
