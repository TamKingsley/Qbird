import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isComposerInput } from "../src/emoji_panel.ts";

test("clicking any of the three composers collapses the sticker panel", () => {
  for (const id of ["direct-input", "group-input", "self-input"]) {
    assert.equal(isComposerInput(id), true, id);
  }
});

test("clicks elsewhere do not collapse the panel", () => {
  for (const id of [undefined, "", "emoji-toggle", "global-search", "contact-search"]) {
    assert.equal(isComposerInput(id), false, String(id));
  }
});

test("the collapse listener uses pointerdown, not focusin", () => {
  const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const collapse = source.indexOf('app.addEventListener("pointerdown"');
  assert.ok(collapse >= 0, "composer click should collapse via pointerdown");
  const focusin = source.indexOf('addEventListener("focusin"');
  assert.equal(focusin, -1, "focusin would collapse the panel after picking an emoji");
});

test("the picker has room for its content and hides horizontal overflow", () => {
  const source = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  const panel = source.slice(source.indexOf(".emoji-panel {"), source.indexOf(".emoji-panel[hidden]"));
  assert.match(panel, /width:\s*400px/, "picker should be wide enough for the emoji grid");
  assert.match(panel, /overflow-x:\s*hidden/, "no horizontal scrollbar");
  assert.match(panel, /overflow-y:\s*auto/, "still scroll vertically");
});

test("composer inputs keep an inset so text does not hug the edge", () => {
  const source = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  const editor = source.slice(source.indexOf(".chat-compose .compose-editor {"));
  assert.match(editor.slice(0, 400), /padding:\s*8px 10px/);
});
