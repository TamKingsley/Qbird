import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

const toolbar = main.slice(main.indexOf('<div class="side-search">'), main.indexOf('id="conversation-list"'));

test("the messages sidebar keeps a search input without the scope dropdown", () => {
  assert.ok(toolbar.length > 0, "messages sidebar toolbar must exist");
  assert.match(toolbar, /id="global-search"/);
  assert.doesNotMatch(toolbar, /id="search-conversation"/);
  assert.doesNotMatch(toolbar, /searchScopeOptionsHtml/);
});

test("the scope picker helper is removed and search always covers all conversations", () => {
  assert.doesNotMatch(main, /function searchScopeOptionsHtml/);
  assert.doesNotMatch(main, /let searchScopeKey/);
  assert.doesNotMatch(main, /searchScopeKey\.split/);
});

test("the add button opens the QQ quick-actions menu with a localized label", () => {
  assert.match(toolbar, /data-action="side-add" class="side-add"/);
  assert.match(main, /openSideAddMenu\(action as HTMLElement, event\)/);
  assert.match(main, /发起群聊/);
  assert.match(main, /添加朋友/);
});

test("the toolbar style exists and the old select rule is gone", () => {
  assert.match(style, /\.side-search \{\n  display: flex;/);
  assert.match(style, /\.side-search \.side-add/);
  assert.doesNotMatch(style, /\.side-search select/);
});

test("the start-a-chat label is localized in all three languages", () => {
  assert.match(i18n, /'发起聊天':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
});
