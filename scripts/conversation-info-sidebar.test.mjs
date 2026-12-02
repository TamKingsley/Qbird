import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("no bare edge handle on the direct-chat info sidebar", () => {
  assert.doesNotMatch(direct, /class="side-handle"/);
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
  assert.match(main, /action\?\.dataset\.action === ['"]self-find['"][\s\S]{0,80}openRecordsWindow\('self'/);
});

test("the ⋯ button toggles the sidebar directly instead of a dropdown menu", () => {
  assert.doesNotMatch(main, /function openChatMenu/);
  assert.match(main, /function toggleChatSidebar/);
  assert.match(main, /toggleChatSidebar\(action as HTMLElement\)/);
});

test("sidebar open state is still persisted through the KV pref", () => {
  assert.match(direct, /ui_direct_info|DIRECT_INFO_PREF/);
  assert.match(group, /ui_group_side/);
  assert.match(direct, /toggleInfo\(\)/);
  assert.match(group, /toggleSide\(\)/);
});
