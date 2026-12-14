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
  for (const key of ["task.table.task", "task.table.status", "task.table.due", "task.table.assignee"]) {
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

test("activity aggregation backend command is registered", () => {
  assert.match(rustTasks, /pub fn v1_tasks_activity_by_day/);
  assert.match(rustStore, /pub fn activity_by_day/);
  assert.match(rustStore, /COUNT\(\*\) AS cnt/);
  assert.match(rustLib, /tasks::v1_tasks_activity_by_day/);
});

test("all new view strings are translated in three languages", () => {
  const keys = [
    "task.tab.table", "task.tab.board", "task.tab.calendar", "task.tab.heat",
    "task.table.task", "task.table.status", "task.table.due", "task.table.assignee",
    "task.table.overdue", "task.cal.prev", "task.cal.next", "task.cal.today",
    "task.cal.hint", "task.heat.title", "task.heat.hint", "task.heat.less",
    "task.heat.more", "task.heat.count", "task.heat.empty", "task.heat.error",
  ];
  for (const key of keys) {
    const re = new RegExp(`'${key.replaceAll(".", "\\.")}':\\s*\\{\\s*zh:\\s*'[^']+',\\s*tw:\\s*'[^']+',\\s*en:\\s*'[^']+'\\s*\\}`);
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
