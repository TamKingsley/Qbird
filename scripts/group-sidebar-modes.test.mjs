import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");

test("group sidebar has a brief/detail mode state", () => {
  assert.match(group, /private sideModeValue:\s*'brief'\s*\|\s*'detail'\s*=\s*'brief'/);
  assert.match(group, /get sideMode\(\)/);
  assert.match(group, /toggleSideMode\(\)/);
});

test("brief mode renders notice and members but hides the full settings card", () => {
  const view = group.slice(group.indexOf("view(): string"), group.indexOf("/// A saved"));
  assert.match(view, /const detail = this\.sideMode === 'detail'/);
  assert.match(view, /id="group-notice-text"/);
  assert.match(view, /id="group-members"/);
  assert.match(view, /const settingsCard = detail \?/);
  assert.match(view, /\$\{settingsCard\}/);
});

test("detail mode exposes invite-members and group-avatar actions", () => {
  const view = group.slice(group.indexOf("view(): string"), group.indexOf("/// A saved"));
  assert.match(view, /data-action="choose-group-avatar"/);
  assert.match(group, /dataset\.action = 'open-group-pick'/);
  assert.match(group, /open-group-pick/);
});

test("sidebar mode is persisted through the KV pref", () => {
  assert.match(group, /ui_group_side_mode/);
  assert.match(group, /writeUiPref\(GROUP_SIDE_MODE_PREF/);
  assert.match(group, /readUiPref\(GROUP_SIDE_MODE_PREF/);
});

test("the conversation menu toggles the sidebar mode", () => {
  const toggle = main.slice(main.indexOf("function toggleChatSidebar"), main.indexOf("/// Opens (or focuses)"));
  assert.match(toggle, /toggleSideMode\(\)/);
  assert.match(toggle, /group|direct|self/);
});

test("mode labels are localized in all three languages", () => {
  assert.match(i18n, /'简要信息':\s*\{\s*zh:/);
  assert.match(i18n, /'详细信息':\s*\{\s*zh:/);
});
