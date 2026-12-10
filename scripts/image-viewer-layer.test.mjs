import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const styles = read("../src/style.css");
const viewer = read("../src/image_viewer.ts");
const forward = read("../src/merged_forward.ts");

/// Reads the first `z-index` declared inside the rule whose selector matches.
/// The stylesheet mixes formatted and one-line rules, so both are matched.
const layerOf = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = new RegExp(`${escaped}\\s*\\{`).exec(styles)?.index ?? -1;
  assert.ok(start >= 0, `${selector} rule missing`);
  const body = styles.slice(start, styles.indexOf("}", start));
  const match = /z-index:\s*(\d+)/.exec(body);
  assert.ok(match, `${selector} must declare a z-index`);
  return Number(match[1]);
};

test("the image lightbox sits above every dialog and banner it can be opened from", () => {
  // A forwarded chat log (z 90) shows picture bubbles; tapping one opens the
  // lightbox, which must cover the dialog and the pending-files banner instead
  // of slipping underneath them as it did while pinned at 40.
  const blocking = [
    ".close-dialog-backdrop",
    ".pending-banner",
    ".forward-backdrop",
    ".crop-backdrop",
    ".shake-capsule",
  ].map(layerOf);
  const lightbox = layerOf(".image-viewer");
  assert.ok(
    lightbox > Math.max(...blocking),
    `.image-viewer (${lightbox}) must outrank dialogs (${Math.max(...blocking)})`,
  );
});

test("the lightbox is a body-level overlay so no clipping ancestor can trap it", () => {
  assert.ok(
    /document\.body\.append\(viewer\.element\)/.test(viewer),
    "showImage must append the viewer to body",
  );
  assert.ok(forward.includes("showImage("), "forwarded picture bubbles must reuse the lightbox");
});

test("the window-close confirm stays reachable above the lightbox", () => {
  // Raising the lightbox puts it over every normal dialog, so the confirm that
  // blocks quitting has to sit on a higher system tier — otherwise closing the
  // window while a picture is open would look like a frozen black screen.
  const prompt = read("../src/close_prompt.ts");
  assert.ok(
    prompt.includes('"close-dialog-backdrop top-layer"'),
    "the close prompt must opt into the system tier",
  );
  assert.ok(
    layerOf(".close-dialog-backdrop.top-layer") > layerOf(".image-viewer"),
    "the close prompt must outrank the lightbox",
  );
});
