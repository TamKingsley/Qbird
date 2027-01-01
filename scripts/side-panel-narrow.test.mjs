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
  assert.match(lib, /\.min_inner_size\(920\.0, 600\.0\)/);
  assert.match(index, /<body class="main-window">/);
  assert.match(style, /body\.main-window \{[^}]*min-width: 920px;/);
  // The records window is 880px wide and shares style.css: it must not inherit
  // the main window's floor, or it would grow a horizontal scrollbar.
  assert.doesNotMatch(style, /^body \{[^}]*min-width: 920px;/m);
});

test("the main window is tall enough for the full rail", () => {
  // Up to seven nav entries plus avatar, brand and lock/menu fit inside 600px.
  assert.match(style, /body\.main-window \{[^}]*min-height: 600px;/);
  const shell = style.match(/\.shell \{[^}]*\}/)?.[0] ?? "";
  assert.match(shell, /min-height: 600px/);
  // Rail items keep their size instead of squashing; an even shorter window
  // scrolls the rail rather than clipping the bottom cluster.
  const rail = style.match(/\.rail \{[^}]*\}/)?.[0] ?? "";
  assert.match(rail, /overflow-y: auto/);
  assert.match(rail, /scrollbar-width: none/);
  assert.match(style, /\.rail > \* \{[^}]*flex: none/);
  assert.match(style, /\.rail-nav \{[^}]*gap: 6px;[^}]*margin-top: 22px;/);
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
  assert.match(style, /@container chat-columns \(max-width: 700px\) \{/);
  assert.match(style, /\.chat-side:not\(\.collapsed\) \{[^}]*position: absolute;/);
  // Floating must still stay inside the row.
  assert.match(style, /width: min\(var\(--side-width, 280px\), calc\(100cqw - 120px\)\);/);
  // The keyboard hint used to wrap into its own row in a narrow column.
  assert.match(style, /\.compose-hint \{ display: none; \}/);
});

test("sidebar labels and the composer row keep their shape when narrow", () => {
  assert.match(style, /\.detail-row > span \{[^}]*white-space: nowrap;/);
  assert.match(style, /\.detail-row > span \{[^}]*text-overflow: ellipsis;/);
  assert.match(style, /\.detail-line strong \{[^}]*text-overflow: ellipsis;/);
  assert.match(style, /\.compose-toolbar \{[^}]*flex-wrap: wrap;/);
  assert.match(style, /\.tool-right \{[^}]*flex: none;/);
  assert.match(style, /\.send-btn \{[^}]*white-space: nowrap;/);
});

test("staged attachments stay in one compact row after a file drop", () => {
  const staging = style.match(/\.compose-staging \{[^}]*\}/)?.[0] ?? "";
  assert.match(staging, /flex-wrap:\s*nowrap/);
  assert.match(staging, /overflow-x:\s*auto/);
  assert.match(staging, /overflow-y:\s*hidden/);
  const item = style.match(/\.staged-item \{[^}]*\}/)?.[0] ?? "";
  assert.match(item, /width:\s*132px/);
  const name = style.match(/\.staged-name \{[^}]*\}/)?.[0] ?? "";
  assert.match(name, /white-space:\s*nowrap/);
  assert.match(name, /text-overflow:\s*ellipsis/);
  const placeholder =
    style.match(/\.chat-compose \.compose-editor:empty::before \{[^}]*\}/)?.[0] ?? "";
  assert.match(placeholder, /text-overflow:\s*ellipsis/);
});

test("a small window keeps the stored drawer preference instead of rewriting it", () => {
  assert.doesNotMatch(direct, /shouldAutoCollapse/);
  assert.doesNotMatch(group, /shouldAutoCollapse/);
});
