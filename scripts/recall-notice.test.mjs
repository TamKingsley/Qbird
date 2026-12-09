import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const helper = read("../src/recall_notice.ts");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");
const main = read("../src/main.ts");
const css = read("../src/style.css");
const i18n = read("../src/i18n.ts");

test("all chat views render recalls through the shared notice helper", () => {
  assert.match(
    helper,
    /export function appendRecallNotice\(row: HTMLElement, text: string\): void/,
  );
  for (const [name, source, importLine] of [
    ["direct chat", direct, 'from "./recall_notice"'],
    ["group chat", group, "from './recall_notice'"],
    ["self chat", main, "from './recall_notice'"],
  ]) {
    assert.ok(source.includes(importLine), `${name} does not import the notice helper`);
    assert.ok(source.includes("appendRecallNotice("), `${name} does not render a notice`);
    assert.ok(
      !source.includes("message-bubble recalled"),
      `${name} still paints a recall as a chat bubble`,
    );
  }
  assert.ok(!main.includes('body.classList.add("recalled")'));
});

test("recall notice is a centered, avatar-free system event", () => {
  assert.ok(helper.includes('row.classList.add("recall-notice-row")'));
  assert.ok(helper.includes('note.className = "recall-notice"'));
  assert.ok(helper.includes('note.setAttribute("role", "note")'));
  assert.ok(!helper.includes("messageAvatar"), "notice must not render an avatar");
  assert.match(css, /\.message-row\.recall-notice-row[\s\S]{0,180}justify-content: center/);
  assert.match(css, /\.recall-notice\s*\{[^}]*border-radius: 999px/);
  assert.match(css, /\.recall-notice::before\s*\{[^}]*content: "↩"/);
  assert.ok(!css.includes(".message-bubble.recalled"), "dashed bubble style is still present");
});

test("recall copy stays localized in all languages", () => {
  for (const key of ["你撤回了一条消息", "撤回了一条消息"]) {
    const line = i18n.split("\n").find((row) => row.includes(`'${key}'`));
    assert.ok(line, `missing i18n key ${key}`);
    assert.match(line, /zh:/);
    assert.match(line, /tw:/);
    assert.match(line, /en:/);
  }
});
