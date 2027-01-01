import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseQuickCapture } from "../src/notes_quick_capture.ts";
import { applyMarkdownFormat } from "../src/notes_format.ts";
import { fontStack, reminderPresetEpoch } from "../src/notes_prefs.ts";
import {
  RICH_SENTINEL,
  isFormatBlockElement,
  isFormatBlockTag,
  isRichBody,
  noteSnippet,
  wrapRichHtml,
} from "../src/notes_richtext.ts";
import { markdownShortcut } from "../src/notes_markdown_shortcut.ts";

test("quick capture saves without a title and extracts trailing tags", () => {
  const draft = parseQuickCapture("明天开会带上 #工作 #周报 材料");
  assert.equal(draft?.title, "明天开会带上 材料");
  assert.equal(draft?.body, "明天开会带上 材料");
  assert.deepEqual(draft?.tags, ["工作", "周报"]);
});

test("quick capture uses the first line as a title and keeps the full body", () => {
  const draft = parseQuickCapture("## 购物清单\n牛奶、面包 #采购");
  assert.equal(draft?.title, "购物清单");
  assert.equal(draft?.body, "## 购物清单\n牛奶、面包");
  assert.deepEqual(draft?.tags, ["采购"]);
});

test("quick capture ignores hash inside words and deduplicates tags", () => {
  const draft = parseQuickCapture("C# 笔记 #a #a #b");
  assert.deepEqual(draft?.tags, ["a", "b"]);
  assert.equal(draft?.body, "C# 笔记");
});

test("quick capture rejects empty input and tag-only input", () => {
  assert.equal(parseQuickCapture("   "), null);
  assert.equal(parseQuickCapture("#只有标签"), null);
});

test("quick capture trims punctuation from tags", () => {
  const draft = parseQuickCapture("记一笔 #灵感，明天继续");
  assert.deepEqual(draft?.tags, ["灵感"]);
  assert.equal(draft?.body, "记一笔 ，明天继续");
});

test("notes center keeps conversation jump and theme-aware chrome", () => {
  const notes = readFileSync(new URL("../src/notes_window.ts", import.meta.url), "utf8");
  assert.match(notes, /notes-main-tab/);
  assert.match(notes, /notes-source-link/);
  assert.match(notes, /data-action="link-confirm"/);
  assert.doesNotMatch(notes, /notes-format-tools/);
  assert.doesNotMatch(notes, /notes-images-actions/);
  assert.match(notes, /notes-font-select/);
  assert.match(notes, /updateShellChrome/);
  assert.match(notes, /notes-version/);
  assert.doesNotMatch(notes, /notes-backup-hint/);
  assert.match(notes, /v1_data_archive_export/);
  assert.match(notes, /v1_data_archive_import/);
  assert.doesNotMatch(notes, /v1_notes_read_json/); // legacy plain JSON has no identity proof
  assert.match(notes, /dataArchive\.legacyRejected/);
  const css = readFileSync(new URL("../src/notes.css", import.meta.url), "utf8");
  assert.match(css, /--surface-warm/);
});

test("markdown format buttons insert markup and keep a usable caret span", () => {
  const bold = applyMarkdownFormat("开会", 2, 2, "bold");
  assert.equal(bold.value, "开会**重要内容**");
  assert.equal(bold.end - bold.start, 4);
  const todo = applyMarkdownFormat("买牛奶\n买面包", 0, 0, "todo");
  assert.equal(todo.value, "- [ ] 买牛奶\n买面包");
  const heading = applyMarkdownFormat("- 旧列表", 0, 0, "heading");
  assert.equal(heading.value, "## 旧列表");
});

test("font stacks fall back to the Qbird theme font", () => {
  assert.equal(fontStack(""), "var(--font-ui)");
  assert.match(fontStack("serif"), /SimSun/);
});

test("reminder presets stay in the future and round to the hour", () => {
  const now = new Date(2026, 0, 2, 7, 30).getTime() / 1000;
  assert.equal(reminderPresetEpoch("", now), null);
  const today = reminderPresetEpoch("today", now);
  const tomorrow = reminderPresetEpoch("tomorrow", now);
  const week = reminderPresetEpoch("week", now);
  assert.ok(today > now && today - now < 2 * 3600);
  assert.ok(tomorrow > now && tomorrow - now > 12 * 3600 && tomorrow - now < 36 * 3600);
  assert.ok(week - tomorrow >= 6 * 86400 - 3600);
  assert.equal(new Date(today * 1000).getMinutes(), 0);
});

