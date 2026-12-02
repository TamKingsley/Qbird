// Regression tests for the QQ-style sidebar rework (2026-12-02 round):
// the ⋯ button toggles panels directly, the chat header spans the full
// window width with the sidebar below it, and the group detail panel uses
// the member-tile grid layout.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");

test("the chat header spans the full width and the sidebar sits below it", () => {
  const view = group.slice(group.indexOf("view(): string"), group.indexOf("  clear(): void"));
  const headerAt = view.indexOf("<header class=\"chat-header\"");
  const columnsAt = view.indexOf("<div class=\"chat-columns\">");
  const mainAt = view.indexOf("<div class=\"chat-main\">");
  assert.ok(headerAt >= 0 && columnsAt > headerAt && mainAt > columnsAt,
    "header must come before .chat-columns, which wraps .chat-main and the aside");
  assert.match(style, /\.self-chat\.has-info \{ display: flex; flex-direction: column; \}/);
  assert.match(style, /\.chat-columns \{ flex: 1; min-height: 0; display: flex; align-items: stretch; \}/);
  assert.match(direct, /<div class="chat-columns">/);
});

test("the ⋯ button toggles panels per conversation kind, no dropdown", () => {
  assert.doesNotMatch(main, /function openChatMenu/);
  const toggle = main.slice(main.indexOf("function toggleChatSidebar"), main.indexOf("/// Opens (or focuses)"));
  assert.match(toggle, /kind === "group"\) groupChat\.toggleSideMode\(\)/);
  assert.match(toggle, /kind === "direct"\) direct\.toggleInfo\(\)/);
  assert.match(toggle, /toggleSelfSide\(\)/);
});

test("the group detail panel uses the QQ-style member tile grid", () => {
  const view = group.slice(group.indexOf("view(): string"), group.indexOf("  clear(): void"));
  assert.match(view, /id="group-member-grid"/);
  assert.match(view, /data-action="toggle-member-grid"/);
  assert.match(view, /class="qq-switch"/);
  assert.match(view, /data-action="group-settings-clear"/);
  assert.match(view, /data-action="group-settings-exit"/);
  // dropped QQ-unfit entries
  assert.doesNotMatch(view, /群二维码/);
  assert.doesNotMatch(view, /保存到通讯录/);
  assert.match(group, /private paintMemberGrid\(/);
  assert.match(group, /member-tile member-add/);
});

test("the direct-chat sidebar follows the QQ layout", () => {
  const view = direct.slice(direct.indexOf("view(): string"));
  assert.match(view, /data-action="direct-find"[\s\S]{0,120}row-chev/);
  assert.match(view, /data-action="direct-clear-history"/);
  assert.match(view, /<details class="side-card side-advanced">/);
  assert.match(view, /id="direct-info-prefs"/);
});

test("the self chat has the same sidebar UX", () => {
  assert.match(main, /id="self-side"/);
  assert.match(main, /data-action="self-find"/);
  assert.match(main, /let selfSideOpen = true;/);
  assert.match(main, /function toggleSelfSide\(\)/);
  assert.match(main, /<div class="chat-columns">/);
});

test("styles for the new pieces exist", () => {
  assert.match(style, /\.member-grid \{/);
  assert.match(style, /\.detail-row \{/);
  assert.match(style, /\.qq-switch/);
  assert.match(style, /\.side-advanced/);
});

test("new labels are localized", () => {
  assert.match(i18n, /'查看更多':\s*\{\s*zh:/);
  assert.match(i18n, /'添加':\s*\{\s*zh:/);
  assert.match(i18n, /'收起':\s*\{\s*zh:/);
});
