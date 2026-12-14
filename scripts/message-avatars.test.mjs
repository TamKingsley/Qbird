import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const style = read("../src/style.css");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");

test("grouped messages keep their avatar instead of hiding it", () => {
  assert.doesNotMatch(style, /\.message-row\.grouped \.message-avatar \{[^}]*visibility:\s*hidden/);
  assert.match(style, /\.message-row\.grouped \.message-avatar \{[^}]*visibility:\s*visible/);
});

test("both direct and group rows append an avatar beside the bubble", () => {
  assert.match(direct, /row\.append\(avatar, column\)/);
  assert.match(group, /row\.append\(avatar, column\)/);
});

test("own bubbles still use the self avatar", () => {
  assert.match(direct, /messageAvatar\(\s*incoming \? message\.sender : "self"/);
  assert.match(group, /messageAvatar\(incoming \? message\.sender : 'self'/);
});
