import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { taskBodyHtml, taskBodySnippet } from "../src/task_body.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const center = read("../src/task_center.ts");
const i18n = read("../src/i18n.ts");
const SENTINEL = "<!--qbird-richtext-->";

test("old markdown bodies still render", () => {
  assert.equal(taskBodyHtml("**粗体**"), "<p><strong>粗体</strong></p>");
  assert.equal(taskBodyHtml("第一行\n第二行"), "<p>第一行<br>第二行</p>");
});

test("rich bodies unwrap to safe stored HTML", () => {
  assert.equal(
    taskBodyHtml(`${SENTINEL}<p>图文 <img data-note-image="x" src="data:image/png;base64,AA"></p>`),
    '<p>图文 <img data-note-image="x" src="data:image/png;base64,AA"></p>',
  );
});

test("preview strips markup from both formats", () => {
  assert.equal(taskBodySnippet("普通文字"), "普通文字");
  assert.equal(
    taskBodySnippet(`${SENTINEL}<p>图文 <img src="data:image/png;base64,AA">说明</p>`),
    "图文 说明",
  );
  assert.equal(taskBodySnippet(`${SENTINEL}<p>短</p>`, 1), "短");
});

test("task forms mount the shared WYSIWYG editor over hidden textareas", () => {
  for (const id of ["newBody", "editBody", "subBody"]) {
    assert.ok(center.includes(`id="${id}" rows`), `${id} textarea is gone`);
    assert.ok(center.includes(`<div id="${id}Host"></div>`), `${id} has no editor host`);
    assert.ok(center.includes(`wireRichBody(dialog, "${id}"`), `${id} is not wired`);
  }
  assert.match(center, /createRichEditor\(\{/);
  assert.match(center, /input\.value = wrapRichHtml\(html\)/);
  assert.match(center, /fileToThumbnailDataUrl\(file, 900\)/);
});

test("every task surface renders through the shared body helper", () => {
  assert.match(center, /taskBodyHtml\(task\.body\)/);
  assert.match(center, /taskBodyHtml\(sub\.body\)/);
  assert.match(center, /taskBodyHtml\(c\.body\)/);
  assert.match(center, /taskBodySnippet\(task\.body\)/);
  assert.match(center, /taskBodySnippet\(s\.body\)/);
  assert.match(i18n, /'task\.body\.placeholder':\s*\{\s*zh:/);
});
