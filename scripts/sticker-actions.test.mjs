import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

test("a sticker click inserts into the open conversation's input, like a built-in emoji", () => {
  const send = sliceBetween(main, "async function sendSticker", "async function addSticker");
  assert.match(send, /groupChat\.groupId/, "group chat is detected");
  assert.match(send, /groupChat\.insertSticker/, "group inserts into its composer");
  assert.match(send, /direct\.insertSticker/, "direct chat inserts into its composer");
  assert.match(send, /可继续输入文字或其他表情/, "the hint invites more text and stickers");
  // The old guard bailed out whenever no direct chat was open, which made the
  // picker dead inside a group.
  assert.ok(!/if \(!direct\.peer\) \{/.test(send), "no direct-only guard");
  assert.ok(!/v1_queue_(group|direct)_mixed/.test(send), "click does not send immediately");
});

test("both chats insert saved stickers without path de-duplication", () => {
  for (const [name, source] of [
    ["direct", direct],
    ["group", group],
  ]) {
    const insert = sliceBetween(source, "async insertSticker", "unstage(index");
    assert.match(insert, /insertImageNode/, `${name} inserts at the caret`);
    assert.match(insert, /this\.staged\.push/, `${name} stages a new entry`);
    assert.match(insert, /serializeEditor\(input\)/, `${name} snapshots the editor`);
    // De-duplicating by path was the "one sticker per chat" bug.
    assert.ok(
      !/this\.staged\.some\(\(item\) => item\.path === path\)/.test(insert),
      `${name} allows the same sticker twice`,
    );
  }
});

test("a page re-render rebuilds inline sticker nodes from the snapshot", () => {
  for (const [name, source] of [
    ["direct", direct],
    ["group", group],
  ]) {
    const renderAt = source.indexOf("  render(): void {");
    assert.ok(renderAt >= 0, `${name} has render`);
    const render = source.slice(renderAt, renderAt + 1200);
    assert.match(render, /setEditorFromSnapshot/, `${name} rebuilds nodes on render`);
    assert.match(render, /editorSnapshot/, `${name} uses the marker snapshot`);
  }
  const content = readFileSync(new URL("../src/mixed_content.ts", import.meta.url), "utf8");
  assert.match(content, /export function serializeEditor/, "snapshot serializer exists");
  assert.match(content, /export function setEditorFromSnapshot/, "snapshot restorer exists");
});

test("right-click and manage mode both delete a sticker", () => {
  const menu = sliceBetween(
    main,
    'app.addEventListener("contextmenu"',
    'app.addEventListener("stickers-changed"',
  );
  assert.match(menu, /closest\?\.\("\.sticker"\)/, "menu is bound to sticker cells");
  assert.match(menu, /删除此表情/, "context menu deletes the sticker");
  assert.match(menu, /removeSticker\(name\)/, "right-click runs the same removal path");
  const paint = sliceBetween(
    main,
    "function paintStickers",
    "async function loadWorkspaceStickers",
  );
  assert.match(paint, /class="sticker-remove"[^>]*data-action="remove-sticker"/, "manage badge");
  assert.match(paint, /manage-mode/, "manage mode is flagged on the list");
});

test("sticker groups can be filed and deleted without leaving the picker", () => {
  const paint = sliceBetween(
    main,
    "function paintStickers",
    "async function loadWorkspaceStickers",
  );
  assert.match(paint, /data-action="move-sticker"/, "per-sticker group picker kept");
  const remove = sliceBetween(
    main,
    "async function removeStickerGroup",
    "async function importStickers",
  );
  assert.match(remove, /confirmRemoveStickerGroup/, "group removal asks first");
  assert.match(remove, /stickerGroup === "favorites"/, "built-in group stays undeletable");
});

test("adding a sticker from a message invalidates the picker cache", () => {
  for (const [name, source] of [
    ["direct", direct],
    ["group", group],
  ]) {
    const add = sliceBetween(source, "async addStickerFrom", "async reveal");
    assert.match(add, /stickers-changed/, `${name} chat announces the change`);
  }
  const listener = sliceBetween(
    main,
    'app.addEventListener("stickers-changed"',
    "window.setInterval",
  );
  assert.match(listener, /stickersLoaded = false/, "listing cache is dropped");
  assert.match(listener, /loadStickers\(panel\)/, "open pickers reload");
  assert.match(listener, /loadWorkspaceStickers\(\)/, "settings gallery reloads");
});

test("the manage-mode ✕ keeps its own size instead of inheriting the thumbnail", () => {
  // A bare `.sticker > button` rule (specificity 0,1,1) used to outrank
  // `.sticker-remove` (0,1,0) and turned the badge into a white 52px square.
  assert.ok(
    !/\.sticker\s*>\s*button\s*[,{]/.test(css),
    "thumbnail styles must target .sticker-send, not any child button",
  );
  const badge = css.slice(css.indexOf(".sticker-remove {"), css.indexOf(".sticker-remove:hover"));
  assert.match(badge, /position:\s*absolute/, "badge floats over the corner");
  assert.match(badge, /width:\s*20px/, "badge stays small");
  assert.match(badge, /background:\s*var\(--danger\)/, "badge stays visible");
});

test("every sticker action string has a translation", () => {
  for (const key of [
    "发送此表情",
    "移动到分组…",
    "移回我的收藏",
    "删除此表情",
    "自定义分组",
    "选择一个分组，表情会立刻移动过去。",
    "还没有其他分组，先在管理模式下新建一个。",
    "删除分组",
    "删除「{name}」后，组内表情会回到「我的收藏」，表情本身不会被删除。",
    "请先打开一个单聊或群聊，再发送表情。",
    "表情已插入输入框，可继续输入文字或其他表情，点发送一起发出。",
    "已插入表情",
    "个，可继续输入文字或其他表情，点发送一起发出。",
  ]) {
    const at = i18n.indexOf(`'${key}'`);
    assert.ok(at >= 0, `${key} defined`);
    const line = i18n.slice(at, i18n.indexOf("\n", at));
    assert.equal((line.match(/zh:|tw:|en:/g) ?? []).length, 3, `${key} has zh/tw/en`);
  }
});
