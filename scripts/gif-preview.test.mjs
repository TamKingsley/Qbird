import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const directChat = read("../src/direct_chat.ts");
const groupChat = read("../src/group_chat.ts");
const appState = read("../src-tauri/src/app_state.rs");
const files = read("../src-tauri/src/files.rs");

test("direct chat treats .gif attachments as inline images", () => {
  assert.ok(directChat.includes("isImageMessage"));
  assert.ok(directChat.includes("(png|jpe?g|gif|webp|bmp)$/i"));
});

test("group chat treats .gif attachments as inline images", () => {
  assert.ok(groupChat.includes("isImageMessage"));
  assert.ok(groupChat.includes("(png|jpe?g|gif|webp|bmp)$/i"));
});

test("both chat views render image previews from a data URL in an img element", () => {
  assert.match(directChat, /document\.createElement\("img"\)/);
  assert.match(groupChat, /document\.createElement\("img"\)/);
  assert.match(directChat, /preview\.data_url/);
  assert.match(groupChat, /preview\.data_url/);
});

test("backend image detection includes gif", () => {
  assert.match(files, /"png" \| "jpg" \| "jpeg" \| "gif" \| "webp" \| "bmp"/);
});

test("attachment preview maps gif to image/gif MIME", () => {
  assert.match(appState, /"gif" => "image\/gif"/);
});

test("composer staging accepts gif files in both chat views", () => {
  assert.match(directChat, /extensions: \["png", "jpg", "jpeg", "gif", "webp", "bmp"\]/);
  assert.match(groupChat, /extensions: \["png", "jpg", "jpeg", "gif", "webp", "bmp"\]/);
});
