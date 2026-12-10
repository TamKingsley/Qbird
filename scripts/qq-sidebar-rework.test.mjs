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

test("group/direct/self: full-width header on top, sidebar below it", () => {
  // group template: header before .chat-columns
  const groupView = group.slice(group.indexOf("view(): string"), group.indexOf("  clear(): void"));
  const gHeader = groupView.indexOf('<header class="chat-header"');
  const gColumns = groupView.indexOf('<div class="chat-columns">');
  assert.ok(gHeader >= 0 && gColumns > gHeader, "group: header must precede .chat-columns");
  // direct/self templates: header back on top (not inside .chat-main)
  const selfView = main.slice(main.indexOf("selfChatView(): string"));
  for (const [src, name] of [
    [direct, "direct"],
    [selfView, "self"],
  ]) {
    const columnsAt = src.indexOf('<div class="chat-columns">');
    const mainAt = src.indexOf('<div class="chat-main">');
    const headerAt = src.indexOf('<header class="chat-header"');
    assert.ok(
      headerAt >= 0 && columnsAt > headerAt && mainAt > columnsAt,
      `${name}: header must precede .chat-columns, which wraps .chat-main and the aside`,
    );
  }
  assert.match(style, /\.self-chat\.has-info \{ display: flex; flex-direction: column; \}/);
  assert.match(
    style,
    /\.chat-columns \{[^}]*flex: 1;[^}]*min-height: 0;[^}]*display: flex;[^}]*align-items: stretch;[^}]*container-type: inline-size;/,
  );
});

test("the ⋯ button toggles panels per conversation kind, no dropdown", () => {
  assert.doesNotMatch(main, /function openChatMenu/);
  const toggle = main.slice(
    main.indexOf("function toggleChatSidebar"),
    main.indexOf("/// Opens (or focuses)"),
  );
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
  const view = direct.slice(
    direct.indexOf("view(): string"),
    direct.indexOf("  /// A saved remark"),
  );
  assert.match(view, /data-action="direct-find"[\s\S]{0,120}row-chev/);
  assert.match(view, /data-action="direct-clear-history"/);
  assert.match(view, /id="direct-info-prefs"/);
  // address editor removed per review — no advanced fold in the sidebar
  assert.doesNotMatch(view, /side-advanced/);
  assert.doesNotMatch(view, /direct-info-address/);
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
  // the add tile must be high-contrast (accent), not near-invisible
  assert.match(style, /\.member-tile\.member-add \{[\s\S]{0,220}cursor: pointer/);
  assert.match(style, /\.member-add-box \{[\s\S]{0,220}color: var\(--accent\)/);
});

test("new labels are localized", () => {
  assert.match(i18n, /'查看更多':\s*\{\s*zh:/);
  assert.match(i18n, /'添加':\s*\{\s*zh:/);
  assert.match(i18n, /'收起':\s*\{\s*zh:/);
});

test("review round 4: avatar gate, invite-for-all, self-open fix, compose spacing", () => {
  // only owners/admins see the group-avatar row in the detail panel
  const view = group.slice(group.indexOf("view(): string"), group.indexOf("  clear(): void"));
  assert.match(view, /canManage \? `<p class="detail-line"><span>\$\{t\('群头像'\)\}/);
  // the member-grid add tile is shown to every member (no canManage gate)
  const grid = group.slice(
    group.indexOf("private paintMemberGrid"),
    group.indexOf("/// The multi-select picker"),
  );
  assert.doesNotMatch(grid, /this\.canManage/);
  // opening the self chat clears a mounted group so the click cannot look dead
  assert.match(main, /async function openSelf\(\)[\s\S]{0,300}groupChat\.clear\(\);/);
  assert.match(style, /\.chat-compose label \{\s*display: block;\s*margin-bottom: 6px;/);
});

test("review round 6: picker footer buttons and history dialog header are not clipped", () => {
  // evenly sized footer buttons with a real gap (no crowding / edge hugging)
  const buttons = style.slice(style.indexOf(".group-pick-actions button,"));
  assert.match(buttons, /min-width: 86px;[\s\S]{0,80}white-space: nowrap;/);
  assert.match(style, /\.group-pick-actions \{ gap: 10px; \}/);
  // the history header owns its layer so message rows cannot paint over the title
  assert.match(style, /\.group-history-modal \{\s*position: relative;\s*isolation: isolate;/);
  assert.match(
    style,
    /\.group-history-modal \.side-card-head \{[\s\S]{0,120}z-index: 2;[\s\S]{0,120}background: var\(--surface\);/,
  );
  assert.match(
    style,
    /\.group-history-modal \.group-history-list \{[\s\S]{0,120}overflow-y: auto;/,
  );
});
