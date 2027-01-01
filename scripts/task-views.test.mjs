import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const center = read("src/task_center.ts");
const css = read("src/task.css");
const i18n = read("src/i18n.ts");
const rustTasks = read("src-tauri/src/tasks.rs");
const rustStore = read("src-tauri/src/task_store.rs");
const rustLib = read("src-tauri/src/lib.rs");

test("board exposes exactly four view tabs", () => {
  assert.match(center, /type BoardTab = "table" \| "board" \| "calendar" \| "heat"/);
  for (const key of ["task.tab.table", "task.tab.board", "task.tab.calendar", "task.tab.heat"]) {
    assert.ok(center.includes(`"${key}"`), `missing tab key ${key}`);
  }
  for (const fn of ["tableHtml", "calendarHtml", "heatHtml", "columnsHtml"]) {
    assert.match(center, new RegExp(`\\b${fn}\\b`));
  }
});

test("table view renders four columns and overdue marker", () => {
  for (const key of [
    "task.table.task",
    "task.table.status",
    "task.table.due",
    "task.table.assignee",
  ]) {
    assert.ok(center.includes(`t("${key}")`), `table header not wired: ${key}`);
  }
  assert.match(center, /task-due-overdue/);
  assert.match(center, /data-open="\$\{esc\(x\.id\)\}"/);
});

test("calendar view places tasks by dueAt and opens details", () => {
  assert.match(center, /new Date\(x\.dueAt \* 1000\)/);
  assert.match(center, /data-cal="(prev|next|today)"/);
  assert.match(center, /class="task-cal-chip" data-open/);
  assert.match(center, /calYear = today\.getFullYear\(\)/);
});

test("heatmap reads the daily-activity command and degrades gracefully", () => {
  assert.match(center, /v1_tasks_activity_by_day/);
  assert.match(center, /activityError/);
  assert.match(center, /task\.heat\.empty/);
  assert.match(center, /task\.heat\.error/);
});

