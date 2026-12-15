import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const bridge = readFileSync(new URL("../src/task_bridge.ts", import.meta.url), "utf8");
const flow = readFileSync(new URL("../src/forward_flow.ts", import.meta.url), "utf8");
const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const tasks = readFileSync(new URL("../src-tauri/src/tasks.rs", import.meta.url), "utf8");

test("task bridge creates a task from the shared draft with source refs", () => {
  assert.ok(bridge.includes("createTaskFromForward"), "task bridge helper missing");
  assert.ok(bridge.includes("buildNoteDraft(payload)"), "task must reuse the shared draft");
  assert.ok(bridge.includes('invoke<{ id: string }>("v1_tasks_create"'), "must call task create");
  assert.ok(bridge.includes("sourceRefs:"), "task must carry source refs");
  for (const field of ["messageId", "sender", "ts", "preview"]) {
    assert.ok(bridge.includes(field), `source ref must include ${field}`);
  }
});

test("forward picker offers three archive targets and jumps to the saved item", () => {
  for (const [kind, label] of [
    ["note", "存为便签"],
    ["todo", "存为提醒"],
    ["task", "存为任务"],
  ]) {
    assert.ok(
      flow.includes(`["${kind}", t("${label}")]`),
      `${kind} archive target missing from picker`,
    );
  }
  assert.ok(flow.includes("this.hooks.sendToTask"), "task send hook missing");
  assert.ok(flow.includes("openTaskWindow(savedId)"), "must open the saved task");
  assert.ok(flow.includes("openNotesWindow(savedId)"), "must open the saved note/reminder");
  // Archive mode must not ask for a caption or title — generated from messages.
  assert.ok(flow.includes("archiveHint"), "archive hint missing");
  assert.ok(flow.includes("caption.hidden = true"), "caption must be hidden in archive mode");
  assert.ok(flow.includes('t("创建并打开")'), "archive CTA must read 创建并打开");
  assert.ok(flow.includes('next.kind === "group" ? t("给群留言")'), "group caption label missing");
});

test("both chats wire the task forward hook", () => {
  for (const [name, src] of [
    ["direct", direct],
    ["group", group],
  ]) {
    assert.ok(
      src.includes("sendToTask: (payload) => createTaskFromForward(payload)"),
      `${name} missing task hook`,
    );
  }
});

test("backend task create accepts source refs", () => {
  assert.ok(
    tasks.includes("pub source_refs: Option<Vec<crate::task_store::SourceRef>>"),
    "input lacks source refs",
  );
  assert.ok(
    tasks.includes("source_refs: input.source_refs.unwrap_or_default()"),
    "create ignores source refs",
  );
});
