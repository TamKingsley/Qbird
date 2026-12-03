import assert from "node:assert/strict";
import test from "node:test";
import {
  captureScale,
  clamp,
  physicalSize,
  rectToPhysical,
} from "../src/capture_geometry.ts";

test("capture scale uses the image/viewport ratio, not a single system DPI", () => {
  const scale = captureScale({ width: 5760, height: 2160 }, { width: 2880, height: 1080 }, 1.5);
  assert.deepEqual(scale, { x: 2, y: 2 });
});

test("capture scale stays correct when two monitors have different DPI scales", () => {
  // Primary 4K @200% + secondary 1080p @100% side by side => 5760x2160 physical.
  // The overlay window is that exact physical size; WebView lays out at 200%, so
  // the viewport is 2880x1080 CSS. One ratio still maps every point on both screens.
  const scale = captureScale({ width: 5760, height: 2160 }, { width: 2880, height: 1080 }, 2);
  assert.deepEqual(scale, { x: 2, y: 2 });

  // A selection sitting on the 100% secondary monitor uses the same ratio.
  const onSecondary = rectToPhysical({ x: 1600, y: 200, w: 640, h: 360 }, scale);
  assert.deepEqual(onSecondary, { x: 3200, y: 400, w: 1280, h: 720 });
});

test("negative virtual desktop origin does not distort mapping", () => {
  // Monitor left of primary: origin (-1920, 0), virtual desktop 3840x1080.
  // The image still starts at (0,0) in image space, so only size drives the ratio.
  const scale = captureScale({ width: 3840, height: 1080 }, { width: 1920, height: 540 }, 2);
  assert.deepEqual(scale, { x: 2, y: 2 });
  assert.deepEqual(rectToPhysical({ x: 100, y: 50, w: 200, h: 100 }, scale), {
    x: 200,
    y: 100,
    w: 400,
    h: 200,
  });
});

test("capture scale falls back to reported DPI when viewport is unknown", () => {
  assert.deepEqual(
    captureScale({ width: 3840, height: 2160 }, { width: 0, height: 0 }, 1.5),
    { x: 1.5, y: 1.5 },
  );
  assert.deepEqual(
    captureScale({ width: 0, height: 0 }, { width: 0, height: 0 }, 0),
    { x: 1, y: 1 },
  );
});

test("capture scale never returns zero or infinite", () => {
  assert.deepEqual(captureScale({ width: 0, height: 0 }, { width: 0, height: 0 }, 0), {
    x: 1,
    y: 1,
  });
  assert.deepEqual(
    captureScale({ width: 1920, height: 1080 }, { width: 1920, height: 1080 }, Infinity),
    { x: 1, y: 1 },
  );
});

test("selection bounds are clamped to the overlay viewport", () => {
  assert.equal(clamp(-10, 0, 1920), 0);
  assert.equal(clamp(2000, 0, 1920), 1920);
  assert.equal(clamp(500, 0, 1920), 500);
});

test("physical size label rounds the physical dimensions", () => {
  assert.equal(physicalSize({ w: 101, h: 49 }, { x: 1.5, y: 1.5 }), "152 × 74");
});
