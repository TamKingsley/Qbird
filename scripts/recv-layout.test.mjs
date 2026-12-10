import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const main = read("../src/main.ts");
const i18n = read("../src/i18n.ts");
const css = read("../src/style.css");
const files = read("../src-tauri/src/files.rs");
const storage = read("../src-tauri/src/storage.rs");
const appState = read("../src-tauri/src/app_state.rs");
const lib = read("../src-tauri/src/lib.rs");

test("settings exposes one template input per conversation kind with variable chips", () => {
  assert.match(main, /id="recv-layout-direct" class="recv-layout-input" type="text"/);
  assert.match(main, /id="recv-layout-group" class="recv-layout-input" type="text"/);
  assert.match(main, /data-action="insert-layout-var"/);
  assert.match(main, /\["name", "group", "sender", "date"\]/, "all four variables are chipped");
  assert.match(main, /data-var="\{\$\{name\}\}"/, "chip carries the variable token");
  assert.match(main, /layoutVarChips\("recv-layout-direct"\)/);
  assert.match(main, /layoutVarChips\("recv-layout-group"\)/);
});

test("template drafts update on typing and drive the live preview", () => {
  assert.match(
    main,
    /target\.id === 'recv-layout-direct'\) \{ layoutDraftDirect = target\.value; scheduleLayoutPreview\(\); return; \}/,
  );
  assert.match(
    main,
    /target\.id === 'recv-layout-group'\) \{ layoutDraftGroup = target\.value; scheduleLayoutPreview\(\); return; \}/,
  );
  assert.match(
    main,
    /invoke<RecvLayoutPreview>\("v1_recv_layout_preview", \{/,
    "preview uses the backend renderer",
  );
  assert.match(main, /#recv-layout-preview code/, "preview rows are updated in place");
  assert.match(main, /nameLabel: t\("pr.layoutSampleName"\)/, "preview samples follow the UI language");
  assert.match(main, /groupLabel: t\("pr.layoutSampleGroup"\)/, "group sample is localized");
  assert.match(main, /senderLabel: t\("pr.layoutSampleSender"\)/, "sender sample is localized");
});

test("save validates locally with translated errors; reset restores defaults", () => {
  assert.match(main, /function validateLayoutTemplate\(template: string\): string \| null \{/);
  assert.match(main, /template\.split\(\/\[\/\\\\\]\/\)\.filter/, "depth counted like the backend");
  assert.match(
    main,
    /invoke<FileRecvSettings>\("v1_set_file_recv_layout", \{ kind: "direct", template: direct \}\)/,
  );
  assert.match(
    main,
    /invoke<FileRecvSettings>\("v1_set_file_recv_layout", \{ kind: "group", template: group \}\)/,
  );
  assert.match(
    main,
    /invoke<FileRecvSettings>\("v1_set_file_recv_layout", \{ kind: "direct", template: null \}\)/,
    "reset sends null to restore the built-in default",
  );
});

test("every layout string is translated for zh-CN, zh-TW and en", () => {
  const keys = [
    "pr.layoutTitle",
    "pr.layoutDirect",
    "pr.layoutGroup",
    "pr.layoutPlaceholder",
    "pr.layoutPreview",
    "pr.layoutPreviewPending",
    "pr.layoutSampleName",
    "pr.layoutSampleGroup",
    "pr.layoutSampleSender",
    "pr.layoutHint",
    "pr.saveLayout",
    "pr.resetLayout",
    "pr.layoutSaved",
    "pr.layoutReset",
    "pr.layoutErrTooLong",
    "pr.layoutErrControl",
    "pr.layoutErrUnknownVar",
    "pr.layoutErrBraces",
    "pr.layoutErrDepth",
  ];
  for (const key of keys) {
    const line = i18n.split("\n").find((text) => text.includes(`'${key}':`));
    assert.ok(line, `${key} missing`);
    assert.match(line, /zh: '.*'/, `${key} zh`);
    assert.match(line, /tw: '.*'/, `${key} tw`);
    assert.match(line, /en: '.*'/, `${key} en`);
    assert.ok(!line.includes("TODO"), `${key} not a placeholder`);
  }
});

test("layout styles use theme variables only so light/dark and palettes adapt", () => {
  const block =
    css.match(
      /\/\* ---------- receive-folder layout templates ---------- \*\/([\s\S]*?)\/\* ---------- first run ---------- \*\//,
    )?.[1] ?? "";
  assert.ok(block.includes(".recv-layout-chip"), "chip styles exist");
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), "no hard-coded hex colors");
  assert.ok(!/rgba?\(/.test(block), "no hard-coded rgb colors");
  assert.match(block, /max-width: none;/, "template inputs stretch like the path boxes");
  assert.match(block, /var\(--surface-sunken\)/);
  assert.match(block, /var\(--line\)/);
  assert.match(block, /var\(--text-2\)/);
});

test("backend validates templates and ships the default layouts", () => {
  assert.match(files, /pub fn validate_recv_layout/);
  assert.match(files, /pub fn render_recv_layout/);
  assert.match(files, /pub const MAX_RECV_LAYOUT_DEPTH: usize = 4;/);
  assert.match(storage, /DEFAULT_RECV_LAYOUT_DIRECT: &str = "\{name\}\/\{date\}";/);
  assert.match(storage, /DEFAULT_RECV_LAYOUT_GROUP: &str = "\{group\}\/\{sender\}\/\{date\}";/);
  assert.match(storage, /format\("%y-%m-%d"\)/, "date folders use compact yy-mm-dd");
  assert.match(appState, /pub fn v1_set_file_recv_layout/);
  assert.match(appState, /pub fn v1_recv_layout_preview/);
  assert.match(lib, /app_state::v1_set_file_recv_layout,/);
  assert.match(lib, /app_state::v1_recv_layout_preview,/);
});

test("incoming files join the rendered layout under the receive root", () => {
  assert.match(
    storage,
    /fn incoming_dir_for\(&self, id: &str, kind: RecvKind, vars: Option<&RecvLayoutVars>\)/,
  );
  assert.match(storage, /crate::files::render_recv_layout\(/);
  assert.match(
    storage,
    /self\.incoming_dir_for\(id, RecvKind::Direct, Some\(&layout_vars\)\)\?;/,
    "direct offers render with conversation context",
  );
  assert.match(
    storage,
    /self\.incoming_dir_for\(id, RecvKind::Group, Some\(&layout_vars\)\)\?;/,
    "group offers render with group context",
  );
  assert.match(
    storage,
    /self\.incoming_dir_for\(message_id, RecvKind::Direct, None\)/,
    "recall paths rebuild variables from rows",
  );
});
