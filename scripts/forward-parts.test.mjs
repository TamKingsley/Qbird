import assert from "node:assert/strict";
import test from "node:test";
import {
  isImageName,
  isImagePart,
  partsCopyText,
  partsFromBatch,
  partsFromManifest,
  partsMessageIds,
  partsText,
} from "../src/forward_parts.ts";

const messages = new Map([
  ["a1", { id: "a1", file_name: "photo.png", body: "" }],
  ["a2", { id: "a2", file_name: "plan.pdf", body: "plan.pdf" }],
]);
const lookup = (id) => messages.get(id) ?? null;

test("manifest order survives so text, image, text stay interleaved", () => {
  const parts = partsFromManifest(
    [
      { kind: "text", text: "先看这张" },
      { kind: "image", message_id: "a1" },
      { kind: "text", text: "再看附件" },
      { kind: "image", message_id: "a2" },
    ],
    lookup,
  );
  assert.deepEqual(parts, [
    { kind: "text", text: "先看这张" },
    { kind: "file", message_id: "a1", file_name: "photo.png", body: "" },
    { kind: "text", text: "再看附件" },
    { kind: "file", message_id: "a2", file_name: "plan.pdf", body: "plan.pdf" },
  ]);
});

test("an image that has not arrived is skipped instead of leaving a dead entry", () => {
  const parts = partsFromManifest(
    [
      { kind: "text", text: "只有文字还在" },
      { kind: "image", message_id: "missing" },
    ],
    lookup,
  );
  assert.deepEqual(parts, [{ kind: "text", text: "只有文字还在" }]);
});

test("legacy batches put the caption above the grid and keep upload order", () => {
  const parts = partsFromBatch("今天拍的", [
    { id: "a1", file_name: "photo.png", body: "" },
    { id: "a2", file_name: "plan.pdf", body: "plan.pdf" },
  ]);
  assert.deepEqual(
    parts.map((part) => (part.kind === "text" ? part.text : part.message_id)),
    ["今天拍的", "a1", "a2"],
  );
  assert.deepEqual(partsFromBatch("   ", []), []);
});

test("clipboard and text helpers never drop the text of a mixed bubble", () => {
  const parts = partsFromManifest(
    [
      { kind: "text", text: "标题" },
      { kind: "image", message_id: "a1" },
      { kind: "text", text: "结尾" },
    ],
    lookup,
  );
  assert.equal(partsText(parts), "标题\n结尾");
  assert.equal(partsCopyText(parts, "文件"), "标题\n[文件] photo.png\n结尾");
  assert.deepEqual(partsMessageIds(parts), ["a1"]);
});

test("only pictures join the mixed queue; other files stay standalone", () => {
  assert.equal(isImageName("photo.PNG"), true);
  assert.equal(isImageName("photo.webp"), true);
  assert.equal(isImageName("plan.pdf"), false);
  assert.equal(isImageName(null), false);
  assert.equal(isImagePart({ kind: "text", text: "hi" }), false);
  assert.equal(
    isImagePart({ kind: "file", message_id: "a1", file_name: "photo.png", body: "" }),
    true,
  );
  assert.equal(
    isImagePart({ kind: "file", message_id: "a2", file_name: "plan.pdf", body: "plan.pdf" }),
    false,
  );
});
