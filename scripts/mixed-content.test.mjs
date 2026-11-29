import test from "node:test";
import assert from "node:assert/strict";
import {
  insertImageMarker,
  moveImageMarker,
  parseComposerParts,
  removeImageMarker,
  stripImageMarkers,
  toMixedQueueParts,
} from "../src/mixed_content.ts";

const first = { token: "【图片1】", path: "C:/images/one.png" };
const second = { token: "【图片2】", path: "C:/images/two.jpg" };

test("inserts an image marker at the selected range", () => {
  assert.deepEqual(insertImageMarker("hello world", first.token, 6, 11), {
    value: `hello ${first.token}`,
    caret: 6 + first.token.length,
  });
});

test("preserves text and image order in the queue payload", () => {
  const value = `先看${first.token}，再看${second.token}。`;
  assert.deepEqual(toMixedQueueParts(value, [first, second]), [
    { kind: "text", text: "先看" },
    { kind: "image", path: first.path },
    { kind: "text", text: "，再看" },
    { kind: "image", path: second.path },
    { kind: "text", text: "。" },
  ]);
});

test("moves an image across the adjacent text segment without losing content", () => {
  const value = `before${first.token}middle${second.token}after`;
  assert.equal(
    moveImageMarker(value, [first, second], first.token, -1),
    `${first.token}beforemiddle${second.token}after`,
  );
  assert.equal(
    moveImageMarker(value, [first, second], first.token, 1),
    `beforemiddle${first.token}${second.token}after`,
  );
});

test("removes markers and cleans them from saved text drafts", () => {
  const value = `keep ${first.token} this ${second.token}`;
  assert.equal(removeImageMarker(value, first.token), `keep  this ${second.token}`);
  assert.equal(stripImageMarkers(value, [first, second]), "keep  this ");
  assert.deepEqual(parseComposerParts("plain text", []), [{ kind: "text", text: "plain text" }]);
});
