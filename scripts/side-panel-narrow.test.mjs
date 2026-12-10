import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
const index = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");

// Issue #157: the info drawer used to be pushed past the window edge (and then
// clipped by .workspace) whenever the window got narrower than the rail, list,
// chat and drawer together, and the composer/sidebar labels deformed on the way.

test("the main window cannot shrink below the width the drawer needs", () => {
  assert.match(lib, /\.min_inner_size\(920\.0, 480\.0\)/);
  assert.match(index, /<body class="main-window">/);
  assert.match(style, /body\.main-window \{[^}]*min-width: 920px;/);
  // The records window is 880px wide and shares style.css: it must not inherit
  // the main window's floor, or it would grow a horizontal scrollbar.
  assert.doesNotMatch(style, /^body \{[^}]*min-width: 920px;/m);
});

test("an open drawer never pushes the chat below its 320px floor", () => {
  assert.match(style, /\.chat-main \{ flex: 1; min-width: 320px;/);
  assert.match(
    style,
    /\.chat-side \{ width: min\(var\(--side-width, 280px\), calc\(100cqw - 320px\)\); \}/,
  );
});

test("the columns row is a size container so the drawer can float as a last resort", () => {
  assert.match(style, /\.chat-columns \{[^}]*container-type: inline-size;/);
  assert.match(style, /container-name: chat-columns;/);
  assert.match(style, /@container chat-columns \(max-width: 599px\) \{/);
  assert.match(style, /\.chat-side:not\(\.collapsed\) \{[^}]*position: absolute;/);
  // Floating must still stay inside the row.
  assert.match(style, /width: min\(var\(--side-width, 280px\), calc\(100cqw - 120px\)\);/);
});

test("sidebar labels and the composer row keep their shape when narrow", () => {
  assert.match(style, /\.detail-row > span \{[^}]*white-space: nowrap;/);
  assert.match(style, /\.detail-row > span \{[^}]*text-overflow: ellipsis;/);
  assert.match(style, /\.detail-line strong \{[^}]*text-overflow: ellipsis;/);
  assert.match(style, /\.compose-toolbar \{[^}]*flex-wrap: wrap;/);
  assert.match(style, /\.tool-right \{[^}]*flex: none;/);
  assert.match(style, /\.send-btn \{[^}]*white-space: nowrap;/);
});

test("a small window keeps the stored drawer preference instead of rewriting it", () => {
  assert.doesNotMatch(direct, /shouldAutoCollapse/);
  assert.doesNotMatch(group, /shouldAutoCollapse/);
});
