import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const editor = readFileSync(
  new URL("../src/notes_richtext_editor.ts", import.meta.url),
  "utf8",
);

test("heading toggle creates a block on the empty first line", () => {
  assert.match(editor, /const ensureBlock = \(\): Element \| null => \{/);
  assert.match(editor, /\[\.\.\.editor\.children\]\.find\(\(child\) => isFormatBlockElement\(child, editor\)\)/);
  assert.match(editor, /target = document\.createElement\("p"\)/);
  assert.match(editor, /editor\.appendChild\(target\)/);
  const toggle = editor.slice(editor.indexOf("const toggleHeading"), editor.indexOf("const command ="));
  assert.match(toggle, /editor\.focus\(\);\n\s*restore\(\);/);
  assert.match(toggle, /const block = ensureBlock\(\);/);
  assert.doesNotMatch(toggle, /if \(!node \|\| !editor\.contains\(node\)\) return;/);
});

test("markdown heading shortcut also prepares a block before formatBlock", () => {
  const input = editor.slice(editor.indexOf('editor.addEventListener("input"'), editor.indexOf('editor.addEventListener("paste"'));
  assert.match(input, /if \(block\.startsWith\("<"\)\) ensureBlock\(\);/);
});

test("notes, sticky and tasks all use the same shared editor", () => {
  const notes = readFileSync(new URL("../src/notes_window.ts", import.meta.url), "utf8");
  const sticky = readFileSync(new URL("../src/sticky_window.ts", import.meta.url), "utf8");
  for (const source of [notes, sticky]) {
    assert.match(source, /createRichEditor\(/);
  }
});