test("rich notes use a sentinel and keep list snippets readable", () => {
  assert.equal(isRichBody("普通 Markdown"), false);
  const rich = wrapRichHtml('<p>图文</p><img data-note-image="img1">');
  assert.ok(rich.startsWith(RICH_SENTINEL));
  assert.equal(isRichBody(rich), true);
  assert.equal(noteSnippet(rich), "图文");
});

test("notes UI exposes the WYSIWYG editor and image tools", () => {
  const notes = readFileSync(new URL("../src/notes_window.ts", import.meta.url), "utf8");
  const rich = readFileSync(new URL("../src/notes_richtext_editor.ts", import.meta.url), "utf8");
  assert.match(notes, /createRichEditor/);
  assert.match(rich, /insertHTML/);
  assert.match(rich, /rich-area/);
});

test("markdown shortcuts upgrade plain typing into rich formats", () => {
  assert.deepEqual(markdownShortcut("# "), { tag: "h1", prefixLength: 2 });
  assert.deepEqual(markdownShortcut("## "), { tag: "h2", prefixLength: 3 });
  assert.deepEqual(markdownShortcut("- "), { tag: "ul", prefixLength: 2 });
  assert.deepEqual(markdownShortcut("1. "), { tag: "ol", prefixLength: 3 });
  assert.equal(markdownShortcut("hello"), null);
});

test("rich text sanitizer keeps inline images and their data URLs", () => {
  const source = readFileSync(new URL("../src/notes_richtext.ts", import.meta.url), "utf8");
  assert.match(source, /"IMG",/);
  assert.match(source, /\^data:image\\\//);
});

test("notes windows use in-app dialogs instead of native prompt and confirm", () => {
  const editor = readFileSync(new URL("../src/notes_richtext_editor.ts", import.meta.url), "utf8");
  const notes = readFileSync(new URL("../src/notes_window.ts", import.meta.url), "utf8");
  assert.doesNotMatch(editor, /window\.prompt/);
  assert.doesNotMatch(notes, /window\.confirm/);
  assert.match(editor, /showPrompt/);
  assert.match(notes, /showConfirm/);
});

test("format block detection never picks the contenteditable host", () => {
  const host = { tagName: "DIV" };
  const paragraph = { tagName: "P" };
  assert.equal(isFormatBlockElement(host, host), false);
  assert.equal(isFormatBlockElement(paragraph, host), true);
  assert.equal(isFormatBlockTag("H2"), true);
  assert.equal(isFormatBlockTag("SPAN"), false);
});

test("heading toggle keeps editor children intact", () => {
  const source = readFileSync(new URL("../src/notes_richtext_editor.ts", import.meta.url), "utf8");
  assert.match(source, /isFormatBlockElement\(element, editor\)/);
  assert.match(source, /current !== editor/);
  assert.match(source, /while \(block\.firstChild\) next\.appendChild\(block\.firstChild\)/);
});

test("italic formatting has a real em element and an explicit style rule", () => {
  const editor = readFileSync(new URL("../src/notes_richtext_editor.ts", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/notes.css", import.meta.url), "utf8");
  assert.match(editor, /toggleInline\("em"\)/);
  assert.match(css, /\.md-body em[\s\S]{0,80}font-style: italic/);
});

test("every archive export discloses identity binding and legacy incompatibility", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
  for (const key of [
    "archive.qbirdIdentityHint",
    "archive.chatIdentityHint",
    "archive.chatImportHint",
    "archive.boundTo",
    "archive.inspectBound",
  ]) {
    assert.match(
      main,
      new RegExp(`t\\("${key.replace(/\./g, "\\.")}"`),
      `${key} must be shown in the backup center`,
    );
    assert.ok(i18n.includes(`'${key}':`), `${key} must be translated`);
  }
  assert.match(main, /status\.backupGenerated[\s\S]{0,160}id: shortId/);
  assert.doesNotMatch(main, /兼容旧版文字档案/);
});

test("legacy plain-json notes commands stay unregistered and undefined", () => {
  const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const notes = readFileSync(new URL("../src-tauri/src/notes.rs", import.meta.url), "utf8");
  // Notes backup moved to the password-protected .qnote archive
  // (v1_data_archive_export / v1_data_archive_import). The old helpers read and
  // overwrote any user-chosen .json path on disk, had no caller left in the UI,
  // and only widened the IPC surface, so they must not come back.
  assert.doesNotMatch(lib, /notes::v1_notes_read_json|notes::v1_notes_write_json/);
  assert.doesNotMatch(notes, /pub fn v1_notes_read_json|pub fn v1_notes_write_json/);
});
