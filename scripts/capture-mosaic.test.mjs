import assert from "node:assert/strict";
import test from "node:test";
import { detectTextRegions, mosaicGrid } from "../src/capture_mosaic_geometry.ts";

test("mosaic grid rounds block sizes and never returns zero cells", () => {
  assert.deepEqual(mosaicGrid({ x: 0, y: 0, w: 100, h: 50, block: 12 }), { cols: 9, rows: 5 });
  assert.deepEqual(mosaicGrid({ x: 0, y: 0, w: 10, h: 10, block: 0 }), { cols: 5, rows: 5 });
  assert.deepEqual(mosaicGrid({ x: 0, y: 0, w: 0, h: 0, block: 8 }), { cols: 1, rows: 1 });
});

function syntheticImage(width, height, textRows) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 240;
    pixels[i + 1] = 240;
    pixels[i + 2] = 240;
    pixels[i + 3] = 255;
  }
  for (const row of textRows) {
    for (let y = row; y < row + 2; y += 1) {
      for (let x = 2; x < width - 2; x += 2) {
        for (let channel = 0; channel < 3; channel += 1) {
          pixels[(y * width + x) * 4 + channel] = 20;
        }
      }
    }
  }
  return pixels;
}

test("auto detection finds high-contrast rows", () => {
  const pixels = syntheticImage(100, 60, [10, 30]);
  const regions = detectTextRegions(pixels, 100, 60);
  assert.ok(regions.length >= 2, JSON.stringify(regions));
  assert.deepEqual(regions[0], { x: 0, y: 10, w: 100, h: 2 });
});

test("auto detection ignores a flat image", () => {
  const pixels = new Uint8ClampedArray(40 * 40 * 4).fill(255);
  assert.deepEqual(detectTextRegions(pixels, 40, 40), []);
});

test("auto detection rejects undersized input", () => {
  assert.deepEqual(detectTextRegions(new Uint8ClampedArray(4), 1, 1), []);
});
