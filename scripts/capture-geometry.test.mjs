import assert from "node:assert/strict";
import test from "node:test";
import { captureScale, physicalSize, rectToPhysical } from "../src/capture_geometry.ts";

test("capture scale trusts the DPI scale reported by the backend", () => {
  assert.deepEqual(captureScale({ width: 3840, height: 2160 }, { width: 2560, height: 1440 }, 1.5), {
    x: 1.5,
    y: 1.5,
  });
});

test("capture scale falls back to the image/viewport ratio when DPI scale is missing", () => {
  assert.deepEqual(captureScale({ width: 3840, height: 2160 }, { width: 2560, height: 1440 }, 0), {
    x: 1.5,
    y: 1.5,
  });
  assert.deepEqual(captureScale({ width: 3840, height: 2160 }, { width: 2560, height: 1440 }, Number.NaN), {
    x: 1.5,
    y: 1.5,
  });
});

test("capture scale handles non-uniform axes (e.g. mismatched monitor sizes)", () => {
  assert.deepEqual(captureScale({ width: 3000, height: 2000 }, { width: 1920, height: 1080 }, -1), {
    x: 3000 / 1920,
    y: 2000 / 1080,
  });
});

test("capture scale never returns zero or infinite", () => {
  assert.deepEqual(captureScale({ width: 0, height: 0 }, { width: 0, height: 0 }, 0), { x: 1, y: 1 });
  assert.deepEqual(captureScale({ width: 1920, height: 1080 }, { width: 1920, height: 1080 }, Infinity), {
    x: 1,
    y: 1,
  });
});

test("rectangle mapping converts CSS selection into physical pixels", () => {
  const result = rectToPhysical({ x: 10, y: 20, w: 100, h: 50 }, { x: 1.5, y: 1.5 });
  assert.deepEqual(result, { x: 15, y: 30, w: 150, h: 75 });
});

test("physical size label uses rounded physical dimensions", () => {
  assert.equal(physicalSize({ w: 101, h: 49 }, { x: 1.5, y: 1.5 }), "152 × 74");
});
