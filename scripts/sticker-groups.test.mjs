import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const appState = readFileSync(new URL("../src-tauri/src/app_state.rs", import.meta.url), "utf8");
const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const stickers = readFileSync(new URL("../src-tauri/src/stickers.rs", import.meta.url), "utf8");

test("sticker panel exposes group switching, import and export", () => {
  for (const action of [
    "switch-sticker-group",
    "move-sticker",
    "import-stickers",
    "export-stickers",
    "create-sticker-group",
    "remove-sticker-group",
  ]) {
    assert.ok(main.includes(`data-action="${action}"`) || main.includes(`dataset.action === "${action}"`), action);
  }
});

test("select changes are handled in the change delegate, not click", () => {
  const change = main.slice(main.indexOf('app.addEventListener("change"'));
  assert.match(change.slice(0, 800), /switch-sticker-group/, "group switch via change");
  assert.match(change.slice(0, 800), /move-sticker/, "move via change");
});

test("backend commands exist and are registered", () => {
  for (const command of [
    "v1_sticker_groups",
    "v1_create_sticker_group",
    "v1_remove_sticker_group",
    "v1_set_sticker_group",
    "v1_sticker_assignments",
    "v1_export_stickers",
    "v1_import_stickers",
  ]) {
    assert.match(appState, new RegExp(`pub fn ${command}\\(`), `${command} defined`);
    assert.ok(lib.includes(`app_state::${command}`), `${command} registered`);
  }
});

test("legacy collections stay visible and metadata is hidden", () => {
  assert.match(stickers, /DEFAULT_GROUP_ID: &str = "favorites"/, "stable built-in group id");
  assert.match(stickers, /name != GROUPS_FILE/, "groups.json not listed as sticker");
  assert.match(stickers, /unwrap_or_else\(\|\| DEFAULT_GROUP_ID/, "unassigned stickers default to favorites");
});

test("every new sticker UI string has a translation", () => {
  const keys = [
    "我的表情", "表情分组", "添加…", "导入表情包", "导出全部表情",
    "新建分组", "删除当前分组", "移动到分组", "表情已移动。", "新建表情分组",
    "给分组起一个名字，最多 24 个字符。", "分组名称", "请输入有效的分组名称。",
    "分组已创建。", "内置分组不能删除。", "分组已删除，表情已移回我的收藏。",
    "此分组暂无表情，可在管理模式下移动表情到这里。", "表情包", "表情包已导出。",
    "已导入 {added} 个表情，跳过 {skipped} 个。", "创建",
  ];
  for (const key of keys) {
    const at = i18n.indexOf(`'${key}'`);
    assert.ok(at >= 0, `${key} defined`);
    const line = i18n.slice(at, i18n.indexOf("\n", at));
    assert.equal((line.match(/zh:|tw:|en:/g) ?? []).length, 3, `${key} has zh/tw/en`);
  }
});
