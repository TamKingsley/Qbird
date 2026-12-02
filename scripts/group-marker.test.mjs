import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("a group marker helper exists with an accessible label", () => {
  assert.match(main, /function groupMark\(\)/);
  assert.match(main, /groupMark[\s\S]{0,300}aria-label/);
  assert.match(main, /t\(['"]群聊会话['"]\)/);
});

test("the marker is attached to group conversation rows only", () => {
  const groupBranch = main.slice(
    main.indexOf('if (conversation.kind === "group")'),
    main.indexOf("const contact = contacts.find"),
  );
  assert.match(groupBranch, /groupMark\(\)/);
  const directBranch = main.slice(main.indexOf("const contact = contacts.find"));
  assert.doesNotMatch(directBranch.slice(0, 1400), /groupMark\(\)/);
});

test("the marker is visible in both themes", () => {
  const block = style.slice(style.indexOf(".conversation-row .group-mark"), style.indexOf(".conversation-row .group-name"));
  assert.ok(block.length > 0, "group-mark CSS must exist");
  assert.match(block, /color:\s*currentColor/);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}/);
});

test("the group conversation label is localized in all three languages", () => {
  assert.match(i18n, /'群聊会话':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
});
