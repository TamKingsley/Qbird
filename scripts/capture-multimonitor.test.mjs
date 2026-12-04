import assert from "node:assert/strict";
import test from "node:test";
import {
  captureScale,
  clamp,
  cssPointToPhysical,
  physicalSize,
  rectToPhysical,
  windowAtPhysical,
  windowToCss,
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

test("window hit-test returns the topmost window containing the point", () => {
  // The backend returns front-to-back order, so the first containing match wins.
  const windows = [
    { x: 100, y: 100, width: 400, height: 300, title: "front" },
    { x: 0, y: 0, width: 1920, height: 1080, title: "back" },
  ];
  assert.equal(windowAtPhysical({ x: 200, y: 200 }, windows)?.title, "front");
  assert.equal(windowAtPhysical({ x: 900, y: 900 }, windows)?.title, "back");
  assert.equal(windowAtPhysical({ x: 3000, y: 3000 }, windows), null);
});

test("window hit-test handles a monitor with negative origin", () => {
  // A display left of the primary one has negative x on the virtual desktop.
  const windows = [{ x: -1920, y: 0, width: 1920, height: 1080, title: "left" }];
  assert.equal(windowAtPhysical({ x: -1000, y: 400 }, windows)?.title, "left");
  assert.equal(windowAtPhysical({ x: -1921, y: 400 }, windows), null);
});

test("window rectangle maps to overlay CSS pixels through the capture scale", () => {
  const win = { x: -1920, y: 0, width: 1920, height: 1080, title: "left" };
  assert.deepEqual(windowToCss(win, { x: -1920, y: 0 }, { x: 2, y: 2 }), {
    x: 0,
    y: 0,
    w: 960,
    h: 540,
  });
});

test("css and physical points round-trip through the origin and scale", () => {
  const origin = { x: -1920, y: 120 };
  const scale = { x: 1.5, y: 1.5 };
  const physical = cssPointToPhysical({ x: 640, y: 360 }, origin, scale);
  assert.deepEqual(physical, { x: -960, y: 660 });
  assert.deepEqual(
    windowToCss({ x: physical.x, y: physical.y, width: 150, height: 150, title: "" }, origin, scale),
    { x: 640, y: 360, w: 100, h: 100 },
  );
});
