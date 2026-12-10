import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const flow = readFileSync(new URL("../src/forward_flow.ts", import.meta.url), "utf8");
const appState = readFileSync(new URL("../src-tauri/src/app_state.rs", import.meta.url), "utf8");
const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const styles = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("multi-select shows a circle per row and toggles on row click", () => {
  for (const [name, src] of [
    ["direct", direct],
    ["group", group],
  ]) {
    // Quote style differs per file: Prettier owns direct_chat.ts.
    assert.match(src, /t\(['"]多选消息['"]\)/, `${name} must offer the multi-select action`);
    assert.ok(src.includes("this.forward.begin("), `${name} must enter selection mode`);
    assert.ok(src.includes("select-circle"), `${name} must render a circle per row`);
    assert.ok(
      src.includes('classList.add("selecting")') || src.includes("classList.add('selecting')"),
      `${name} must mark rows while selecting`,
    );
    assert.ok(src.includes("this.forward.isSelected("), `${name} must reflect the selection`);
  }
});

test("forward flow keeps selection state out of the chat components", () => {
  assert.ok(flow.includes("private selected = new Map"), "selection must live in the flow");
  assert.ok(flow.includes("forward-one-by-one"), "individual forwarding must exist");
  assert.ok(flow.includes("forward-merged"), "the merged-forward slot must be reserved");
  assert.ok(!flow.includes("v1_queue_direct"), "the flow must delegate sending to the chat");
});

test("attachments are resolved from message ids on the backend", () => {
  assert.ok(appState.includes("pub fn v1_attachment_for_forward"), "direct path resolver missing");
  assert.ok(
    appState.includes("pub fn v1_group_attachment_for_forward"),
    "group path resolver missing",
  );
  assert.ok(lib.includes("app_state::v1_attachment_for_forward"), "direct command not registered");
  assert.ok(
    lib.includes("app_state::v1_group_attachment_for_forward"),
    "group command not registered",
  );
  assert.ok(
    flow.includes("v1_list_conversations"),
    "target picker must use the existing conversation list",
  );
});

test("both chats re-queue attachments through the existing file commands", () => {
  for (const [name, src] of [
    ["direct", direct],
    ["group", group],
  ]) {
    assert.ok(src.includes("v1_queue_direct_file"), `${name} must forward direct files`);
    assert.ok(src.includes("v1_queue_group_file"), `${name} must forward group files`);
    assert.ok(src.includes("this.forward.reset()"), `${name} must clear selection on close`);
  }
});

test("a mixed bubble is forwarded as one item with all of its parts", () => {
  for (const [name, src] of [
    ["direct", direct],
    ["group", group],
  ]) {
    assert.ok(src.includes("partsFromManifest"), `${name} must replay the mixed manifest`);
    assert.ok(src.includes("partsFromBatch"), `${name} must cover legacy batches`);
    assert.ok(src.includes("partsMessageIds"), `${name} must delete every part of a bubble`);
    assert.ok(src.includes("partsCopyText"), `${name} must copy the text of a mixed bubble`);
    // Selection and the row id follow the bubble anchor, not the clicked image.
    assert.match(
      src,
      /batchAnchors\.get\(batch\)/,
      `${name} must key the bubble by its anchor message`,
    );
  }
});

test("right-click answers on the whole bubble, not only on its picture", () => {
  assert.ok(direct.includes("batchMenu"), "direct mixed bubble needs its own menu");
  assert.ok(
    /bubble\.addEventListener\("contextmenu", \(event\)\s*=>\s*this\.batchMenu/.test(direct),
    "direct bubble must bind the menu to the bubble element",
  );
  assert.ok(
    /batch \? this\.messages\.find\(\(item\) => item\.id === rowId\)/.test(group),
    "group bubble menu must target the bubble anchor",
  );
});

test("forward copy exists in the shared dictionary", () => {
  for (const key of [
    "多选消息",
    "加入多选",
    "逐条转发",
    "合并转发",
    "转发到",
    "转发自",
    "转发完成",
  ]) {
    assert.ok(i18n.includes(`'${key}':`), `${key} should be defined in i18n.ts`);
  }
});

test("the target picker is a two-pane panel with recents and a caption", () => {
  assert.ok(flow.includes('className = "forward-picker"'), "picker needs its own layout");
  assert.ok(
    flow.includes("forward-picker-left") && flow.includes("forward-picker-right"),
    "picker must split list and preview",
  );
  assert.ok(flow.includes("forward-recent"), "recent targets must be offered");
  assert.ok(flow.includes("qbird.forward.recent"), "recents must persist locally");
  assert.ok(flow.includes("forward-search"), "the list must be searchable");
  assert.ok(flow.includes("forward-caption"), "the note field must exist");
  assert.ok(
    flow.includes("v1_list_groups") && flow.includes("v1_list_contacts"),
    "rows must show real names, not ids",
  );
});

test("the selection bar uses app buttons instead of native ones", () => {
  assert.ok(
    styles.includes(".forward-bar button{border:0;background:transparent"),
    "bar buttons must not render native chrome",
  );
  assert.ok(styles.includes(".forward-bar button.danger"), "delete keeps a danger colour");
});
