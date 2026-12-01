import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");

test("sticker picker accepts HEIC and HEIF files", () => {
  const filters = main.slice(main.indexOf("表情图片"), main.indexOf("表情图片") + 200);
  assert.match(filters, /"heic"/);
  assert.match(filters, /"heif"/);
});

test("sticker format copy mentions HEIC in all three locales", () => {
  const hint = i18n.slice(i18n.indexOf("'ws.emojiHint'"), i18n.indexOf("'ws.emojiHint'") + 400);
  assert.match(hint, /HEIC/);
  assert.equal((hint.match(/HEIC/g) ?? []).length >= 3, true, "zh/tw/en all mention HEIC");
});

test("backend detects HEIC brands and transcodes to PNG before storage", () => {
  const source = readFileSync(new URL("../src-tauri/src/stickers.rs", import.meta.url), "utf8");
  assert.match(source, /b"heic" \| b"heix"/, "HEIC ftyp brands recognized");
  assert.match(source, /heifer::decode_srgb/, "decoded to pixels");
  assert.match(source, /ImageFormat::Png/, "stored as PNG");
  assert.match(source, /STICKER_MAX_EDGE/, "decoded image is downscaled");
});
