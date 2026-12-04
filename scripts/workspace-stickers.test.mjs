import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const appState = readFileSync(new URL("../src-tauri/src/app_state.rs", import.meta.url), "utf8");
const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("workspace settings renders a sticker gallery container", () => {
  const block = main.slice(main.indexOf("function workspaceSettingsHtml"), main.indexOf("function experimentalSettingsHtml"));
  assert.match(block, /id="workspace-stickers"/, "gallery mount point exists");
  assert.match(block, /data-action="refresh-workspace-stickers"/, "refresh button");
  assert.match(block, /data-action="reveal-stickers-dir"/, "open folder button");
});

test("gallery loads lazily when the workspace tab is shown", () => {
  assert.match(main, /async function loadWorkspaceStickers/, "loader defined");
  assert.match(
    main,
    /void refreshStorage\(\);\s*if \(settingsTab === "workspace"\) void loadWorkspaceStickers\(\);/,
    "hooked into render",
  );
});

test("gallery reuses sticker bytes without touching composer picker state", () => {
  const loader = main.slice(main.indexOf("async function loadWorkspaceStickers"), main.indexOf("function insertAtCursor"));
  assert.match(loader, /v1_list_stickers/, "reads the listing");
  assert.match(loader, /v1_sticker_bytes/, "reuses bytes command");
  assert.match(loader, /stickerUrls/, "reuses object URL cache");
});

test("folder reveal command is defined and registered", () => {
  assert.match(appState, /pub fn v1_reveal_stickers_dir/, "command defined");
  assert.ok(lib.includes("app_state::v1_reveal_stickers_dir"), "command registered");
});

test("gallery has styling and localized copy", () => {
  assert.match(css, /\.ws-sticker-grid/, "grid style present");
  for (const key of ["正在加载表情收藏…", "刷新表情收藏", "打开表情目录", "还没有收藏的表情。", "共 {count} 个表情"]) {
    const at = i18n.indexOf(`'${key}'`);
    assert.ok(at >= 0, `${key} defined`);
    const line = i18n.slice(at, i18n.indexOf("\n", at));
    assert.equal((line.match(/zh:|tw:|en:/g) ?? []).length, 3, `${key} has zh/tw/en`);
  }
});
