import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("the expanded sidebar carries a left-edge collapse handle", () => {
  assert.match(group, /<button class="side-handle" data-action="toggle-group-side"/);
  assert.match(group, /title="\$\{t\('收起群信息'\)\}"/);
});

test("a collapsed sidebar is fully hidden with no leftover rail", () => {
  assert.match(style, /\.chat-side\.collapsed \{ width: 0; border-left: 0; box-shadow: none; \}/);
  assert.match(style, /\.chat-side\.collapsed \.side-handle \{ display: none; \}/);
  assert.doesNotMatch(style, /\.chat-side\.collapsed \{ width: 16px/);
});

test("hovering the right edge reveals a floating expand button", () => {
  assert.match(group, /class="side-edge-zone"/);
  assert.match(group, /class="side-float" data-action="toggle-group-side"/);
  assert.match(style, /\.side-edge-zone \{ position: absolute; right: 0; top: 0; bottom: 0; width: 14px;/);
  assert.match(style, /\.side-edge-zone:hover \.side-float \{ display: grid; \}/);
  assert.match(style, /\.chat-side:not\(\.collapsed\) ~ \.side-edge-zone \{ display: none; \}/);
});

test("both entry points reuse the persisted toggle action", () => {
  assert.match(main, /'toggle-group-side'\) \{ groupChat\.toggleSide\(\); return; \}/);
  assert.match(group, /writeUiPref\(GROUP_SIDE_PREF, serializeSidePanel\(\{ open: this\.sideOpen, width: this\.sideWidth \}\)\)/);
});

test("the floating button is labelled for expansion in all languages", () => {
  const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
  assert.match(i18n, /'展开群信息':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
  assert.match(i18n, /'收起群信息':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
});
