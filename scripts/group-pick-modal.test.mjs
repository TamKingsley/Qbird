import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");

test("the picker opens as a centered modal instead of an inline sidebar panel", () => {
  assert.match(group, /className = 'group-pick-overlay'/);
  assert.match(group, /className = 'group-pick-modal'/);
  assert.match(group, /setAttribute\('role', 'dialog'\)/);
  assert.match(group, /setAttribute\('aria-modal', 'true'\)/);
  assert.doesNotMatch(group, /className = 'group-pick-panel'/);
  assert.doesNotMatch(group, /this\.paintAddMember\(box/);
});

test("the modal keeps locked in-group rows, the filter and the QQ attach row", () => {
  const body = group.slice(group.indexOf("private paintAddMember(inGroup"), group.indexOf("openHistoryDialog(): void"));
  assert.match(body, /this\.renderPickRows\(list, inGroup\)/);
  assert.match(body, /group-sync-toggle/);
  assert.match(body, /附加聊天记录/);
  assert.match(body, /open-history-pick/);
  assert.doesNotMatch(body, /group-history-pick/);
  assert.match(group, /group-history-list/);
  assert.match(group, /group-pick-row\$\{locked \? ' locked' : ''\}/);
});

test("the secondary history dialog has a live count and clear-selection", () => {
  const body = group.slice(group.indexOf("openHistoryDialog(): void"), group.indexOf("private refreshAttachLimit"));
  assert.match(body, /选择以下消息/);
  assert.match(body, /取消选中/);
  assert.match(body, /repaintHistoryCount\(\)/);
  assert.match(group, /private repaintHistoryCount\(\)/);
});

test("the right column echoes the chosen members with removable rows", () => {
  assert.match(group, /className = 'group-pick-chosen'/);
  assert.match(group, /function renderPickChosen|private renderPickChosen\(host: HTMLElement\): void \{/);
  const chosen = group.slice(group.indexOf("private renderPickChosen"), group.indexOf("openPickModal(): void"));
  assert.match(chosen, /在左侧勾选要邀请的联系人/);
  assert.match(chosen, /this\.picked\.delete\(fingerprint\)/);
  assert.match(group, /this\.renderPickChosen\(chosen\)/);
});

test("confirming sends the batch and closes the modal; cancel clears the selection", () => {
  const addMembers = group.slice(group.indexOf("async addMembers(): Promise<void>"), group.indexOf("async setAdmin"));
  assert.match(addMembers, /this\.closePickModal\(\)/);
  assert.match(group, /dataset\.action = 'add-group-members'/);
  assert.match(group, /dataset\.action = 'close-group-pick'/);
  assert.match(group, /this\.picked\.clear\(\); this\.closePickModal\(\);/);
});

test("the actions are dispatched from the app click handler", () => {
  assert.match(main, /'open-group-pick'\) \{ groupChat\.openPickModal\(\); return; \}/);
  assert.match(main, /'close-group-pick'\) \{ groupChat\.closePickModal\(\); return; \}/);
  assert.match(main, /'add-group-members'\) \{ void groupChat\.addMembers\(\); return; \}/);
});

test("the modal style exists with a two-column layout", () => {
  assert.match(style, /\.group-pick-overlay \{/);
  assert.match(style, /\.group-pick-modal \{[\s\S]*?display: flex;/);
  assert.match(style, /\.group-pick-left \{/);
  assert.match(style, /\.group-pick-right \{/);
  assert.match(style, /\.group-pick-chosen-row \{/);
});

test("the new modal labels are localized in all three languages", () => {
  assert.match(i18n, /'添加成员':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
  assert.match(i18n, /'在左侧勾选要邀请的联系人':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
});
