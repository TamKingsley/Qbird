import test from "node:test";
import assert from "node:assert/strict";
import {
  editorQueueParts,
  editorParts,
  editorText,
  insertImageMarker,
  moveImageMarker,
  parseComposerParts,
  removeImageMarker,
  serializeEditor,
  stagedPreviewFrom,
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

// Minimal DOM stubs for the contenteditable layer (node:test has no document).
const textNode = (text) => ({ nodeType: 3, textContent: text, childNodes: [] });
const elementNode = (tag, children, attrs = {}) => ({
  nodeType: 1,
  tagName: tag,
  childNodes: children,
  getAttribute: (key) => attrs[key] ?? null,
});
const imageNode = (token) => elementNode("SPAN", [], { "data-img-token": token });

test("editorParts walks DOM order across text and atomic image nodes", () => {
  const root = elementNode("DIV", [
    textNode("先看"),
    imageNode(first.token),
    textNode("，再看"),
    imageNode(second.token),
    textNode("。"),
  ]);
  assert.deepEqual(editorParts(root), [
    { kind: "text", text: "先看" },
    { kind: "image", token: first.token },
    { kind: "text", text: "，再看" },
    { kind: "image", token: second.token },
    { kind: "text", text: "。" },
  ]);
  assert.equal(editorText(root), "先看，再看。");
});

test("serializeEditor keeps stickers and text interleaved for re-render", () => {
  const root = elementNode("DIV", [
    textNode("先看"),
    imageNode(first.token),
    textNode("，再看"),
    imageNode(second.token),
    textNode("。"),
  ]);
  // Tokens survive in the snapshot while editorText (the saved draft) drops
  // them — that difference is what lets render() rebuild inline image nodes.
  assert.equal(serializeEditor(root), `先看${first.token}，再看${second.token}。`);
  assert.equal(editorText(root), "先看，再看。");
});

test("editorQueueParts maps DOM parts to ordered paths and drops orphans", () => {
  const parts = [
    { kind: "text", text: "A" },
    { kind: "image", token: first.token },
    { kind: "image", token: "【图片99】" },
    { kind: "text", text: "B" },
  ];
  assert.deepEqual(editorQueueParts(parts, [first, second]), [
    { kind: "text", text: "A" },
    { kind: "image", path: first.path },
    { kind: "text", text: "B" },
  ]);
});

test("editorParts turns line breaks into text separators", () => {
  const root = elementNode("DIV", [
    textNode("one"),
    elementNode("BR", []),
    textNode("two"),
    elementNode("DIV", [textNode("three")]),
  ]);
  assert.deepEqual(editorParts(root), [{ kind: "text", text: "one\ntwo\nthree" }]);
});

function stagedClickTarget({
  src = "data:image/png;base64,AA",
  alt = "shot.png",
  title = "shot.png",
  inComposer = true,
} = {}) {
  const image = {
    getAttribute: (key) => ({ src, alt, title })[key] ?? null,
  };
  const node = {
    closest: (selector) =>
      selector === "[data-img-token]"
        ? node
        : selector === ".compose-editor"
          ? inComposer
            ? {}
            : null
          : null,
    querySelector: (selector) => (selector === "img" ? image : null),
  };
  const target = {
    closest: (selector) => (selector === "[data-img-token]" ? node : null),
  };
  return { target, node };
}

test("staged inline image in the composer resolves to its thumbnail", () => {
  assert.deepEqual(stagedPreviewFrom(stagedClickTarget().target), {
    src: "data:image/png;base64,AA",
    name: "shot.png",
  });
});

test("staged image falls back to the filename tooltip", () => {
  assert.equal(
    stagedPreviewFrom(stagedClickTarget({ alt: "", title: "shot.png" }).target).name,
    "shot.png",
  );
});

test("staged image without a thumbnail or outside a composer is not previewable", () => {
  assert.equal(stagedPreviewFrom(stagedClickTarget({ src: "" }).target), null);
  assert.equal(stagedPreviewFrom(stagedClickTarget({ inComposer: false }).target), null);
  assert.equal(stagedPreviewFrom(null), null);
});
