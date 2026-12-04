import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");
const appState = read("../src-tauri/src/app_state.rs");
const lib = read("../src-tauri/src/lib.rs");
const i18n = read("../src/i18n.ts");

for (const [label, source] of [["direct", direct], ["group", group]]) {
  test(`${label} image menu offers "add to stickers" for HEIC and PNG`, () => {
    assert.match(source, /isStickerCandidate\(message\)/, "menu item is gated by image check");
    const candidate = source.slice(source.indexOf("private isStickerCandidate"));
    assert.match(candidate.slice(0, 200), /heic\|heif/, "HEIC accepted as sticker candidate");
    assert.match(candidate.slice(0, 200), /png\|jpe\?g\|gif/, "regular images still accepted");
  });
}

test("both chat views call a backend command that re-resolves the path", () => {
  assert.match(direct, /v1_add_sticker_from_message/, "direct chat command");
  assert.match(group, /v1_add_group_sticker_from_message/, "group chat command");
  assert.match(appState, /pub fn v1_add_sticker_from_message/, "direct command defined");
  assert.match(appState, /pub fn v1_add_group_sticker_from_message/, "group command defined");
  assert.match(appState, /group_attachment_path\(&group_id, &self_id, &message_id\)/, "group membership rechecked");
  assert.match(lib, /v1_add_sticker_from_message/, "direct command registered");
  assert.match(lib, /v1_add_group_sticker_from_message/, "group command registered");
});

test("new menu copy exists in all three locales", () => {
  for (const key of ["'添加到表情'", "'无法添加到表情'"]) {
    const at = i18n.indexOf(key);
    assert.ok(at >= 0, `${key} defined`);
    const entry = i18n.slice(at, i18n.indexOf("\n", at));
    assert.equal((entry.match(/zh:|tw:|en:/g) ?? []).length, 3, `${key} has zh/tw/en`);
  }
});

test("preview scope is unchanged by the sticker menu addition", () => {
  // isImageMessage must keep its original extension list so HEIC previews
  // (which the backend cannot serve) are not silently enabled.
  for (const [label, source] of [["direct", direct], ["group", group]]) {
    const fn = source.slice(source.indexOf("private isImageMessage"));
    assert.doesNotMatch(fn.slice(0, 180), /heic/, `${label} preview scope unchanged`);
  }
});
