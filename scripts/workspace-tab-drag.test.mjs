import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workspace = readFileSync(new URL("../src/workspace.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("tabs no longer rely on HTML5 drag, which WebView2 swallows on Windows", () => {
  // Tauri's native drag handler replaces WebView2's, so `draggable` and the HTML5
  // drag events never reach the page. Pointer events are the portable path.
  assert.doesNotMatch(workspace, /\.draggable\s*=\s*true/, "no draggable attribute");
  assert.doesNotMatch(workspace, /addEventListener\("dragstart"/, "no HTML5 dragstart");
  assert.doesNotMatch(workspace, /addEventListener\("dragend"/, "no HTML5 dragend");
  assert.doesNotMatch(workspace, /addEventListener\("dragover"/, "no HTML5 dragover");
  assert.doesNotMatch(workspace, /addEventListener\("drop"/, "no HTML5 drop");
});

test("pointer drag moves a tab across panes", () => {
  assert.match(workspace, /private startPointerDrag\(/, "drag starter exists");
  assert.match(workspace, /setPointerCapture\(event\.pointerId\)/, "captures the pointer");
  assert.match(workspace, /document\.elementFromPoint\(/, "hit-tests the drop target");
  assert.match(workspace, /resolveDropTarget\(/, "resolves a target from the pointer");
  assert.match(workspace, /this\.moveTab\(key, target\.group, target\.index\)/, "drops the tab");
  assert.match(
    workspace,
    /addEventListener\("pointerdown",\s*\(event\)\s*=>\s*this\.startPointerDrag\(/,
    "wired into createTab",
  );
});

test("a drag does not double-fire the tab click", () => {
  assert.match(workspace, /lastDragEnd\s*=\s*Date\.now\(\)/, "records the drag end");
  assert.match(
    workspace,
    /Date\.now\(\)\s*-\s*this\.lastDragEnd\s*<\s*250/,
    "click handler ignores the trailing click",
  );
});

test("the close button never starts a drag", () => {
  assert.match(workspace, /closest\("\.ws-tab-close"\)/, "close button is excluded");
});

test("a no-drag fallback moves the focused tab to the other pane", () => {
  assert.match(workspace, /private moveFocusedToOtherGroup\(/, "helper exists");
  assert.match(workspace, /t\("移到另一栏"\)/, "toolbar button is offered");
  assert.match(workspace, /if \(this\.split\) add\(/, "only while split is on");
});

test("native OS file drop is still used for staging attachments", () => {
  // The fix must not flip Tauri's dragDropEnabled; files dropped from Explorer
  // still need the native event so their absolute paths are available.
  assert.match(main, /\.onDragDropEvent\(/, "native drop listener retained");
});

test("the drag cursor and no-select guards are styled", () => {
  assert.match(css, /\.ws-tab\s*\{[^}]*user-select:\s*none/s, "tab text is not selectable");
  assert.match(css, /\.ws-tab\s*\{[^}]*touch-action:\s*none/s, "touch does not scroll");
  assert.match(css, /body\.ws-dragging\s*\{/, "dragging body state is styled");
});

test("the fallback copy exists in all three languages", () => {
  const at = i18n.indexOf("'移到另一栏'");
  assert.ok(at >= 0, "key defined");
  const line = i18n.slice(at, i18n.indexOf("\n", at));
  assert.equal((line.match(/zh:|tw:|en:/g) ?? []).length, 3, "zh/tw/en present");
});