test("heatmap covers a full year and stretches to fill the panel width", () => {
  assert.match(center, /const HEAT_DAYS = 365\b/);
  assert.doesNotMatch(center, /const HEAT_DAYS = 84\b/);
  const grid = css.match(/\.task-heat-grid\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(grid, /grid-auto-flow:\s*column/);
  assert.match(grid, /grid-auto-columns:\s*minmax\(\s*10px,\s*1fr\s*\)/);
  assert.match(grid, /width:\s*100%/);
  assert.doesNotMatch(grid, /width:\s*max-content/);
  assert.match(css, /\.task-heat-grid\s+\.task-heat-cell\s*\{\s*width:\s*100%/);
});

test("soft-delete tombstones keep the audit trail and sync", () => {
  assert.match(rustStore, /pub const SCHEMA_VERSION: i64 = 5/);
  assert.match(rustStore, /deleted_at INTEGER/);
  assert.match(rustStore, /pub fn soft_delete\(/);
  assert.match(rustStore, /pub fn soft_delete_comment\(/);
  assert.match(rustStore, /WHERE deleted_at IS NULL ORDER BY updated_at DESC/);
  assert.match(rustStore, /"delete" => self\.apply_remote_task_delete\(event\)/);
  assert.match(rustStore, /"comment_delete" =>/);
  assert.match(rustTasks, /pub fn v1_tasks_delete\(/);
  assert.match(rustTasks, /pub fn v1_tasks_restore\(/);
  assert.match(rustTasks, /pub fn v1_tasks_deleted\(/);
  assert.match(rustTasks, /op: "comment_delete"\.into\(\)/);
  assert.match(rustLib, /tasks::v1_tasks_deleted/);
  assert.match(rustLib, /tasks::v1_tasks_restore/);
});

test("task delete is initiator-only and assigned tasks need a reason", () => {
  assert.match(rustStore, /pub fn assert_can_delete\(/);
  assert.match(rustStore, /只有发起人可以删除任务/);
  assert.match(rustStore, /已分配或已开始的任务删除时必须填写原因/);
  assert.match(center, /openTaskDeleteDialog/);
  assert.match(center, /v1_tasks_delete/);
  assert.match(center, /data-act="task-restore"/);
});

test("deleted comments show a tombstone on every replica", () => {
  assert.match(center, /task\.comment\.deleted/);
  assert.match(center, /class="task-comment is-deleted"/);
  assert.match(center, /data-comment-delete/);
  assert.match(center, /v1_tasks_comment_delete/);
  assert.match(rustStore, /apply_remote_comment_delete/);
  assert.match(css, /\.task-comment\.is-deleted/);
});

test("board scrolls horizontally with its scrollbar pinned to the window bottom", () => {
  assert.match(css, /\.task-board-scroll\s*\{[^}]*overflow(-x)?:\s*auto/);
  assert.match(css, /\.task-board-scroll \.task-board\s*\{[^}]*min-width:\s*1040px/);
  assert.doesNotMatch(
    css,
    /@media \(max-width: 900px\)\s*\{\s*\.task-board\s*\{\s*grid-template-columns:\s*repeat\(2,/,
  );
  const body = css.match(/^\.task-body\s*\{[^}]*\}/m)?.[0] ?? "";
  assert.match(body, /display:\s*flex/);
  assert.match(body, /min-height:\s*0/);
  const scroller = css.match(/^\.task-board-scroll\s*\{[^}]*\}/m)?.[0] ?? "";
  assert.match(scroller, /flex:\s*1/);
  assert.match(scroller, /min-height:\s*0/);
  const board = css.match(/^\.task-board\s*\{[^}]*\}/m)?.[0] ?? "";
  assert.match(board, /min-height:\s*100%/);
  assert.doesNotMatch(css, /max-height:\s*calc\(100vh\s*-\s*250px\)/);
  assert.match(center, /task-board-scroll/);
});

test("board cards and table expose the initiator", () => {
  assert.match(center, /nameOfFingerprint\(x\.ownerFingerprint\)/);
  assert.match(center, /task\.field\.owner/);
  assert.match(css, /min-width: 680px/);
});

test("reply banner and deleted task banner stay readable", () => {
  const banner = css.match(/\.task-reply-banner\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(banner, /color:\s*var\(--text\)/);
  assert.match(banner, /background:\s*var\(--accent-wash\)/);
  assert.doesNotMatch(banner, /color:\s*var\(--accent\)/);
  assert.match(css, /\.task-comment-compose textarea::placeholder/);
  assert.match(css, /\.task-deleted-banner/);
});

test("activity aggregation backend command is registered", () => {
  assert.match(rustTasks, /pub fn v1_tasks_activity_by_day/);
  assert.match(rustStore, /pub fn activity_by_day/);
  assert.match(rustStore, /COUNT\(\*\) AS cnt/);
  assert.match(rustLib, /tasks::v1_tasks_activity_by_day/);
});

test("all new view strings are translated in three languages", () => {
  const keys = [
    "task.tab.table",
    "task.tab.board",
    "task.tab.calendar",
    "task.tab.heat",
    "task.table.task",
    "task.table.status",
    "task.table.due",
    "task.table.assignee",
    "task.table.overdue",
    "task.cal.prev",
    "task.cal.next",
    "task.cal.today",
    "task.cal.hint",
    "task.heat.title",
    "task.heat.hint",
    "task.heat.less",
    "task.heat.more",
    "task.heat.count",
    "task.heat.empty",
    "task.heat.error",
    "task.deleted.filter",
    "task.deleted.hint",
    "task.deleted.empty",
    "task.deleted.badge",
    "task.deleted.banner",
    "task.action.delete",
    "task.action.restore",
    "task.delete.hint",
    "task.delete.reason",
    "task.delete.reasonHint",
    "task.comment.delete",
    "task.comment.deleteHint",
    "task.comment.deleteReason",
    "task.comment.deleteReasonHint",
    "task.comment.deleted",
    "task.toast.deleted",
    "task.toast.restored",
    "task.toast.commentDeleted",
  ];
  for (const key of keys) {
    const re = new RegExp(
      `'${key.replaceAll(".", "\\.")}':\\s*\\{\\s*zh:\\s*'[^']+',\\s*tw:\\s*'[^']+',\\s*en:\\s*'[^']+'\\s*\\}`,
    );
    assert.match(i18n, re, `not fully translated: ${key}`);
  }
});

test("view styles follow semantic theme variables (light/dark safe)", () => {
  for (const cls of [".task-view-tab", ".task-table", ".task-cal-cell", ".task-heat-cell"]) {
    assert.ok(css.includes(cls), `missing style: ${cls}`);
  }
  assert.match(css, /\.task-view-tab\.on\s*\{[^}]*background:\s*var\(--accent\)/);
  assert.match(css, /\.task-due-overdue\s*\{[^}]*color:\s*var\(--danger\)/);
  assert.match(css, /color-mix\(in srgb, var\(--accent\)/);
});

test("report preview iframe is sandboxed without scripts or same-origin", () => {
  // Regression: the report HTML was injected via srcdoc into a same-origin
  // iframe with no sandbox, so any escaped field could run with app privileges.
  assert.match(
    center,
    /<iframe class="task-report-frame" sandbox="" title="\$\{esc\(t\("task\.report\.preview"\)\)\}"\s*><\/iframe>/,
  );
  assert.doesNotMatch(center, /<iframe class="task-report-frame"(?![^>]*\bsandbox=)/);
});
