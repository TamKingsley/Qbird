import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./notify.css";
import { t } from "./i18n";
import { initTheme } from "./theme";

void initTheme();

type Notice = {
  kind: "direct" | "group" | "invite" | "note" | "task";
  id: string;
  preview: string;
  ts: number;
  name?: string;
};
type Entry = Notice & { name: string; count: number };

const COLLAPSED_ROWS = 3;
/** Keep the list bounded so a long absence cannot grow the window forever. */
const MAX_BUCKETS = 10;

const panel = document.querySelector<HTMLElement>("#notice-panel");
const head = document.querySelector<HTMLElement>("#notice-head");
const headTitle = document.querySelector<HTMLElement>("#notice-head-title");
const total = document.querySelector<HTMLElement>("#notice-total");
const list = document.querySelector<HTMLUListElement>("#notice-list");
const dismiss = document.querySelector<HTMLButtonElement>("#notice-dismiss");
const expand = document.querySelector<HTMLButtonElement>("#notice-expand");

/** Conversations bucket, keyed by `kind:id`, newest activity last. */
const buckets = new Map<string, Entry>();
let expanded = false;
let hideTimer: number | null = null;

const keyOf = (payload: { kind: string; id: string }): string => `${payload.kind}:${payload.id}`;

function fallbackName(entry: Notice): string {
  return (
    entry.name ||
    (entry.kind === "group"
      ? t("群消息")
      : entry.kind === "invite"
        ? t("群聊邀请")
        : entry.kind === "note"
          ? t("便签提醒")
          : entry.kind === "task"
            ? t("任务提醒")
            : t("新的消息"))
  );
}

function scheduleHide(): void {
  if (hideTimer) window.clearTimeout(hideTimer);
  // The batch ends when the window auto-hides: drop the buckets so the next
  // message starts counting from 1 again instead of accumulating a stale total.
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    buckets.clear();
    expanded = false;
    if (panel) panel.hidden = true;
    void invoke("v1_hide_notice").catch(() => undefined);
  }, 8000);
}

/** User-initiated dismissal: drop every bucketed conversation. */
async function dismissAll(): Promise<void> {
  buckets.clear();
  expanded = false;
  if (hideTimer) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
  if (panel) panel.hidden = true;
  await invoke("v1_hide_notice").catch(() => undefined);
}

/** Measures the rendered panel and lets Rust resize + re-anchor the window. */
async function fitWindow(): Promise<void> {
  if (!panel || panel.hidden) return;
  // Reading scrollHeight flushes layout, so the value reflects the new rows.
  const height = Math.ceil(panel.scrollHeight) + 4;
  await invoke("v1_resize_notice", { height }).catch(() => undefined);
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function rowHtml(entry: Entry): string {
  const name = escapeText(fallbackName(entry));
  const preview = escapeText(entry.preview || t("发来一条消息"));
  return `<li class="notice-row" data-kind="${entry.kind}" data-id="${escapeText(entry.id)}" role="button" tabindex="0">
    <span class="notice-avatar">${escapeText(name.slice(0, 1).toUpperCase())}</span>
    <span class="notice-row-text"><strong>${name}</strong><span>${preview}</span></span>
    ${entry.count > 1 ? `<span class="notice-count">${entry.count}</span>` : ""}
  </li>`;
}

function paint(): void {
  if (!panel || !list) return;
  const entries = [...buckets.values()].sort((a, b) => a.ts - b.ts);
  if (!entries.length) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const many = entries.length > 1;
  if (head) head.hidden = !many;
  if (headTitle) headTitle.textContent = t("notification.summary");
  if (total)
    total.textContent = t("notification.conversations").replace("{count}", String(entries.length));

  const collapsed = !expanded && entries.length > COLLAPSED_ROWS;
  const shown = collapsed ? entries.slice(-COLLAPSED_ROWS) : entries;
  list.innerHTML = shown.map(rowHtml).join("");

  if (expand) {
    expand.hidden = entries.length <= COLLAPSED_ROWS;
    expand.textContent = expanded ? t("notification.collapse") : t("notification.viewAll");
  }
  // The button used to keep the markup label forever, so English and Traditional
  // Chinese users always saw 忽略全部.
  if (dismiss) dismiss.textContent = t("notification.ignoreAll");
  void fitWindow();
}

function upsert(payload: Notice): void {
  const key = keyOf(payload);
  const existing = buckets.get(key);
  buckets.set(key, {
    ...payload,
    name: fallbackName(payload),
    count: (existing?.count ?? 0) + 1,
    ts: payload.ts || Date.now(),
  });
  if (buckets.size > MAX_BUCKETS) {
    const oldest = [...buckets.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) buckets.delete(oldest[0]);
  }
  paint();
  scheduleHide();
}

async function openEntry(kind: string, id: string): Promise<void> {
  if (hideTimer) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
  await invoke("v1_open_notice", { payload: { kind, id } }).catch(() => undefined);
  buckets.clear();
  expanded = false;
  if (panel) panel.hidden = true;
}

if (isTauri()) {
  // Dedicated event name; `qbird://notice` is the main window's incoming-message
  // stream and must not be reused here or the two loops feed each other.
  void listen<Notice>("qbird://notice-popup", (event) => {
    upsert(event.payload);
  });

  list?.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".notice-row");
    if (row?.dataset.kind && row.dataset.id) void openEntry(row.dataset.kind, row.dataset.id);
  });
  list?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const row = (event.target as HTMLElement).closest<HTMLElement>(".notice-row");
    if (row?.dataset.kind && row.dataset.id) {
      event.preventDefault();
      void openEntry(row.dataset.kind, row.dataset.id);
    }
  });
  dismiss?.addEventListener("click", () => {
    void dismissAll();
  });
  expand?.addEventListener("click", () => {
    expanded = !expanded;
    paint();
  });
}
