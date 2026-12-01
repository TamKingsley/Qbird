import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("no bare edge handle on either info sidebar", () => {
  assert.doesNotMatch(direct, /class="side-handle"/);
  assert.doesNotMatch(group, /class="side-handle"/);
  assert.doesNotMatch(style, /\.chat-side\.collapsed\s*\{\s*width:\s*16px/);
});

test("inline search is gone from the sidebars", () => {
  assert.doesNotMatch(direct, /id="direct-info-search"/);
  assert.doesNotMatch(direct, /id="direct-search-query"/);
  assert.doesNotMatch(group, /id="group-search"/);
  assert.doesNotMatch(group, /group-search-run/);
});

test("find-chat actions pop the standalone records window", () => {
  assert.match(main, /action\?\.dataset\.action === ['"]direct-find['"][\s\S]{0,160}openRecordsWindow\('direct'/);
  assert.match(main, /action\?\.dataset\.action === ['"]group-settings-search['"][\s\S]{0,160}openRecordsWindow\('group'/);
  const menu = main.slice(main.indexOf("function openChatMenu"), main.indexOf("/// Opens (or focuses)"));
  assert.doesNotMatch(menu, /toggleSearch\(\)/);
  assert.match(menu, /openRecordsWindow/);
});

test("both conversation menus expose an explicit sidebar toggle", () => {
  const menu = main.slice(main.indexOf("function openChatMenu"), main.indexOf("/// Opens (or focuses)"));
  assert.match(menu, /toggle-direct-info|toggleInfo\(\)/);
  assert.match(menu, /toggle-group-side|toggleSide\(\)/);
  assert.match(menu, /clearHistory\(\)/);
});

test("sidebar open state is still persisted through the KV pref", () => {
  assert.match(direct, /ui_direct_info|DIRECT_INFO_PREF/);
  assert.match(group, /ui_group_side/);
  assert.match(direct, /toggleInfo\(\)/);
  assert.match(group, /toggleSide\(\)/);
});
