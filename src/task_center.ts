/// Standalone collaborative task center (tasks.html).
///
/// All state lives in the backend TaskStore. This window renders the board,
/// the create form and task detail; writes go through v1_tasks_* commands that
/// append an event for every change. Permission rules (who may advance /
/// regress / complete) are mirrored from the PRD; the backend records events.

import "./style.css";
import "./task.css";
// The shared WYSIWYG editor styles live with the notes center; task bodies use
// the same editor so a mixed text/image body looks identical in both windows.
import "./notes.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t, trError } from "./i18n";
import { showAlert, showPrompt } from "./notes_dialog";
import { showImage } from "./image_viewer";
import { taskBodyHtml, taskBodySnippet } from "./task_body";
import { createRichEditor, fileToThumbnailDataUrl } from "./notes_richtext_editor";
import { wrapRichHtml } from "./notes_richtext";

type Role = "initiator" | "manager" | "executor";
type SourceRef = {
  messageId: string;
  sender: string;
  ts: number;
  preview: string;
  kind?: string;
  conversationId?: string;
};
type Task = {
  id: string;
  title: string;
  body: string;
  group: string;
  ownerFingerprint: string;
  status: string;
  dueAt: number | null;
  sourceRefs: SourceRef[];
  approver: string;
  lamport: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  deletedBy: string;
  deleteReason: string;
};
type Member = { taskId: string; fingerprint: string; role: string };
type Comment = {
  id: string;
  taskId: string;
  authorFingerprint: string;
  body: string;
  scope: string;
  parentId: string | null;
  replySender: string | null;
  replyPreview: string | null;
  sourceRefs: SourceRef[];
  editedAt: number | null;
  createdAt: number;
  deletedAt: number | null;
  deletedBy: string;
  deleteReason: string;
};

const GROUPS = ["todo", "in_progress", "review", "done", "terminated"] as const;
const TERMINAL = new Set<string>(["done", "terminated"]);

const app = document.getElementById("app") as HTMLElement;
let tasks: Task[] = [];
let deletedTasks: Task[] = [];
let showDeleted = false;
let selectedId: string | null = null;
let myFingerprint = "";
type IdentityStatus = {
  currentFingerprint: string;
  recordedFingerprint: string | null;
  mismatch: boolean;
};
/** Set when the data's recorded identity differs from the loaded key (device change). */
let identityStatus: IdentityStatus | null = null;
let reinstallBannerDismissed = false;
let membersCache = new Map<string, Member[]>();
let pendingChange: { id: string; to: string; op: string } | null = null;
let commentsCache: Comment[] = [];
let replyToId: string | null = null;
type Subtask = {
  id: string;
  parentTaskId: string;
  title: string;
  body: string;
  sourceRefs: SourceRef[];
  assigneeFingerprint: string;
  done: boolean;
  doneAt: number | null;
  sortOrder: number;
};
let subtasksCache: Subtask[] = [];
// Comment filter: "" = all, "task" = whole-task only, "subtask:<id>" = one subtask.
let commentFilter = "";
let commentFilterInitFor = "";
// When filtering a single subtask, include whole-task comments for context.
let commentIncludeTaskScope = true;
let commentFilterOpen = false;
let progress: [number, number] = [0, 0];
type TaskLink = {
  id: string;
  taskId: string;
  relatedTaskId: string;
  kind: string;
  createdAt: number;
};
let linksCache: Array<[TaskLink, string, string]> = [];
type TaskEvent = {
  id: string;
  taskId: string;
  lamport: number;
  actorFingerprint: string;
  op: string;
  payload: string;
  reason: string;
  before: string;
  after: string;
  signature: string;
  createdAt: number;
};
let eventsCache: TaskEvent[] = [];
let activityExpanded = false;
let expandedEventId: string | null = null;
let viewMode: "tasks" | "board" = "tasks";
let boardMemberFilter = "";
let taskSearch = "";
let taskSort: "updated" | "due" | "title" = "updated";
// Board view tabs (four views) and their local UI state.
type BoardTab = "table" | "board" | "calendar" | "heat";
let boardTab: BoardTab = "board";
const today = new Date();
let calYear = today.getFullYear();
let calMonth = today.getMonth();
type ActivityDay = { day: string; count: number };
let activityDays: ActivityDay[] | null = null;
let activityError = false;
// Full year, matching GitHub's contribution graph (~53 columns).
const HEAT_DAYS = 365;
let membersExpanded = false;
let subFormSources: SourceRef[] = [];
let conversationsCache: Array<{ id: string; kind: string; name: string; last_body: string }> = [];

type PickContact = {
  fingerprint: string;
  displayName: string;
  username?: string | null;
  remark?: string | null;
};

/** Shared in-app modal shell — replaces ugly native prompt() dialogs. */
function openDialog(opts: {
  title: string;
  bodyHtml: string;
  confirmLabel?: string;
  onConfirm: (root: HTMLElement) => void | Promise<void>;
}): HTMLElement {
  const overlay = document.createElement("div");
  overlay.className = "task-modal";
  overlay.innerHTML = `<div class="task-dialog">
    <h3>${esc(opts.title)}</h3>
    ${opts.bodyHtml}
    <div class="task-dialog-actions">
      <button class="task-btn" data-dlg-cancel>${esc(t("task.action.cancel"))}</button>
      <button class="task-btn primary" data-dlg-ok>${esc(opts.confirmLabel ?? t("task.action.confirm"))}</button>
    </div>
  </div>`;
  app.appendChild(overlay);
  overlay.classList.add("on");
  const close = () => overlay.remove();
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  overlay.querySelector<HTMLElement>("[data-dlg-cancel]")?.addEventListener("click", close);
  overlay.querySelector<HTMLElement>("[data-dlg-ok]")?.addEventListener("click", async () => {
    await opts.onConfirm(overlay);
  });
  const first = overlay.querySelector<HTMLElement>("input,textarea,select");
  first?.focus();
  return overlay;
}

/** Local datetime input value (YYYY-MM-DDTHH:mm) from an epoch second. */
const p2 = (n: number) => String(n).padStart(2, "0");

/** Split an epoch into locale-independent YYYY-MM-DD + HH:mm strings. */
function toDateParts(epochSec: number | null): { date: string; time: string } {
  if (epochSec == null) return { date: "", time: "" };
  const d = new Date(epochSec * 1000);
  return {
    date: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`,
    time: `${p2(d.getHours())}:${p2(d.getMinutes())}`,
  };
}

/** Epoch from a validated YYYY-MM-DD + HH:mm (produced only by the picker). */
function fromDateParts(date: string, time: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const hhmm = /^\d{2}:\d{2}$/.test(time) ? time : "23:59";
  const ms = new Date(`${date}T${hhmm}:00`).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Shared due-date field: presets + a click-to-pick calendar (no free typing). */
function dueFieldHtml(initial: number | null): string {
  const parts = toDateParts(initial);
  const label = initial ? `${parts.date} ${parts.time}` : t("task.due.placeholder");
  return `<label class="task-label">${esc(t("task.field.due"))}</label>
    <div class="task-due-row">
      <button type="button" class="task-btn tiny" data-due="today">${esc(t("task.due.today"))}</button>
      <button type="button" class="task-btn tiny" data-due="tomorrow">${esc(t("task.due.tomorrow"))}</button>
      <button type="button" class="task-btn tiny" data-due="nextweek">${esc(t("task.due.nextweek"))}</button>
      <button type="button" class="task-btn tiny ghost" data-due="clear">${esc(t("task.action.cancel"))}</button>
    </div>
    <button type="button" id="duePickerBtn" class="task-due-picker ${initial ? "set" : ""}">
      <span class="task-due-picker-icon">▦</span>
      <span id="duePickerLabel">${esc(label)}</span>
      <span class="task-chevron">›</span>
    </button>
    <div id="duePanel" class="task-due-panel" hidden></div>`;
}

/** Wire the calendar picker; returns a reader for the chosen epoch. */
function wireDueField(root: HTMLElement, initial: number | null): () => number | null {
  const btn = root.querySelector<HTMLButtonElement>("#duePickerBtn")!;
  const labelEl = root.querySelector<HTMLElement>("#duePickerLabel")!;
  const panel = root.querySelector<HTMLElement>("#duePanel")!;
  const initParts = toDateParts(initial);
  let draftDate = initParts.date;
  let draftTime = initParts.time || "23:59";
  const now = new Date();
  let viewY = draftDate ? Number(draftDate.slice(0, 4)) : now.getFullYear();
  let viewM = draftDate ? Number(draftDate.slice(5, 7)) - 1 : now.getMonth();

  const currentEpoch = () => (draftDate ? fromDateParts(draftDate, draftTime) : null);
  const paintLabel = () => {
    const ep = currentEpoch();
    labelEl.textContent = ep ? `${draftDate} ${draftTime}` : t("task.due.placeholder");
    btn.classList.toggle("set", !!ep);
  };

  const renderPanel = () => {
    const first = new Date(viewY, viewM, 1);
    const startDow = first.getDay();
    const days = new Date(viewY, viewM + 1, 0).getDate();
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${p2(today.getMonth() + 1)}-${p2(today.getDate())}`;
    const cells: string[] = [];
    for (let i = 0; i < startDow; i++) cells.push(`<span class="task-cal-cell blank"></span>`);
    for (let d = 1; d <= days; d++) {
      const ds = `${viewY}-${p2(viewM + 1)}-${p2(d)}`;
      const cls = [
        "task-cal-cell",
        ds === draftDate ? "selected" : "",
        ds === todayStr ? "today" : "",
      ]
        .filter(Boolean)
        .join(" ");
      cells.push(`<button type="button" class="${cls}" data-cal-date="${ds}">${d}</button>`);
    }
    const hourOpts = Array.from(
      { length: 24 },
      (_, h) =>
        `<option value="${p2(h)}" ${p2(h) === draftTime.slice(0, 2) ? "selected" : ""}>${p2(h)}</option>`,
    ).join("");
    const minOpts = Array.from({ length: 12 }, (_, i) => p2(i * 5))
      .concat(draftTime.slice(3) === p2(59) ? [] : [draftTime.slice(3)])
      .filter((v, i, a) => a.indexOf(v) === i)
      .map(
        (m) => `<option value="${m}" ${m === draftTime.slice(3) ? "selected" : ""}>${m}</option>`,
      )
      .join("");
    panel.innerHTML = `<div class="task-cal-head">
        <button type="button" class="task-cal-nav" data-cal-month="-1">‹</button>
        <span>${viewY} 年 ${viewM + 1} 月</span>
        <button type="button" class="task-cal-nav" data-cal-month="1">›</button>
      </div>
      <div class="task-cal-week">${t("task.cal.weekdays")
        .split(",")
        .map((w) => `<span>${w}</span>`)
        .join("")}</div>
      <div class="task-cal-grid">${cells.join("")}</div>
      <div class="task-cal-time">
        <span>${esc(t("task.due.timeLabel"))}</span>
        <select id="dueHour">${hourOpts}</select>:<select id="dueMinute">${minOpts}</select>
      </div>
      <div class="task-cal-actions">
        <button type="button" class="task-btn tiny ghost" data-cal-clear>${esc(t("task.action.cancel"))}</button>
        <button type="button" class="task-btn tiny primary" data-cal-ok>${esc(t("task.action.confirm"))}</button>
      </div>`;
    panel.querySelectorAll<HTMLElement>("[data-cal-date]").forEach((el) => {
      el.addEventListener("click", () => {
        draftDate = el.dataset.calDate!;
        panel.querySelectorAll("[data-cal-date]").forEach((c) => c.classList.remove("selected"));
        el.classList.add("selected");
        readTimeSelects();
        paintLabel();
      });
    });
    panel.querySelectorAll<HTMLElement>("[data-cal-month]").forEach((el) => {
      el.addEventListener("click", () => {
        viewM += Number(el.dataset.calMonth);
        if (viewM < 0) {
          viewM = 11;
          viewY--;
        }
        if (viewM > 11) {
          viewM = 0;
          viewY++;
        }
        renderPanel();
      });
    });
    const readTimeSelects = () => {
      const h = panel.querySelector<HTMLSelectElement>("#dueHour")?.value ?? "23";
      const m = panel.querySelector<HTMLSelectElement>("#dueMinute")?.value ?? "59";
      draftTime = `${h}:${m}`;
      paintLabel();
    };
    panel.querySelector<HTMLSelectElement>("#dueHour")?.addEventListener("change", readTimeSelects);
    panel
      .querySelector<HTMLSelectElement>("#dueMinute")
      ?.addEventListener("change", readTimeSelects);
    panel.querySelector<HTMLElement>("[data-cal-clear]")?.addEventListener("click", () => {
      draftDate = "";
      draftTime = "23:59";
      paintLabel();
      panel.hidden = true;
    });
    panel.querySelector<HTMLElement>("[data-cal-ok]")?.addEventListener("click", () => {
      panel.hidden = true;
    });
  };

  btn.addEventListener("click", () => {
    if (panel.hidden) {
      if (draftDate) {
        viewY = Number(draftDate.slice(0, 4));
        viewM = Number(draftDate.slice(5, 7)) - 1;
      }
      renderPanel();
      panel.hidden = false;
    } else {
      panel.hidden = true;
    }
  });
  root.querySelectorAll<HTMLElement>("[data-due]").forEach((b) => {
    b.addEventListener("click", () => {
      const kind = b.dataset.due!;
      const epoch = kind === "clear" ? null : duePreset(kind as "today" | "tomorrow" | "nextweek");
      const parts = toDateParts(epoch);
      draftDate = parts.date;
      draftTime = parts.time || "23:59";
      panel.hidden = true;
      paintLabel();
    });
  });
  paintLabel();
  return () => currentEpoch();
}

function displayTaskError(error: unknown): string {
  return typeof error === "string" ? error : String(error);
}

/** In-app toast — unified themed notification instead of native alert(). */
function taskNotify(message: string): void {
  const host = document.querySelector<HTMLElement>(".task-shell") ?? document.body;
  let stack = host.querySelector<HTMLElement>(".task-toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.className = "task-toast-stack";
    host.appendChild(stack);
  }
  const el = document.createElement("div");
  el.className = "task-toast";
  el.setAttribute("role", "status");
  el.textContent = message;
  stack.appendChild(el);
  requestAnimationFrame(() => el.classList.add("on"));
  const remove = () => {
    el.classList.remove("on");
    setTimeout(() => el.remove(), 220);
  };
  const timer = setTimeout(remove, 3600);
  el.addEventListener("click", () => {
    clearTimeout(timer);
    remove();
  });
}

let contactsCache: PickContact[] = [];

async function loadContacts(): Promise<PickContact[]> {
  if (!isTauri()) return contactsCache;
  // Backend Contact uses snake_case `display_name`; normalise once so every
  // renderer can use displayName, with remark (local alias) taking priority.
  const raw = await invoke<
    Array<{
      fingerprint: string;
      display_name?: string;
      username?: string | null;
      remark?: string | null;
    }>
  >("v1_list_contacts");
  contactsCache = raw.map((c) => ({
    fingerprint: c.fingerprint,
    displayName: c.remark || c.display_name || c.username || "",
    display_name: c.display_name,
    username: c.username,
    remark: c.remark,
  })) as PickContact[];
  return contactsCache;
}

/** Best-effort display name for a fingerprint (falls back to short id). */
function nameOfFingerprint(fp: string): string {
  if (!fp) return t("task.field.none");
  if (fp === myFingerprint) return t("task.me");
  const c = contactsCache.find((x) => x.fingerprint === fp);
  return c?.displayName || c?.username || fp.slice(0, 8);
}

/** HTML for a contact multi-select with a role dropdown per contact. */
function contactPickerHtml(
  contacts: PickContact[],
  selected: Set<string>,
  prefix: string,
  withRole: boolean,
): string {
  if (contacts.length === 0) {
    return `<div class="task-muted">${esc(t("task.member.none"))}</div>`;
  }
  return contacts
    .map((c, i) => {
      const label = c.displayName || c.username || c.fingerprint.slice(0, 8);
      const roleSelect = withRole
        ? `<select data-role="${prefix}-${i}" aria-label="${esc(t("task.field.role"))}">
             <option value="manager">${esc(t("task.role.manager"))}</option>
             <option value="executor" selected>${esc(t("task.role.executor"))}</option>
           </select>`
        : "";
      return `<label class="task-pick-row">
        <input type="checkbox" data-pick="${prefix}-${i}" ${selected.has(c.fingerprint) ? "checked" : ""} />
        <span class="task-pick-name">${esc(label)}</span>${roleSelect}
      </label>`;
    })
    .join("");
}

function esc(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

function groupLabel(group: string): string {
  return t(`task.group.${group}`);
}

function overdueDays(dueAt: number | null): number {
  if (dueAt == null) return 0;
  const delta = Math.floor(Date.now() / 1000) - dueAt;
  return delta > 0 ? Math.max(1, Math.floor(delta / 86400)) : 0;
}

async function loadIdentity(): Promise<void> {
  if (!isTauri()) return;
  try {
    myFingerprint = await invoke<string>("identity_fingerprint");
  } catch {
    myFingerprint = "";
  }
  // Detect a restored-data / lost-identity mismatch (portable folder copy or
  // reinstall where DPAPI-bound identity.bin no longer decrypts).
  try {
    identityStatus = await invoke<IdentityStatus>("v1_task_identity_status");
  } catch {
    identityStatus = null;
  }
  // Preload contacts so every fingerprint can render as a display name.
  await loadContacts();
  await loadConversations();
}

/** Open the main window's backup & migration wizard from this window. */
async function openBackupCenter(): Promise<void> {
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit("qbird://open-backup");
  } catch {
    taskNotify(t("task.reinstall.import"));
  }
}

async function refresh(): Promise<void> {
  if (!isTauri()) return;
  // Tombstones load alongside active tasks so the "已删除" filter works without
  // another round trip; they never enter the active board.
  const [active, deleted] = await Promise.all([
    invoke<Task[]>("v1_tasks_list"),
    invoke<Task[]>("v1_tasks_deleted"),
  ]);
  tasks = active;
  deletedTasks = deleted;
  render();
}

function allTasks(): Task[] {
  return [...tasks, ...deletedTasks];
}

function roleOf(taskId: string): Role | null {
  const members = membersCache.get(taskId) ?? [];
  const me = members.find((m) => m.fingerprint === myFingerprint);
  if (me) return me.role as Role;
  if (allTasks().find((x) => x.id === taskId)?.ownerFingerprint === myFingerprint)
    return "initiator";
  return null;
}

async function ensureMembers(taskId: string): Promise<void> {
  if (membersCache.has(taskId)) return;
  if (!isTauri()) return;
  membersCache.set(taskId, await invoke<Member[]>("v1_tasks_members", { id: taskId }));
}

/** Paste/attach an image into a textarea as a compressed inline data URL. */
function attachImageToTextarea(textarea: HTMLTextAreaElement, file: File): void {
  if (!file.type.startsWith("image/")) return;
  const reader = new FileReader();
  reader.onload = () => {
    const src = String(reader.result || "");
    const img = new Image();
    img.onload = () => {
      const max = 900;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      // PNG keeps transparency; photos compress well as JPEG.
      const dataUrl =
        file.type === "image/png"
          ? canvas.toDataURL("image/png")
          : canvas.toDataURL("image/jpeg", 0.75);
      const marker = `![](${dataUrl})`;
      const start = textarea.selectionStart ?? textarea.value.length;
      const end = textarea.selectionEnd ?? start;
      const before = textarea.value.slice(0, start);
      const after = textarea.value.slice(end);
      const sep = before && !before.endsWith("\n") ? "\n" : "";
      textarea.value = `${before}${sep}${marker}${after}`;
      textarea.selectionStart = textarea.selectionEnd = (before + sep + marker).length;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    };
    img.src = src;
  };
  reader.readAsDataURL(file);
}

/** Bind paste-image support on a textarea (like the notes editor). */
function wireImagePaste(textarea: HTMLTextAreaElement | null): void {
  textarea?.addEventListener("paste", (event) => {
    const file = [...(event.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (!file) return;
    event.preventDefault();
    attachImageToTextarea(textarea, file);
  });
}

/** Mount the notes-style WYSIWYG editor over a hidden textarea. Every existing
 *  save path keeps reading `#<id>`.value, which now carries wrapped rich HTML;
 *  old Markdown bodies still open as formatted text via taskBodyHtml(). */
function wireRichBody(dialog: HTMLElement, id: string, initialBody: string): void {
  const input = dialog.querySelector<HTMLTextAreaElement>(`#${id}`);
  const host = dialog.querySelector<HTMLElement>(`#${id}Host`);
  if (!input || !host) return;
  input.value = initialBody;
  const editor = createRichEditor({
    html: taskBodyHtml(initialBody),
    onChange: (html) => {
      input.value = wrapRichHtml(html);
    },
    onImage: async (file) => ({
      id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      dataUrl: await fileToThumbnailDataUrl(file, 900),
    }),
    placeholder: t("task.body.placeholder"),
  });
  host.replaceChildren(editor);
}

/** Alias kept for clarity: render() itself now preserves scroll. */
function renderPreservingScroll(): void {
  render();
}

/** Banner shown when task data belongs to an identity this device no longer has. */
function reinstallBannerHtml(): string {
  const status = identityStatus;
  if (!status?.mismatch || reinstallBannerDismissed) return "";
  const short = (fp: string) => (fp.length > 8 ? `${fp.slice(0, 8)}…` : fp);
  return `<div class="task-reinstall-banner" role="alert">
    <div class="task-reinstall-msg">⚠ ${esc(
      t("task.reinstall.banner", {
        cur: short(status.currentFingerprint),
        rec: short(status.recordedFingerprint ?? ""),
      }),
    )}</div>
    <div class="task-reinstall-actions">
      <button class="task-btn primary" data-act="reimport-identity">${esc(t("task.reinstall.import"))}</button>
      <button class="task-btn" data-act="ask-owner">${esc(t("task.reinstall.askOwner"))}</button>
      <button class="task-btn ghost" data-act="reinstall-dismiss">${esc(t("task.reinstall.dismiss"))}</button>
    </div>
  </div>`;
}

function render(): void {
  // Preserve the scroll position across every re-render (comments, tasks-changed
  // events, filter toggles). Without this the view jumps back to the top.
  const prevScroll = app.querySelector<HTMLElement>(".task-body")?.scrollTop ?? 0;
  const detail = selectedId ? allTasks().find((x) => x.id === selectedId) : null;
  app.innerHTML = `
    <div class="task-shell">
      <header class="task-top">
        <div class="task-brand"><span class="task-dot"></span>${esc(t("task.title"))}</div>
        <div class="task-top-actions">
          <button class="task-btn ${viewMode === "tasks" ? "primary" : ""}" data-act="view-tasks">${esc(t("task.view.list"))}</button>
          <button class="task-btn ${viewMode === "board" ? "primary" : ""}" data-act="view-board">${esc(t("task.view.board"))}</button>
          <button class="task-btn ${showDeleted ? "primary" : ""}" data-act="toggle-deleted" title="${esc(t("task.deleted.hint"))}">${esc(t("task.deleted.filter"))}</button>
          <button class="task-btn" data-act="refresh" title="${esc(t("task.action.refresh"))}">↻ ${esc(t("task.action.refresh"))}</button>
          <button class="task-btn" data-act="export" title="${esc(t("task.export.hint"))}">${esc(t("task.export"))}</button>
          <button class="task-btn" data-act="import" title="${esc(t("task.import.hint"))}">${esc(t("task.import"))}</button>
          <button class="task-btn primary" data-act="new">＋ ${esc(t("task.new"))}</button>
        </div>
      </header>
      <div class="task-body">
        ${reinstallBannerHtml()}
        ${detail ? renderDetail(detail) : viewMode === "board" ? renderTaskBoard() : renderBoard()}
      </div>
      <div class="task-modal" id="confirmModal" aria-hidden="true">
        <div class="task-dialog">
          <h3 id="confirmTitle">${esc(t("task.confirm.title"))}</h3>
          <p id="confirmFlow" class="task-flow"></p>
          <label class="task-label" for="confirmReason" id="confirmReasonLabel">${esc(t("task.confirm.reason"))}</label>
          <textarea id="confirmReason" rows="3" placeholder="${esc(t("task.confirm.reasonHint"))}"></textarea>
          <div class="task-dialog-actions">
            <button class="task-btn" data-act="cancel-change">${esc(t("task.action.cancel"))}</button>
            <button class="task-btn primary" data-act="confirm-change">${esc(t("task.action.confirm"))}</button>
          </div>
        </div>
      </div>
    </div>`;
  wire();
  // A full render rebuilds the detail DOM (subtaskList / commentList are empty
  // placeholders) — repaint them from cache so a tasks-changed refresh does not
  // leave subtasks/comments blank until the next explicit load.
  if (selectedId) {
    renderSubtasks();
    renderComments();
    void loadMembers(selectedId);
    void loadLinks(selectedId);
    void loadEvents(selectedId);
  }
  const body = app.querySelector<HTMLElement>(".task-body");
  if (body) body.scrollTop = prevScroll;
}

/** Tasks matching the current search box (title/body/member name). */
function searchMatched(): Task[] {
  const source = showDeleted ? deletedTasks : tasks;
  const q = taskSearch.trim().toLowerCase();
  if (!q) return source;
  return source.filter((x) => {
    if (x.title.toLowerCase().includes(q) || x.body.toLowerCase().includes(q)) return true;
    return (membersCache.get(x.id) ?? []).some((m) =>
      nameOfFingerprint(m.fingerprint).toLowerCase().includes(q),
    );
  });
}

/** Apply member filter + sort to the searched set. */
function filteredTasks(): Task[] {
  let list = searchMatched();
  if (boardMemberFilter) {
    list = list.filter(
      (x) =>
        (membersCache.get(x.id) ?? []).some((m) => m.fingerprint === boardMemberFilter) ||
        x.ownerFingerprint === boardMemberFilter,
    );
  }
  const sorted = [...list];
  if (taskSort === "due") {
    sorted.sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
  } else if (taskSort === "title") {
    sorted.sort((a, b) => a.title.localeCompare(b.title));
  } else {
    sorted.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return sorted;
}

/** Repaint only the task area (keeps the search input focused while typing). */
function repaintBody(): void {
  const cols = document.querySelector<HTMLElement>("#task-columns");
  if (!cols) return;
  if (viewMode === "board") {
    cols.innerHTML = boardBodyHtml();
  } else {
    cols.innerHTML = columnsHtml(filteredTasks(), false);
  }
  wireBoardBody();
}

/** Wire click/keyboard handlers inside the board/table/calendar body. */
function wireBoardBody(): void {
  const scope = document.getElementById("task-columns");
  if (!scope) return;
  scope.querySelectorAll<HTMLElement>("[data-open]").forEach((el) => {
    el.addEventListener("click", () => openTask(el.dataset.open!));
    el.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") openTask(el.dataset.open!);
    });
  });
  scope.querySelectorAll<HTMLElement>("[data-member-filter]").forEach((el) => {
    el.addEventListener("click", () => {
      boardMemberFilter = el.dataset.memberFilter ?? "";
      repaintBody();
    });
  });
  scope.querySelectorAll<HTMLElement>("[data-cal]").forEach((el) => {
    el.addEventListener("click", () => {
      const act = el.dataset.cal;
      if (act === "prev") {
        calMonth--;
        if (calMonth < 0) {
          calMonth = 11;
          calYear--;
        }
      } else if (act === "next") {
        calMonth++;
        if (calMonth > 11) {
          calMonth = 0;
          calYear++;
        }
      } else if (act === "today") {
        const now = new Date();
        calYear = now.getFullYear();
        calMonth = now.getMonth();
      }
      repaintBody();
    });
  });
}

function renderBoard(): string {
  const source = showDeleted ? deletedTasks : tasks;
  const empty = source.length === 0;
  const list = filteredTasks();
  return `${empty ? "" : toolbarHtml()}
    ${
      empty
        ? `<div class="task-empty">${esc(showDeleted ? t("task.deleted.empty") : t("task.empty"))}</div>`
        : list.length === 0
          ? `<div class="task-empty">${esc(t("task.search.empty"))}</div>`
          : `<div id="task-columns" class="task-board-scroll">${columnsHtml(list, false)}</div>`
    }`;
}

/** Load contacts + every task's roster so the board can show per-member data. */
async function loadBoardData(): Promise<void> {
  await loadContacts();
  await Promise.all(allTasks().map((x) => ensureMembers(x.id)));
}

/** People to show as filter chips (self first, then contacts appearing in tasks). */
function boardPeople(): string[] {
  const ids = new Set<string>([myFingerprint]);
  allTasks().forEach((x) => (membersCache.get(x.id) ?? []).forEach((m) => ids.add(m.fingerprint)));
  return [...ids].filter(Boolean);
}

/** Full board: stats + four view tabs + the selected view body. */
function renderTaskBoard(): string {
  const source = showDeleted ? deletedTasks : tasks;
  if (source.length === 0)
    return `<div class="task-empty">${esc(showDeleted ? t("task.deleted.empty") : t("task.empty"))}</div>`;
  const done = source.filter((x) => x.group === "done").length;
  const active = source.filter((x) => x.group === "in_progress" || x.group === "review").length;
  const overdue = source.filter((x) => overdueDays(x.dueAt) > 0 && !TERMINAL.has(x.group)).length;
  const tabs: Array<[BoardTab, string]> = [
    ["table", "task.tab.table"],
    ["board", "task.tab.board"],
    ["calendar", "task.tab.calendar"],
    ["heat", "task.tab.heat"],
  ];
  return `<div class="task-board-view">
    <div class="task-board-stats">
      <div class="task-board-stat"><div class="task-board-stat-num">${source.length}</div><div class="task-board-stat-label">${esc(t("task.board.total"))}</div></div>
      <div class="task-board-stat"><div class="task-board-stat-num">${active}</div><div class="task-board-stat-label">${esc(t("task.board.active"))}</div></div>
      <div class="task-board-stat"><div class="task-board-stat-num">${done}</div><div class="task-board-stat-label">${esc(t("task.board.done"))}</div></div>
      <div class="task-board-stat"><div class="task-board-stat-num">${overdue}</div><div class="task-board-stat-label">${esc(t("task.board.overdue"))}</div></div>
    </div>
    <div class="task-view-tabs" role="tablist">
      ${tabs
        .map(
          ([id, key]) =>
            `<button class="task-view-tab ${boardTab === id ? "on" : ""}" role="tab" aria-selected="${boardTab === id}" data-board-tab="${id}">${esc(t(key))}</button>`,
        )
        .join("")}
    </div>
    ${toolbarHtml()}
    <div id="task-columns" class="task-board-scroll">${boardBodyHtml()}</div>
  </div>`;
}

/** Body for the currently selected board tab. */
function boardBodyHtml(): string {
  const list = filteredTasks();
  if (boardTab === "table") return memberFiltersHtml() + tableHtml(list);
  if (boardTab === "calendar") return calendarHtml(list);
  if (boardTab === "heat") return heatHtml();
  return memberFiltersHtml() + columnsHtml(list, true);
}

/** Shared per-member filter chips. */
function memberFiltersHtml(): string {
  const people = boardPeople();
  return `<div class="task-member-filters">
    <button class="task-member-chip ${boardMemberFilter === "" ? "on" : ""}" data-member-filter="">${esc(t("task.board.all"))}</button>
    ${people
      .map((fp) => {
        const mine = (showDeleted ? deletedTasks : tasks).filter(
          (x) =>
            (membersCache.get(x.id) ?? []).some((m) => m.fingerprint === fp) ||
            x.ownerFingerprint === fp,
        );
        const d = mine.filter((x) => x.group === "done").length;
        return `<button class="task-member-chip ${boardMemberFilter === fp ? "on" : ""}" data-member-filter="${esc(fp)}">${esc(nameOfFingerprint(fp))} <span class="task-member-chip-count">${d}/${mine.length}</span></button>`;
      })
      .join("")}
  </div>`;
}

/** Table view: one row per task, matching the reference screenshot. */
function tableHtml(list: Task[]): string {
  if (list.length === 0) return `<div class="task-empty">${esc(t("task.search.empty"))}</div>`;
  const rows = list
    .map((x) => {
      const overdue = overdueDays(x.dueAt) > 0 && !TERMINAL.has(x.group);
      const assignees = (membersCache.get(x.id) ?? [])
        .filter((m) => m.role !== "initiator")
        .map((m) => nameOfFingerprint(m.fingerprint));
      const due = x.dueAt ? formatDueZh(x.dueAt) : "—";
      const tombstone = x.deletedAt
        ? `<span class="task-pill tiny">${esc(t("task.deleted.badge"))}</span>`
        : "";
      return `<article class="task-table-row" data-open="${esc(x.id)}" tabindex="0">
        <span class="task-table-cell task-table-title">${esc(x.title)} ${tombstone}</span>
        <span class="task-table-cell"><span class="task-status-pill" data-group="${esc(x.group)}">${esc(groupLabel(x.group))}</span></span>
        <span class="task-table-cell">${esc(nameOfFingerprint(x.ownerFingerprint))}</span>
        <span class="task-table-cell ${overdue ? "task-due-overdue" : ""}">${esc(due)}${overdue ? ` ${esc(t("task.table.overdue"))}` : ""}</span>
        <span class="task-table-cell">${esc(assignees.slice(0, 3).join("、") || "—")}</span>
      </article>`;
    })
    .join("");
  return `<div class="task-table">
    <div class="task-table-head">
      <span class="task-table-cell">${esc(t("task.table.task"))}</span>
      <span class="task-table-cell">${esc(t("task.table.status"))}</span>
      <span class="task-table-cell">${esc(t("task.field.owner"))}</span>
      <span class="task-table-cell">${esc(t("task.table.due"))}</span>
      <span class="task-table-cell">${esc(t("task.table.assignee"))}</span>
    </div>
    ${rows}
  </div>`;
}

/** Calendar view: month grid with tasks placed on their due date. */
function calendarHtml(list: Task[]): string {
  const year = calYear;
  const month = calMonth;
  const first = new Date(year, month, 1);
  // Monday-first weekday index.
  const lead = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const now = new Date();
  const isThisMonth = now.getFullYear() === year && now.getMonth() === month;
  const byDay = new Map<number, Task[]>();
  for (const x of list) {
    if (!x.dueAt) continue;
    const d = new Date(x.dueAt * 1000);
    if (d.getFullYear() !== year || d.getMonth() !== month) continue;
    const arr = byDay.get(d.getDate()) ?? [];
    arr.push(x);
    byDay.set(d.getDate(), arr);
  }
  const cells: string[] = [];
  for (let i = 0; i < lead; i++) cells.push(`<div class="task-cal-cell empty"></div>`);
  for (let day = 1; day <= daysInMonth; day++) {
    const items = byDay.get(day) ?? [];
    const todayCell = isThisMonth && now.getDate() === day;
    const chips = items
      .slice(0, 3)
      .map(
        (x) =>
          `<button class="task-cal-chip" data-open="${esc(x.id)}" title="${esc(x.title)}">${esc(x.title)}</button>`,
      )
      .join("");
    const more = items.length > 3 ? `<span class="task-cal-more">+${items.length - 3}</span>` : "";
    cells.push(`<div class="task-cal-cell ${todayCell ? "today" : ""}">
      <div class="task-cal-day">${day}</div>
      ${chips}${more}
    </div>`);
  }
  const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
  return `<div class="task-calendar">
    <div class="task-cal-head">
      <button class="task-btn tiny" data-cal="prev" title="${esc(t("task.cal.prev"))}">‹</button>
      <span class="task-cal-title">${year} 年 ${month + 1} 月</span>
      <button class="task-btn tiny" data-cal="next" title="${esc(t("task.cal.next"))}">›</button>
      <button class="task-btn tiny" data-cal="today">${esc(t("task.cal.today"))}</button>
      <span class="task-cal-hint">${esc(t("task.cal.hint"))}</span>
    </div>
    <div class="task-cal-grid">
      ${weekdays.map((w) => `<div class="task-cal-weekday">${w}</div>`).join("")}
      ${cells.join("")}
    </div>
  </div>`;
}

/** Heatmap view: daily activity from the event log. */
function heatHtml(): string {
  if (activityError) return `<div class="task-empty">${esc(t("task.heat.error"))}</div>`;
  if (!activityDays) return `<div class="task-empty">${esc(t("task.heat.hint"))}</div>`;
  if (activityDays.length === 0)
    return `<div class="task-empty">${esc(t("task.heat.empty"))}</div>`;
  const counts = activityDays.map((d) => d.count);
  const max = Math.max(1, ...counts);
  const byDay = new Map(activityDays.map((d) => [d.day, d.count]));
  // Build a Monday-first grid ending today.
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - (HEAT_DAYS - 1));
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const cells: string[] = [];
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const count = byDay.get(iso) ?? 0;
    const level = count === 0 ? 0 : Math.min(4, Math.ceil((count / max) * 4));
    cells.push(
      `<span class="task-heat-cell level-${level}" title="${esc(iso)} · ${esc(t("task.heat.count", { n: count }))}"></span>`,
    );
  }
  return `<div class="task-heat">
    <div class="task-heat-head">
      <span class="task-heat-title">${esc(t("task.heat.title"))}</span>
      <span class="task-heat-hint">${esc(t("task.heat.hint"))}</span>
    </div>
    <div class="task-heat-grid">${cells.join("")}</div>
    <div class="task-heat-legend">
      <span>${esc(t("task.heat.less"))}</span>
      ${[0, 1, 2, 3, 4].map((l) => `<span class="task-heat-cell level-${l}"></span>`).join("")}
      <span>${esc(t("task.heat.more"))}</span>
    </div>
  </div>`;
}

async function loadActivity(): Promise<void> {
  if (!isTauri()) return;
  activityError = false;
  try {
    activityDays = await invoke<ActivityDay[]>("v1_tasks_activity_by_day", { days: HEAT_DAYS });
  } catch {
    activityDays = null;
    activityError = true;
  }
  const body = document.getElementById("task-columns");
  if (body && boardTab === "heat") body.innerHTML = heatHtml();
}

/** Shared toolbar (方案 A): search capsule left, sort capsules right. */
function toolbarHtml(): string {
  return `<div class="task-toolbar">
    <div class="task-searchpill">
      <span class="task-searchpill-icon">⌕</span>
      <input id="taskSearch" type="text" placeholder="${esc(t("task.search.placeholder"))}" value="${esc(taskSearch)}" aria-label="${esc(t("task.search.placeholder"))}" />
      ${taskSearch ? `<button class="task-search-clear" data-act="search-clear" title="${esc(t("task.search.clear"))}">×</button>` : ""}
    </div>
    <div class="task-sort-group" role="group" aria-label="${esc(t("task.sort.label"))}">
      <span class="task-sort-label">${esc(t("task.sort.label"))}</span>
      ${(["updated", "due", "title"] as const)
        .map(
          (k) =>
            `<button class="task-sort-btn ${taskSort === k ? "on" : ""}" data-sort="${k}">${esc(t(`task.sort.${k}`))}</button>`,
        )
        .join("")}
    </div>
  </div>`;
}

/** Shared columns renderer for both board and list views. */
function columnsHtml(list: Task[], dense: boolean): string {
  return `<div class="task-board">
    ${GROUPS.map((g) => {
      const items = list.filter((x) => x.group === g);
      if (!dense) {
        return `<section class="task-col" data-group="${g}">
          <div class="task-col-head"><span>${esc(groupLabel(g))}</span><span class="task-count">${items.length}</span></div>
          <div class="task-col-body">
            ${items
              .map(
                (x) => `<article class="task-card" data-open="${esc(x.id)}" tabindex="0">
              <div class="task-card-title">${esc(x.title)}</div>
              <div class="task-card-meta">
                <span class="task-pill">${esc(t("task.field.owner"))} ${esc(nameOfFingerprint(x.ownerFingerprint))}</span>
                ${x.dueAt ? `<span class="task-pill">${esc(formatDueZh(x.dueAt))}</span>` : ""}
                ${x.deletedAt ? `<span class="task-pill tiny">${esc(t("task.deleted.badge"))}</span>` : ""}
              </div>
            </article>`,
              )
              .join("")}
          </div>
        </section>`;
      }
      return `<section class="task-col ${items.length === 0 ? "empty" : ""}" data-group="${g}">
        <div class="task-col-head"><span>${esc(groupLabel(g))}</span><span class="task-count">${items.length}</span></div>
        <div class="task-col-body">
          ${
            items
              .map((x) => {
                const assignees = (membersCache.get(x.id) ?? [])
                  .filter((m) => m.role !== "initiator")
                  .map((m) => nameOfFingerprint(m.fingerprint));
                return `<article class="task-card" data-open="${esc(x.id)}" tabindex="0">
                <div class="task-card-title">${esc(x.title)}</div>
                <div class="task-card-meta">
                  <span class="task-pill">${esc(t("task.field.owner"))} ${esc(nameOfFingerprint(x.ownerFingerprint))}</span>
                  ${x.dueAt ? `<span class="task-pill">${esc(formatDueZh(x.dueAt))}</span>` : ""}
                  ${assignees.length ? `<span class="task-pill">${esc(assignees.slice(0, 2).join("、"))}</span>` : ""}
                  ${x.deletedAt ? `<span class="task-pill tiny">${esc(t("task.deleted.badge"))}</span>` : ""}
                </div>
              </article>`;
              })
              .join("") || `<div class="task-muted">—</div>`
          }
        </div>
      </section>`;
    }).join("")}
  </div>`;
}

/** Circular stepper: done=check, current=dot, future=hollow. */
function renderStepper(task: Task): string {
  const steps = ["todo", "in_progress", "review", "done"];
  const current = steps.indexOf(task.group); // -1 for terminated
  return `<div class="task-stepper" aria-label="${esc(t("task.progress.label"))}">
    ${steps
      .map((g, i) => {
        const state = i < current ? "done" : i === current ? "current" : "future";
        return `<div class="task-step ${state}">
          <div class="task-step-line ${i === 0 ? "lead" : i <= current ? "filled" : ""}"></div>
          <div class="task-step-dot">${state === "done" ? "✓" : state === "current" ? "" : ""}</div>
          <span class="task-step-label">${esc(groupLabel(g))}</span>
        </div>`;
      })
      .join("")}
  </div>`;
}

/** Subtasks whose comments the current user may see: leaders see all, executors only their own. */
function visibleCommentSubtasks(): Subtask[] {
  const role = selectedId ? roleOf(selectedId) : null;
  if (role === "initiator" || role === "manager") return subtasksCache;
  return subtasksCache.filter((s) => s.assigneeFingerprint === myFingerprint);
}

/** Default comment scope when opening a task: executor lands on their own subtask, leaders on whole task. */
function defaultCommentFilter(): string {
  const role = selectedId ? roleOf(selectedId) : null;
  if (role === "executor") {
    const mine = visibleCommentSubtasks();
    return mine.length ? `subtask:${mine[0].id}` : "task";
  }
  return "task";
}

/** Label shown on the comment-filter dropdown trigger. */
function commentFilterLabel(): string {
  if (commentFilter === "") return t("task.comment.filter.all");
  if (commentFilter === "task") return t("task.comment.filter.task");
  const sub = subtasksCache.find((s) => `subtask:${s.id}` === commentFilter);
  return sub ? `${t("task.comment.filter.subtask")}：${sub.title}` : t("task.comment.filter.all");
}

function renderDetail(task: Task): string {
  const role = roleOf(task.id);
  const isDeleted = task.deletedAt != null;
  const locked = isDeleted || TERMINAL.has(task.group);
  const isManager = role === "initiator" || role === "manager";
  const isMember = role !== null;
  // Flow: todo → in_progress → review (submit) → done (approved) | terminated.
  // Executors can submit for review; only managers approve / reject.
  const actions: string[] = [];
  // Edit lives with the other header actions, not squeezed into the title row.
  if (!locked && role !== "executor") {
    actions.push(
      `<button class="task-btn ghost" data-act="task-edit">✎ ${esc(t("task.action.edit"))}</button>`,
    );
  }
  // Any member (including executors) can start a task — the person actually
  // doing the work should drive it to in_progress, not just managers.
  if (!locked && task.group === "todo" && isMember) {
    actions.push(
      `<button class="task-btn" data-act="advance" data-to="in_progress" data-op="advance">${esc(t("task.action.start"))}</button>`,
    );
  }
  if (!locked && task.group === "in_progress" && isMember) {
    actions.push(
      `<button class="task-btn" data-act="submit-review">${esc(t("task.action.submitReview"))}</button>`,
    );
  }
  // The designated approver (notification target) or any manager can review;
  // the task creator is always an initiator and therefore always can.
  if (!locked && task.group === "review" && (isManager || task.approver === myFingerprint)) {
    actions.push(
      `<button class="task-btn primary" data-act="open-approve">${esc(t("task.action.approve"))}</button>`,
    );
  }
  if (!locked && isManager) {
    actions.push(
      `<button class="task-btn danger" data-act="advance" data-to="terminated" data-op="terminate">${esc(t("task.action.terminate"))}</button>`,
    );
  }
  if (locked && !isDeleted && role === "initiator") {
    actions.push(
      `<button class="task-btn" data-act="advance" data-to="todo" data-op="restart">${esc(t("task.action.restart"))}</button>`,
    );
  }
  if (locked) {
    actions.push(
      `<button class="task-btn primary" data-act="report-preview">${esc(t("task.report.preview"))}</button>`,
      `<button class="task-btn" data-act="archive-export">${esc(t("task.report.download"))}</button>`,
    );
  }
  if (role === "initiator") {
    if (isDeleted) {
      actions.push(
        `<button class="task-btn primary" data-act="task-restore">${esc(t("task.action.restore"))}</button>`,
      );
    } else {
      actions.push(
        `<button class="task-btn" data-act="transfer">${esc(t("task.transfer"))}</button>`,
        `<button class="task-btn danger" data-act="task-delete">${esc(t("task.action.delete"))}</button>`,
      );
    }
  }

  return `<div class="task-detail">
    <div class="task-detail-head">
      <button class="task-btn ghost" data-act="back">‹ ${esc(t("task.all"))}</button>
      <div class="task-detail-actions">${actions.join("")}</div>
    </div>
    ${renderStepper(task)}
    ${
      isDeleted
        ? `<div class="task-lock task-deleted-banner">${esc(
            t("task.deleted.banner", {
              name: nameOfFingerprint(task.deletedBy),
              reason: task.deleteReason || "—",
              time: formatTimeZh(task.deletedAt ?? task.updatedAt),
            }),
          )}</div>`
        : locked
          ? `<div class="task-lock">${esc(t("task.locked"))}</div>`
          : ""
    }
    <div class="task-detail-grid">
      <div class="task-detail-main">
        <div class="task-detail-group">
          <span class="task-pill">${esc(t("task.field.owner"))} ${esc(nameOfFingerprint(task.ownerFingerprint))}</span>
          <span class="task-pill">${esc(groupLabel(task.group))} · ${esc(role ? t(`task.role.${role}`) : "")}</span>
          ${task.dueAt ? `<span class="task-pill ${overdueDays(task.dueAt) > 0 && !TERMINAL.has(task.group) ? "overdue" : ""}">${esc(t("task.field.due"))} ${esc(formatDueZh(task.dueAt))}${overdueDays(task.dueAt) > 0 && !TERMINAL.has(task.group) ? ` · ${esc(t("task.overdue", { n: overdueDays(task.dueAt) }))}` : ""}</span>` : ""}
          ${task.sourceRefs.length ? `<button class="task-pill task-pill-btn" data-act="view-sources">${esc(t("task.field.sourceChat"))} ${task.sourceRefs.length}</button>` : ""}
        </div>
        <div class="task-detail-title-row">
          <h2 class="task-detail-title">${esc(task.title)}</h2>
        </div>
        <div class="task-detail-body md-body">${taskBodyHtml(task.body)}</div>
      </div>
      <aside class="task-detail-side">
        <div class="task-side-label">${esc(t("task.field.members"))}</div>
        <div class="task-members" id="memberList"></div>
        ${role === "initiator" && !locked ? `<button class="task-btn ghost task-member-add" data-act="member-add">＋ ${esc(t("task.member.add"))}</button>` : ""}
      </aside>
    </div>
    <section class="task-subtasks">
      <h3 class="task-section-title">${esc(t("task.subtasks"))} <span class="task-pill" id="subtaskProgressPill">${esc(t("task.subtask.progress"))} ${progress[0]}/${progress[1]}</span></h3>
      <div id="subtaskList" class="task-subtask-list"></div>
      ${locked || role === "executor" ? "" : `<button class="task-btn ghost" data-act="subtask-add">${esc(t("task.subtask.add"))}</button>`}
    </section>
    <section class="task-links-sec">
      <h3 class="task-section-title">${esc(t("task.links"))}</h3>
      <div id="linkList" class="task-link-list"></div>
      ${locked || role === "executor" ? "" : `<button class="task-btn ghost" data-act="link-add">${esc(t("task.link.add"))}</button>`}
    </section>
    ${
      role === "executor"
        ? ""
        : `<section class="task-activity-sec">
      <h3 class="task-section-title task-collapse-head" data-act="activity-toggle">
        <span class="task-chevron ${activityExpanded ? "open" : ""}">›</span>
        ${esc(t("task.activity"))}
        <span class="task-muted">${activityExpanded ? esc(t("task.activity.collapse")) : esc(t("task.activity.expand"))}</span>
      </h3>
      <div id="activityList" class="task-activity-list ${activityExpanded ? "" : "collapsed"}"></div>
    </section>`
    }
    <section class="task-comments">
      <h3 class="task-section-title">${esc(t("task.comments"))}</h3>
      <div class="task-comment-filter">
        <div class="task-filter-dropdown">
          <button type="button" class="task-filter-trigger" data-act="filter-toggle" aria-expanded="${commentFilterOpen}">
            <span>${esc(commentFilterLabel())}</span><span class="task-chevron ${commentFilterOpen ? "open" : ""}">›</span>
          </button>
          ${
            commentFilterOpen
              ? `<div class="task-filter-menu">
                  ${role !== "executor" ? `<button class="task-filter-item ${commentFilter === "" ? "on" : ""}" data-filter-value="">${esc(t("task.comment.filter.all"))}</button>` : ""}
                  <button class="task-filter-item ${commentFilter === "task" ? "on" : ""}" data-filter-value="task">${esc(t("task.comment.filter.task"))}</button>
                  ${visibleCommentSubtasks()
                    .map(
                      (s) =>
                        `<button class="task-filter-item ${commentFilter === `subtask:${s.id}` ? "on" : ""}" data-filter-value="subtask:${esc(s.id)}">${esc(t("task.comment.filter.subtask"))}：${esc(s.title)}</button>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>
        ${commentFilter.startsWith("subtask:") ? `<label class="task-filter-inc"><input type="checkbox" id="commentIncludeTask" ${commentIncludeTaskScope ? "checked" : ""}> ${esc(t("task.comment.filter.includeTask"))}</label>` : ""}
      </div>
      <div id="commentList" class="task-comment-list"></div>
      ${
        locked
          ? ""
          : `<div class="task-comment-compose">
        <div id="replyBanner" class="task-reply-banner" style="display:none"></div>
        <textarea id="commentInput" rows="2" placeholder="${esc(t("task.comment.placeholder"))}"></textarea>
        <div class="task-comment-actions">
          <span class="task-scope-note" id="commentScopeNote">${esc(commentFilter.startsWith("subtask:") ? t("task.comment.scope.subtask") : t("task.comment.scope.task"))}</span>
          <button class="task-btn primary" data-act="comment-send">${esc(t("task.comment.send"))}</button>
        </div>
      </div>`
      }
    </section>
  </div>`;
}

function wire(): void {
  app.querySelectorAll<HTMLElement>("[data-open]").forEach((el) => {
    el.addEventListener("click", () => openTask(el.dataset.open!));
    el.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") openTask(el.dataset.open!);
    });
  });
  app.querySelector<HTMLInputElement>("#taskSearch")?.addEventListener("input", (e) => {
    taskSearch = (e.target as HTMLInputElement).value;
    repaintBody();
    // Toggle the clear button in place (keeps focus).
    const searchBox = app.querySelector<HTMLElement>(".task-searchpill")!;
    const hasClear = !!searchBox.querySelector('[data-act="search-clear"]');
    if (taskSearch && !hasClear) {
      const btn = document.createElement("button");
      btn.className = "task-search-clear";
      btn.dataset.act = "search-clear";
      btn.textContent = "×";
      btn.title = t("task.search.clear");
      btn.addEventListener("click", () => {
        taskSearch = "";
        render();
      });
      searchBox.appendChild(btn);
    } else if (!taskSearch && hasClear) {
      searchBox.querySelector('[data-act="search-clear"]')?.remove();
    }
  });
  app.querySelector<HTMLElement>('[data-act="search-clear"]')?.addEventListener("click", () => {
    taskSearch = "";
    render();
  });
  app.querySelectorAll<HTMLElement>("[data-sort]").forEach((el) => {
    el.addEventListener("click", () => {
      taskSort = el.dataset.sort as typeof taskSort;
      app
        .querySelectorAll<HTMLElement>("[data-sort]")
        .forEach((b) => b.classList.toggle("on", b.dataset.sort === taskSort));
      repaintBody();
    });
  });
  app.querySelector<HTMLElement>('[data-act="refresh"]')?.addEventListener("click", () => {
    void refresh();
  });
  app
    .querySelector<HTMLElement>('[data-act="reimport-identity"]')
    ?.addEventListener("click", () => {
      void openBackupCenter();
    });
  app.querySelector<HTMLElement>('[data-act="ask-owner"]')?.addEventListener("click", () => {
    const fp = identityStatus?.currentFingerprint || myFingerprint;
    void showAlert(`${t("task.reinstall.askOwnerHint")}\n${fp}`);
    void navigator.clipboard?.writeText(fp).catch(() => undefined);
  });
  app
    .querySelector<HTMLElement>('[data-act="reinstall-dismiss"]')
    ?.addEventListener("click", () => {
      reinstallBannerDismissed = true;
      render();
    });
  app.querySelector<HTMLElement>('[data-act="view-sources"]')?.addEventListener("click", () => {
    const task = selectedId ? tasks.find((x) => x.id === selectedId) : null;
    if (!task) return;
    const overlay = document.createElement("div");
    overlay.className = "task-modal on";
    const rows = task.sourceRefs
      .map(
        (r, i) => `<button class="task-conv-row" data-goto-source="${i}">
        <span class="task-pill tiny">${esc(t("task.field.sourceChat"))}</span><span>${esc(r.preview || r.messageId.slice(0, 12))}</span>
      </button>`,
      )
      .join("");
    overlay.innerHTML = `<div class="task-dialog">
      <h3>${esc(t("task.field.sourceChat"))}</h3>
      <div class="task-conv-list">${rows}</div>
      <div class="task-dialog-actions"><button class="task-btn" data-src-close>${esc(t("task.action.cancel"))}</button></div>
    </div>`;
    app.appendChild(overlay);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });
    overlay
      .querySelector<HTMLElement>("[data-src-close]")
      ?.addEventListener("click", () => overlay.remove());
    overlay.querySelectorAll<HTMLElement>("[data-goto-source]").forEach((el) => {
      el.addEventListener("click", () => {
        const ref = task.sourceRefs[Number(el.dataset.gotoSource)];
        overlay.remove();
        if (ref) showSourceDetail(ref);
      });
    });
  });
  app.querySelector<HTMLElement>('[data-act="view-tasks"]')?.addEventListener("click", () => {
    viewMode = "tasks";
    selectedId = null;
    render();
  });
  app.querySelector<HTMLElement>('[data-act="view-board"]')?.addEventListener("click", () => {
    viewMode = "board";
    selectedId = null;
    render();
    void loadBoardData().then(() => render());
  });
  app.querySelector<HTMLElement>('[data-act="toggle-deleted"]')?.addEventListener("click", () => {
    showDeleted = !showDeleted;
    selectedId = null;
    render();
    if (viewMode === "board" && !showDeleted) void loadBoardData().then(() => render());
  });
  app.querySelector<HTMLElement>('[data-act="task-delete"]')?.addEventListener("click", () => {
    const task = selectedId ? allTasks().find((x) => x.id === selectedId) : null;
    if (task) openTaskDeleteDialog(task);
  });
  app.querySelector<HTMLElement>('[data-act="task-restore"]')?.addEventListener("click", () => {
    const task = selectedId ? allTasks().find((x) => x.id === selectedId) : null;
    if (task) void restoreTask(task);
  });
  app.querySelectorAll<HTMLElement>("[data-board-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      const next = el.dataset.boardTab as BoardTab;
      if (next === boardTab) return;
      boardTab = next;
      if (boardTab === "heat") void loadActivity();
      render();
    });
  });
  app.querySelectorAll<HTMLElement>("[data-member-filter]").forEach((el) => {
    el.addEventListener("click", () => {
      boardMemberFilter = el.dataset.memberFilter ?? "";
      render();
    });
  });
  app.querySelector<HTMLElement>('[data-act="new"]')?.addEventListener("click", openCreate);
  app.querySelector<HTMLElement>('[data-act="task-edit"]')?.addEventListener("click", () => {
    void openEdit().catch((e) => taskNotify(displayTaskError(e)));
  });
  app.querySelector<HTMLElement>('[data-act="export"]')?.addEventListener("click", exportTasks);
  app.querySelector<HTMLElement>('[data-act="import"]')?.addEventListener("click", importTasks);
  app
    .querySelector<HTMLElement>('[data-act="archive-export"]')
    ?.addEventListener("click", exportReport);
  app
    .querySelector<HTMLElement>('[data-act="report-preview"]')
    ?.addEventListener(
      "click",
      () => void previewReport().catch((e) => taskNotify(displayTaskError(e))),
    );
  app
    .querySelector<HTMLElement>('[data-act="transfer"]')
    ?.addEventListener("click", transferOwnership);
  app.querySelector<HTMLElement>('[data-act="back"]')?.addEventListener("click", () => {
    selectedId = null;
    render();
  });
  app.querySelectorAll<HTMLElement>('[data-act="advance"]').forEach((el) => {
    el.addEventListener("click", () => showConfirm(el.dataset.to!, el.dataset.op!));
  });
  app
    .querySelector<HTMLElement>('[data-act="submit-review"]')
    ?.addEventListener(
      "click",
      () => void submitForReview().catch((e) => taskNotify(displayTaskError(e))),
    );
  app.querySelector<HTMLElement>('[data-act="open-approve"]')?.addEventListener("click", () => {
    void openApprove().catch((e) => taskNotify(displayTaskError(e)));
  });
  app
    .querySelector<HTMLElement>('[data-act="cancel-change"]')
    ?.addEventListener("click", hideConfirm);
  app
    .querySelector<HTMLElement>('[data-act="confirm-change"]')
    ?.addEventListener("click", confirmChange);
  app
    .querySelector<HTMLElement>('[data-act="comment-send"]')
    ?.addEventListener("click", sendComment);
  wireImagePaste(app.querySelector<HTMLTextAreaElement>("#commentInput"));
  app.querySelector<HTMLElement>('[data-act="filter-toggle"]')?.addEventListener("click", () => {
    commentFilterOpen = !commentFilterOpen;
    renderPreservingScroll();
  });
  app.querySelectorAll<HTMLElement>("[data-filter-value]").forEach((el) => {
    el.addEventListener("click", () => {
      commentFilter = el.dataset.filterValue ?? "";
      commentFilterOpen = false;
      renderPreservingScroll();
    });
  });
  app.querySelector<HTMLInputElement>("#commentIncludeTask")?.addEventListener("change", (e) => {
    commentIncludeTaskScope = (e.target as HTMLInputElement).checked;
    renderComments();
  });
  app.querySelector<HTMLElement>('[data-act="subtask-add"]')?.addEventListener("click", addSubtask);
  app.querySelector<HTMLElement>('[data-act="link-add"]')?.addEventListener("click", addLink);
  app
    .querySelector<HTMLElement>('[data-act="member-add"]')
    ?.addEventListener("click", openMemberPicker);
  app.querySelector<HTMLElement>('[data-act="activity-toggle"]')?.addEventListener("click", () => {
    activityExpanded = !activityExpanded;
    render();
  });
  if (selectedId) void loadDetail(selectedId);
}

/** Load every per-task detail cache in parallel. */
async function loadDetail(taskId: string): Promise<void> {
  await Promise.all([
    loadMembers(taskId),
    loadComments(taskId),
    loadSubtasks(taskId),
    loadLinks(taskId),
    loadEvents(taskId),
  ]);
}

const KEY_OPS = new Set([
  "create",
  "done",
  "terminate",
  "restart",
  "advance",
  "transfer",
  "member_add",
  "member_remove",
]);
function opIcon(op: string): string {
  if (op === "create") return "○";
  if (op === "done") return "✓";
  if (op === "terminate") return "×";
  if (op === "advance" || op === "restart") return "▸";
  if (op === "transfer" || op.startsWith("member")) return "◇";
  if (op === "comment_add") return "▤";
  if (op.startsWith("subtask")) return "▪";
  return "·";
}
function opLabel(op: string): string {
  const key = `task.op.${op}`;
  const val = t(key);
  return val === key ? op : val;
}

async function loadEvents(taskId: string): Promise<void> {
  if (!isTauri()) return;
  eventsCache = await invoke<TaskEvent[]>("v1_tasks_events", { id: taskId });
  const box = document.getElementById("activityList");
  if (!box) return;
  if (eventsCache.length === 0) {
    box.innerHTML = `<div class="task-muted">${esc(t("task.activity.none"))}</div>`;
    return;
  }
  box.innerHTML = [...eventsCache]
    .reverse()
    .map((e) => {
      const open = expandedEventId === e.id;
      const key = KEY_OPS.has(e.op);
      // Try to extract a source chat ref from the entity snapshot in payload.
      let sourceRef: SourceRef | null = null;
      try {
        const p = JSON.parse(e.payload || "{}");
        const refs = p?._data?.sourceRefs;
        if (Array.isArray(refs) && refs.length) sourceRef = refs[0] as SourceRef;
      } catch {
        /* no structured payload */
      }
      const details = [
        e.reason ? `${t("task.activity.reason")}：${e.reason}` : "",
        e.before && e.after ? `${e.before} → ${e.after}` : "",
      ].filter(Boolean);
      const hasDetail = details.length > 0 || !!sourceRef;
      return `<div class="task-timeline-node ${key ? "key" : ""} ${open ? "expanded" : ""}">
        <button class="task-timeline-head" data-event="${esc(e.id)}">
          <span class="task-timeline-icon">${opIcon(e.op)}</span>
          <span class="task-timeline-label">${esc(opLabel(e.op))}</span>
          <span class="task-timeline-time">${formatTimeZh(e.createdAt)}</span>
          <span class="task-chevron ${open ? "open" : ""}" style="margin-left:auto">›</span>
        </button>
        <div class="task-timeline-actor">${esc(e.actorFingerprint.slice(0, 8))}</div>
        ${
          open && hasDetail
            ? `<div class="task-timeline-detail">
          ${details.map((d) => `<div>${esc(d)}</div>`).join("")}
          ${sourceRef ? `<button class="task-btn tiny ghost" data-event-src="${esc(e.id)}">${esc(t("task.activity.sourceJump"))}</button>` : ""}
        </div>`
            : ""
        }
      </div>`;
    })
    .join("");
  box.querySelectorAll<HTMLElement>("[data-event]").forEach((el) => {
    el.addEventListener("click", () => {
      expandedEventId = expandedEventId === el.dataset.event ? null : el.dataset.event!;
      loadEvents(taskId);
    });
  });
  box.querySelectorAll<HTMLElement>("[data-event-src]").forEach((el) => {
    el.addEventListener("click", () => {
      const e = eventsCache.find((x) => x.id === el.dataset.eventSrc);
      if (!e) return;
      try {
        const refs = JSON.parse(e.payload || "{}")?._data?.sourceRefs;
        if (refs?.[0]) void gotoSourceRef(refs[0] as SourceRef);
      } catch {
        /* ignore */
      }
    });
  });
}

/** Preview a linked task without leaving the current detail view. */
async function openTaskPreview(id: string): Promise<void> {
  const task =
    tasks.find((x) => x.id === id) ?? (await invoke<Task | null>("v1_tasks_get", { id }));
  if (!task) {
    taskNotify(t("task.preview.missing"));
    return;
  }
  const prog: [number, number] = isTauri()
    ? await invoke<[number, number]>("v1_tasks_subtask_progress", { taskId: id }).catch(
        () => [0, 0] as [number, number],
      )
    : [0, 0];
  const dialog = openDialog({
    title: t("task.preview.title"),
    confirmLabel: t("task.preview.open"),
    bodyHtml: `<div class="task-preview-card">
      <div class="task-detail-group">${esc(groupLabel(task.group))}</div>
      <h3 class="task-preview-title">${esc(task.title)}</h3>
      <div class="task-preview-body">${esc(taskBodySnippet(task.body) || t("task.field.none"))}</div>
      <div class="task-preview-meta">
        <span class="task-pill">${esc(t("task.subtask.progress"))} ${prog[0]}/${prog[1]}</span>
        ${task.dueAt ? `<span class="task-pill">${esc(t("task.field.due"))} ${esc(formatDueZh(task.dueAt))}</span>` : ""}
      </div>
    </div>`,
    onConfirm: async () => {
      dialog.remove();
      // Ensure the linked task is in the local list before selecting it;
      // otherwise render() falls back to the board (looks like "no jump").
      if (!tasks.some((x) => x.id === id)) await refresh();
      selectedId = id;
      render();
    },
  });
}

async function loadLinks(taskId: string): Promise<void> {
  if (!isTauri()) return;
  linksCache = await invoke("v1_tasks_links", { taskId });
  const box = document.getElementById("linkList");
  if (!box) return;
  if (linksCache.length === 0) {
    box.innerHTML = `<div class="task-muted">${esc(t("task.link.none"))}</div>`;
    return;
  }
  box.innerHTML = linksCache
    .map(([link, dir, title]) => {
      const kindKey = link.kind === "related" ? "task.link.related" : "task.link.supplement";
      return `<div class="task-link-row">
        <span class="task-pill">${esc(t(kindKey))}</span>
        <span class="task-link-title" data-open-link="${esc(link.relatedTaskId || link.taskId)}">${esc(title)}</span>
        <span class="task-muted">${dir === "out" ? "→" : "←"}</span>
      </div>`;
    })
    .join("");
  box.querySelectorAll<HTMLElement>("[data-open-link]").forEach((el) => {
    el.addEventListener("click", () => {
      void openTaskPreview(el.dataset.openLink!).catch((e) => taskNotify(displayTaskError(e)));
    });
  });
}

async function addLink(): Promise<void> {
  if (!selectedId) return;
  const taskId = selectedId;
  // Existing tasks only, excluding this task and ones already linked.
  const already = new Set(linksCache.flatMap(([link]) => [link.taskId, link.relatedTaskId]));
  already.add(taskId);
  const candidates = tasks.filter((x) => !already.has(x.id));
  if (candidates.length === 0) {
    taskNotify(t("task.link.noCandidates"));
    return;
  }
  const options = candidates
    .map(
      (x) => `<option value="${esc(x.id)}">${esc(x.title)} · ${esc(groupLabel(x.group))}</option>`,
    )
    .join("");
  openDialog({
    title: t("task.link.add"),
    confirmLabel: t("task.link.addGo"),
    bodyHtml: `<label class="task-label" for="linkPick">${esc(t("task.link.pick"))}</label>
      <select id="linkPick" autofocus>${options}</select>
      <p class="task-pick-hint">${esc(t("task.link.hint"))}</p>`,
    onConfirm: async (root) => {
      const relatedId = root.querySelector<HTMLSelectElement>("#linkPick")!.value;
      if (!relatedId) return;
      await invoke("v1_tasks_link_add", {
        taskId,
        relatedTaskId: relatedId,
        kind: "related",
      });
      root.closest(".task-modal")?.remove();
      await loadLinks(taskId);
    },
  });
}

async function loadSubtasks(taskId: string): Promise<void> {
  if (!isTauri()) return;
  subtasksCache = await invoke<Subtask[]>("v1_tasks_subtasks", {
    taskId,
    fingerprint: myFingerprint || "local",
  });
  // Count only the subtasks actually visible to this user, so the progress
  // badge matches the list shown (executors see only their own assignments).
  progress = [subtasksCache.filter((s) => s.done).length, subtasksCache.length];
  renderSubtasks();
  // Subtask assignees also show in the people panel; refresh it once loaded.
  const mbox = document.getElementById("memberList");
  if (mbox) void loadMembers(taskId);
}

function renderSubtasks(): void {
  const pill = document.getElementById("subtaskProgressPill");
  if (pill) pill.textContent = `${t("task.subtask.progress")} ${progress[0]}/${progress[1]}`;
  const box = document.getElementById("subtaskList");
  if (!box) return;
  box.innerHTML = subtasksCache
    .map((s) => {
      const brief = s.body
        ? `<span class="task-subtask-brief">${esc(taskBodySnippet(s.body))}</span>`
        : "";
      const src = s.sourceRefs.length
        ? `<button class="task-subtask-src" data-sub-src="${esc(s.id)}" title="${esc(t("task.subtask.sourceJump"))}">💬 ${s.sourceRefs.length}</button>`
        : "";
      return `<div class="task-subtask ${s.done ? "done" : ""}">
        <input type="checkbox" data-subtoggle="${esc(s.id)}" ${s.done ? "checked" : ""} aria-label="${esc(s.title)}" />
        <div class="task-subtask-main">
          <div class="task-subtask-line">
            <button class="task-subtask-title task-subtask-view" data-sub-view="${esc(s.id)}" title="${esc(t("task.subtask.view"))}">${esc(s.title)}</button>
            <span class="task-subtask-assignee">${esc(nameOfFingerprint(s.assigneeFingerprint))}</span>
          </div>
          ${brief}
        </div>
        ${src}
        ${(() => {
          const r = selectedId ? roleOf(selectedId) : null;
          return r === "initiator" || r === "manager"
            ? `<button class="task-subtask-edit" data-sub-edit="${esc(s.id)}" title="${esc(t("task.action.edit"))}">✎</button>`
            : "";
        })()}
      </div>`;
    })
    .join("");
  box.querySelectorAll<HTMLInputElement>("[data-subtoggle]").forEach((el) => {
    // Intercept the raw toggle: a confirmation + note prevents accidental clicks.
    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      const sub = subtasksCache.find((x) => x.id === el.dataset.subtoggle);
      if (sub) void confirmSubtaskToggle(sub, !sub.done);
    });
  });
  box.querySelectorAll<HTMLElement>("[data-sub-edit]").forEach((el) => {
    el.addEventListener("click", () => {
      const sub = subtasksCache.find((x) => x.id === el.dataset.subEdit);
      if (sub) void openSubtaskEdit(sub).catch((e) => taskNotify(displayTaskError(e)));
    });
  });
  box.querySelectorAll<HTMLElement>("[data-sub-view]").forEach((el) => {
    el.addEventListener("click", () => {
      const sub = subtasksCache.find((x) => x.id === el.dataset.subView);
      if (sub) showSubtaskDetail(sub);
    });
  });
  box.querySelectorAll<HTMLElement>("[data-sub-src]").forEach((el) => {
    el.addEventListener("click", () => {
      const sub = subtasksCache.find((x) => x.id === el.dataset.subSrc);
      if (sub?.sourceRefs.length) void gotoSourceRef(sub.sourceRefs[0]);
    });
  });
}

/** Confirm a subtask toggle with an optional note (stored as a scoped comment). */
async function confirmSubtaskToggle(sub: Subtask, done: boolean): Promise<void> {
  if (!selectedId) return;
  const taskId = selectedId;
  openDialog({
    title: done ? t("task.subtask.confirmDone") : t("task.subtask.confirmReopen"),
    confirmLabel: done ? t("task.subtask.markDone") : t("task.subtask.markReopen"),
    bodyHtml: `<div class="task-preview-card">
      <div class="task-preview-body">${esc(sub.title)}</div>
      <label class="task-label" for="subNote">${esc(t("task.subtask.note"))}</label>
      <textarea id="subNote" rows="3" placeholder="${esc(t("task.subtask.noteHint"))}"></textarea>
    </div>`,
    onConfirm: async (root) => {
      const note = root.querySelector<HTMLTextAreaElement>("#subNote")!.value.trim();
      await invoke("v1_tasks_subtask_toggle", {
        id: sub.id,
        taskId,
        done,
        actor: myFingerprint || "local",
      });
      if (note) {
        await invoke("v1_tasks_comment_add", {
          taskId,
          author: myFingerprint || "local",
          body: `${done ? t("task.subtask.noteDone") : t("task.subtask.noteReopen")}：${note}`,
          scope: `subtask:${sub.id}`,
          parentId: null,
          sourceRefs: [],
        });
      }
      root.closest(".task-modal")?.remove();
      await loadSubtasks(taskId);
      // When the last subtask is ticked, move the whole task to review
      // automatically (like mainstream task tools). Silent: default approver,
      // no dialog. Only from in_progress, only when all subtasks are done.
      if (done) await autoSubmitForReview(taskId);
    },
  });
}

/** Auto-advance an in_progress task to review once every subtask is done. */
async function autoSubmitForReview(taskId: string): Promise<void> {
  const task = tasks.find((x) => x.id === taskId);
  if (!task || task.group !== "in_progress") return;
  if (progress[1] === 0 || progress[0] !== progress[1]) return;
  const approver = defaultApprover(taskId, task);
  if (approver) {
    await invoke("v1_tasks_set_approver", {
      id: taskId,
      approver,
      actor: myFingerprint || "local",
    }).catch(() => undefined);
  }
  await invoke("v1_tasks_update", {
    id: taskId,
    actor: myFingerprint || "local",
    input: {
      group: "review",
      status: "review",
      reason: t("task.review.autoSubmitted"),
    },
  });
  taskNotify(t("task.review.autoSubmittedNotice"));
  await refresh();
}

/** Jump to the conversation a source ref points at (snapshot stays even if deleted). */
async function gotoSourceRef(ref: SourceRef): Promise<void> {
  if (!isTauri()) return;
  const kind = ref.kind || (ref.sender === "conversation" ? "direct" : ref.sender) || "direct";
  const conversationId = ref.conversationId || ref.messageId;
  await invoke("v1_notes_goto_message", {
    kind,
    id: conversationId,
    messageId: ref.kind ? ref.messageId : "",
    name: ref.preview || "",
  }).catch(() => taskNotify(t("task.source.jumpFail")));
}

type ForwardEntryView = {
  sender_name: string;
  created_at: number;
  body: string;
  kind: string;
  file_name: string | null;
  preview?: string | null;
};

/** Show a source message's detail (content + jump), like the chat-log dialog. */
function showSourceDetail(ref: SourceRef): void {
  const kind = ref.kind || (ref.sender === "conversation" ? "direct" : ref.sender) || "direct";
  const label = ref.preview || t("task.field.sourceChat");
  const overlay = document.createElement("div");
  overlay.className = "task-modal on";
  overlay.innerHTML = `<div class="task-dialog">
    <h3>${esc(label)}</h3>
    <div class="task-source-detail">
      <div class="task-source-line"><span class="task-pill tiny">${esc(kind === "group" ? t("task.chat.group") : t("task.chat.direct"))}</span><span>${esc(t("task.source.from"))} ${esc(nameOfFingerprint(ref.sender))}</span></div>
      <div id="sourceEntries" class="forward-detail-list"><div class="task-muted">${esc(t("task.source.loading"))}</div></div>
    </div>
    <div class="task-dialog-actions">
      <button class="task-btn" data-src-close>${esc(t("task.action.cancel"))}</button>
      <button class="task-btn primary" data-src-jump>${esc(t("task.source.jump"))}</button>
    </div>
  </div>`;
  app.appendChild(overlay);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  overlay
    .querySelector<HTMLElement>("[data-src-close]")
    ?.addEventListener("click", () => overlay.remove());
  overlay.querySelector<HTMLElement>("[data-src-jump]")?.addEventListener("click", () => {
    overlay.remove();
    void gotoSourceRef(ref);
  });

  // Render a chat-log card's entries (text / image / file) when the source is a
  // forwarded conversation. Works even when the task executor is not friends
  // with the original sender — the forwarded snapshot is stored locally.
  const box = overlay.querySelector<HTMLElement>("#sourceEntries")!;
  const paintPlain = () => {
    box.innerHTML = `<div class="task-source-body">${esc(ref.preview || t("task.source.noContent"))}</div>`;
  };
  if (!isTauri()) {
    paintPlain();
    return;
  }
  void invoke<ForwardEntryView[]>("v1_forward_entries", { messageId: ref.messageId })
    .then((entries) => {
      if (!entries.length) {
        paintPlain();
        return;
      }
      box.innerHTML = "";
      for (const entry of entries) {
        const row = document.createElement("div");
        row.className = "forward-detail-entry";
        const meta = document.createElement("div");
        meta.className = "task-source-line";
        meta.textContent = `${entry.sender_name || nameOfFingerprint(ref.sender)} · ${formatTimeZh(entry.created_at)}`;
        row.append(meta);
        const isImage =
          (entry.kind === "image" ||
            (entry.preview && /\.(png|jpe?g|gif|webp|bmp)$/i.test(entry.file_name || ""))) &&
          !!entry.preview;
        if (isImage && entry.preview) {
          const img = document.createElement("img");
          img.className = "forward-detail-img";
          img.src = entry.preview;
          img.alt = entry.file_name || t("图片");
          img.addEventListener("click", () => void showImage(img.src, img.alt));
          row.append(img);
        } else if (entry.file_name) {
          const file = document.createElement("div");
          file.className = "forward-detail-file";
          file.textContent = `📎 ${entry.file_name}${entry.body ? ` · ${entry.body}` : ""}`;
          row.append(file);
        } else if (entry.body) {
          const body = document.createElement("div");
          body.className = "task-source-body";
          body.textContent = entry.body;
          row.append(body);
        }
        box.append(row);
      }
    })
    .catch(() => paintPlain());
}

/** Detail view for a subtask (readable by every member, including executors). */
function showSubtaskDetail(sub: Subtask): void {
  const sourceRows = sub.sourceRefs
    .map(
      (r, i) => `<button class="task-conv-row" data-view-source="${i}">
      <span class="task-pill tiny">${esc(r.kind === "group" ? t("task.chat.group") : t("task.chat.direct"))}</span>
      <span>${esc(r.preview || t("task.source.noContent"))}</span>
    </button>`,
    )
    .join("");
  const overlay = document.createElement("div");
  overlay.className = "task-modal on";
  overlay.innerHTML = `<div class="task-dialog">
    <h3>${esc(sub.title)}</h3>
    <div class="task-subtask-detail">
      <div class="task-source-line"><span class="task-pill">${esc(t("task.subtask.assignee"))} ${esc(nameOfFingerprint(sub.assigneeFingerprint))}</span><span class="task-pill">${sub.done ? t("task.subtask.done") : t("task.subtask.open")}</span></div>
      <div class="task-subtask-detail-body md-body">${sub.body ? taskBodyHtml(sub.body) : esc(t("task.subtask.noBody"))}</div>
      ${sub.sourceRefs.length ? `<div class="task-sub-detail-sources"><div class="task-side-label">${esc(t("task.field.sourceChat"))}</div>${sourceRows}</div>` : ""}
    </div>
    <div class="task-dialog-actions"><button class="task-btn" data-sub-detail-close>${esc(t("task.action.cancel"))}</button></div>
  </div>`;
  app.appendChild(overlay);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  overlay
    .querySelector<HTMLElement>("[data-sub-detail-close]")
    ?.addEventListener("click", () => overlay.remove());
  overlay.querySelectorAll<HTMLElement>("[data-view-source]").forEach((el) => {
    el.addEventListener("click", () => {
      const ref = sub.sourceRefs[Number(el.dataset.viewSource)];
      overlay.remove();
      if (ref) showSourceDetail(ref);
    });
  });
}

/** Shared subtask form body (title / body / assignee / source chat). */
function subtaskFormHtml(
  members: Member[],
  conversations: Array<{ id: string; kind: string; name: string; last_body: string }>,
  sub?: Subtask,
): string {
  const assigneeOptions = members
    .map(
      (m) =>
        `<option value="${esc(m.fingerprint)}" ${m.fingerprint === (sub?.assigneeFingerprint ?? myFingerprint) ? "selected" : ""}>${esc(nameOfFingerprint(m.fingerprint))} · ${esc(t(`task.role.${m.role}`))}</option>`,
    )
    .join("");
  const srcLabel = subFormSources.length
    ? subFormSources.map((r) => r.preview.slice(0, 12)).join("、")
    : t("task.field.none");
  return `<label class="task-label" for="subTitle">${esc(t("task.field.title"))}</label>
    <input id="subTitle" type="text" value="${esc(sub?.title ?? "")}" autofocus />
    <label class="task-label" for="subBody">${esc(t("task.field.body"))}</label>
    <textarea id="subBody" rows="3" hidden></textarea>
    <div id="subBodyHost"></div>
    <label class="task-label" for="subAssignee">${esc(t("task.subtask.assignee"))}</label>
    <select id="subAssignee">${assigneeOptions || `<option value="${esc(myFingerprint || "local")}">${esc(t("task.field.none"))}</option>`}</select>
    <label class="task-label">${esc(t("task.subtask.sourceChat"))}</label>
    <button type="button" class="task-pick-trigger" id="subSourcesBtn">${esc(srcLabel)}</button>`;
}

/** Read the shared subtask form into fields; source refs rebuilt from chat pick. */
function readSubtaskForm(
  root: HTMLElement,
  conversations: Array<{ id: string; kind: string; name: string; last_body: string }>,
): {
  title: string;
  body: string;
  assignee: string;
  sourceRefs: SourceRef[];
} | null {
  const title = root.querySelector<HTMLInputElement>("#subTitle")!.value.trim();
  if (!title) return null;
  const body = root.querySelector<HTMLTextAreaElement>("#subBody")!.value;
  const assignee = root.querySelector<HTMLSelectElement>("#subAssignee")!.value;
  return {
    title,
    body,
    assignee: assignee || myFingerprint || "local",
    sourceRefs: subFormSources,
  };
}

async function addSubtask(): Promise<void> {
  if (!selectedId) return;
  const taskId = selectedId;
  const [conversations] = await Promise.all([loadConversations()]);
  const members = membersCache.get(taskId) ?? [];
  subFormSources = [];
  const dialog = openDialog({
    title: t("task.subtask.add"),
    confirmLabel: t("task.action.create"),
    bodyHtml: subtaskFormHtml(members, conversations),
    onConfirm: async (root) => {
      const fields = readSubtaskForm(root, conversations);
      if (!fields) return;
      await invoke("v1_tasks_subtask_add", {
        taskId,
        ...fields,
        actor: myFingerprint || "local",
      });
      root.closest(".task-modal")?.remove();
      await loadSubtasks(taskId);
    },
  });
  wireSubSources(dialog);
}

/** Bind the source-message button inside a subtask dialog. */
function wireSubSources(dialog: HTMLElement, initialBody = ""): void {
  wireRichBody(dialog, "subBody", initialBody);
  dialog.querySelector<HTMLElement>("#subSourcesBtn")?.addEventListener("click", () => {
    pickSourceMessages(subFormSources).then((picked) => {
      subFormSources = picked;
      const btn = dialog.querySelector<HTMLElement>("#subSourcesBtn");
      if (btn) {
        btn.textContent = picked.length
          ? picked.map((r) => r.preview.slice(0, 12)).join("、")
          : t("task.field.none");
      }
    });
  });
}

async function openSubtaskEdit(sub: Subtask): Promise<void> {
  if (!selectedId) return;
  const taskId = selectedId;
  const conversations = await loadConversations();
  const members = membersCache.get(taskId) ?? [];
  subFormSources = [...sub.sourceRefs];
  const dialog = openDialog({
    title: t("task.subtask.edit"),
    confirmLabel: t("task.action.save"),
    bodyHtml: subtaskFormHtml(members, conversations, sub),
    onConfirm: async (root) => {
      const fields = readSubtaskForm(root, conversations);
      if (!fields) return;
      await invoke("v1_tasks_subtask_update", {
        id: sub.id,
        taskId,
        ...fields,
        actor: myFingerprint || "local",
      });
      root.closest(".task-modal")?.remove();
      await loadSubtasks(taskId);
    },
  });
  wireSubSources(dialog, sub.body);
}

async function loadComments(taskId: string): Promise<void> {
  if (!isTauri()) return;
  commentsCache = await invoke<Comment[]>("v1_tasks_comments", {
    taskId,
    fingerprint: myFingerprint || "local",
  });
  renderComments();
}

function renderComments(): void {
  const box = document.getElementById("commentList");
  if (!box) return;
  // Guard against an empty pink reply banner lingering after a repaint.
  if (!replyToId) {
    const stale = document.getElementById("replyBanner");
    if (stale) {
      stale.style.display = "none";
      stale.textContent = "";
    }
  }
  // Apply the visible filter. "subtask:<id>" optionally also shows whole-task
  // comments for conversational context (some chats span task + subtasks).
  let visible = commentsCache;
  if (commentFilter === "task") {
    visible = commentsCache.filter((c) => c.scope === "task" || !c.scope);
  } else if (commentFilter.startsWith("subtask:")) {
    visible = commentsCache.filter(
      (c) =>
        c.scope === commentFilter || (commentIncludeTaskScope && (c.scope === "task" || !c.scope)),
    );
  }
  // Visibility guard: executors never see comments on other people's subtasks.
  const myRole = selectedId ? roleOf(selectedId) : null;
  if (myRole === "executor") {
    const allowed = new Set(visibleCommentSubtasks().map((s) => `subtask:${s.id}`));
    visible = visible.filter((c) => !c.scope || c.scope === "task" || allowed.has(c.scope));
  }
  if (visible.length === 0) {
    box.innerHTML = `<div class="task-muted">${esc(t("task.comment.empty"))}</div>`;
    return;
  }
  box.innerHTML = visible
    .map((c) => {
      const parent = c.parentId ? commentsCache.find((x) => x.id === c.parentId) : null;
      const parentDeleted = !!parent?.deletedAt;
      const reply =
        c.parentId && c.replySender
          ? `<div class="task-reply-ref">${esc(t("task.comment.reply"))} @${esc(nameOfFingerprint(c.replySender))}：${parentDeleted ? esc(t("task.comment.deleted")) : esc(c.replyPreview ?? "")}</div>`
          : "";
      const owningTask = allTasks().find((x) => x.id === c.taskId);
      const locked = !!owningTask?.deletedAt || TERMINAL.has(owningTask?.group ?? "");
      const scopeSub =
        c.scope && c.scope !== "task"
          ? subtasksCache.find((s) => `subtask:${s.id}` === c.scope)
          : null;
      const scopeTag = scopeSub
        ? `<span class="task-pill tiny">${esc(t("task.comment.filter.subtask"))}：${esc(scopeSub.title)}</span>`
        : c.scope && c.scope !== "task"
          ? `<span class="task-pill tiny">${esc(t("task.comment.scopeSubtask"))}</span>`
          : "";
      if (c.deletedAt) {
        return `<div class="task-comment is-deleted" data-comment="${esc(c.id)}">
          <div class="task-comment-meta"><span>${esc(nameOfFingerprint(c.authorFingerprint))} ${scopeTag}</span><span class="task-comment-time">${formatTimeZh(c.deletedAt)}</span></div>
          <div class="task-comment-body">${esc(t("task.comment.deleted"))} · ${esc(nameOfFingerprint(c.deletedBy))}${c.deleteReason ? ` · ${esc(c.deleteReason)}` : ""}</div>
        </div>`;
      }
      const canDelete =
        !locked && (c.authorFingerprint === myFingerprint || myRole === "initiator");
      return `<div class="task-comment" data-comment="${esc(c.id)}">
        <div class="task-comment-meta"><span>${esc(nameOfFingerprint(c.authorFingerprint))} ${scopeTag}</span><span class="task-comment-time">${formatTimeZh(c.createdAt)}${c.editedAt ? " · " : ""}</span></div>
        ${reply}
        <div class="task-comment-body md-body">${taskBodyHtml(c.body)}</div>
        <div class="task-comment-actions">
          ${locked ? "" : `<button class="task-btn ghost task-reply-btn" data-reply="${esc(c.id)}">${esc(t("task.comment.reply"))}</button>`}
          ${canDelete ? `<button class="task-btn ghost task-reply-btn task-comment-del" data-comment-delete="${esc(c.id)}">${esc(t("task.comment.delete"))}</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
  box.querySelectorAll<HTMLElement>("[data-reply]").forEach((el) => {
    el.addEventListener("click", () => {
      replyToId = el.dataset.reply!;
      const banner = document.getElementById("replyBanner");
      if (banner) {
        const parent = commentsCache.find((c) => c.id === replyToId);
        banner.style.display = "block";
        banner.textContent = `${t("task.comment.reply")} @${parent ? nameOfFingerprint(parent.authorFingerprint) : ""}`;
      }
      document.querySelector<HTMLTextAreaElement>("#commentInput")?.focus();
    });
  });
  box.querySelectorAll<HTMLElement>("[data-comment-delete]").forEach((el) => {
    el.addEventListener("click", () => {
      const comment = commentsCache.find((c) => c.id === el.dataset.commentDelete);
      if (comment) openCommentDeleteDialog(comment);
    });
  });
}

async function sendComment(): Promise<void> {
  if (!selectedId) return;
  const input = document.querySelector<HTMLTextAreaElement>("#commentInput");
  const body = input?.value.trim() ?? "";
  if (!body) return;
  // Comment scope follows the active filter: posting inside a subtask view
  // belongs to that subtask; otherwise it is a whole-task comment.
  const scope = commentFilter.startsWith("subtask:") ? commentFilter : "task";
  await invoke("v1_tasks_comment_add", {
    taskId: selectedId,
    author: myFingerprint || "local",
    body,
    scope,
    parentId: replyToId,
    sourceRefs: [],
  });
  // Clear the composer fully — text, reply state and banner. (bug fix)
  if (input) input.value = "";
  replyToId = null;
  const banner = document.getElementById("replyBanner");
  if (banner) {
    banner.style.display = "none";
    banner.textContent = "";
  }
  await loadComments(selectedId);
}

async function loadMembers(taskId: string): Promise<void> {
  await ensureMembers(taskId);
  const box = document.getElementById("memberList");
  if (!box) return;
  const members = membersCache.get(taskId) ?? [];
  if (members.length === 0) {
    box.innerHTML = `<div class="task-muted">—</div>`;
    return;
  }
  // Keep initiator first regardless of data source ordering.
  const roleRank: Record<string, number> = { initiator: 0, manager: 1, executor: 2 };
  const sorted = [...members].sort((a, b) => (roleRank[a.role] ?? 2) - (roleRank[b.role] ?? 2));
  const shown = membersExpanded ? sorted : sorted.slice(0, 4);
  const roleBadge: Record<string, string> = {
    initiator: t("task.badge.initiator"),
    manager: t("task.badge.manager"),
  };
  const avatar = (m: Member) => {
    const name = nameOfFingerprint(m.fingerprint);
    const badge = roleBadge[m.role];
    const cls = `task-member-avatar${m.role === "initiator" ? " owner" : ""}`;
    return `<span class="${cls}" title="${esc(name)} · ${esc(t(`task.role.${m.role}`))}">${esc(name.slice(0, 2))}${badge ? `<span class="task-member-badge">${esc(badge)}</span>` : ""}</span>`;
  };
  const more =
    members.length > 4 && !membersExpanded
      ? `<button class="task-member-more" data-act="members-expand">+${members.length - 4}</button>`
      : membersExpanded && members.length > 4
        ? `<button class="task-member-more" data-act="members-collapse">−</button>`
        : "";
  // Subtask assignees (deduped, excluding those already shown as task members).
  const taskFps = new Set(members.map((m) => m.fingerprint));
  const subFps = [...new Set(subtasksCache.map((s) => s.assigneeFingerprint))].filter(
    (fp) => !taskFps.has(fp),
  );
  const subLine = subFps.length
    ? `<div class="task-subassignees"><span class="task-subassignees-label">${esc(t("task.subassignees"))}</span>${subFps
        .map(
          (fp) =>
            `<span class="task-member-avatar sm" title="${esc(nameOfFingerprint(fp))}">${esc(nameOfFingerprint(fp).slice(0, 2))}</span>`,
        )
        .join("")}</div>`
    : "";
  const canManage = roleOf(taskId) === "initiator" || roleOf(taskId) === "manager";
  box.innerHTML = `<div class="task-member-avatars">${shown.map(avatar).join("")}${more}</div>${subLine}
    ${canManage ? `<button class="task-btn tiny ghost" data-act="members-manage">${esc(t("task.member.manage"))}</button>` : ""}`;
  box.querySelector<HTMLElement>('[data-act="members-manage"]')?.addEventListener("click", () => {
    void openMemberManage(taskId).catch((e) => taskNotify(displayTaskError(e)));
  });
  box.querySelector<HTMLElement>('[data-act="members-expand"]')?.addEventListener("click", () => {
    membersExpanded = true;
    loadMembers(taskId);
  });
  box.querySelector<HTMLElement>('[data-act="members-collapse"]')?.addEventListener("click", () => {
    membersExpanded = false;
    loadMembers(taskId);
  });
}

async function openMemberPicker(): Promise<void> {
  if (!selectedId || !isTauri()) return;
  const taskId = selectedId;
  await ensureMembers(taskId);
  const existing = new Set((membersCache.get(taskId) ?? []).map((m) => m.fingerprint));
  existing.add(myFingerprint);
  const contacts = await loadContacts();
  const available = contacts.filter((c) => !existing.has(c.fingerprint));

  const overlay = document.createElement("div");
  overlay.className = "task-modal";
  overlay.id = "memberModal";
  // Reuse the exact same picker as task creation so both flows offer the
  // manager/executor role choice and render contacts identically.
  const rows = contactPickerHtml(available, new Set(), "add", true);
  overlay.innerHTML = `<div class="task-dialog task-dialog-wide">
    <h3>${esc(t("task.member.pick"))}</h3>
    <p class="task-pick-hint">${esc(t("task.member.pickHint"))}</p>
    <div class="task-pick-list">${rows}</div>
    <div class="task-dialog-actions">
      <button class="task-btn" id="memberCancel">${esc(t("task.action.cancel"))}</button>
      <button class="task-btn primary" id="memberGo" ${available.length ? "" : "disabled"}>${esc(t("task.member.add"))}</button>
    </div>
  </div>`;
  app.appendChild(overlay);
  overlay.classList.add("on");
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) overlay.remove();
  });
  overlay
    .querySelector<HTMLElement>("#memberCancel")
    ?.addEventListener("click", () => overlay.remove());
  overlay.querySelector<HTMLElement>("#memberGo")?.addEventListener("click", async () => {
    const checks = overlay.querySelectorAll<HTMLInputElement>("input[data-pick^='add-']");
    let added = 0;
    for (const check of checks) {
      if (!check.checked) continue;
      const i = Number(check.dataset.pick?.replace(/^add-/, ""));
      const roleSel = overlay.querySelector<HTMLSelectElement>(`select[data-role="add-${i}"]`);
      try {
        await invoke("v1_tasks_add_member", {
          id: taskId,
          actor: myFingerprint || "local",
          fingerprint: available[i].fingerprint,
          role: roleSel?.value ?? "executor",
          signature: null,
        });
        added += 1;
      } catch (error) {
        taskNotify(displayTaskError(error));
      }
    }
    overlay.remove();
    membersCache.delete(taskId);
    await refresh();
    if (added > 0) taskNotify(t("task.member.added", { n: added }));
  });
}

/** Manage task members: change role or remove (creator is locked). */
async function openMemberManage(taskId: string): Promise<void> {
  await ensureMembers(taskId);
  const members = membersCache.get(taskId) ?? [];
  const rows = members
    .map((m, i) => {
      const isInitiator = m.role === "initiator";
      const roleSel = isInitiator
        ? `<span class="task-pill tiny">${esc(t("task.role.initiator"))}</span>`
        : `<select data-mrole="${i}" aria-label="${esc(t("task.field.role"))}">
            ${["manager", "executor"]
              .map(
                (r) =>
                  `<option value="${r}" ${m.role === r ? "selected" : ""}>${esc(t(`task.role.${r}`))}</option>`,
              )
              .join("")}
          </select>`;
      const removeBtn = isInitiator
        ? ""
        : `<button class="task-btn tiny danger" data-mremove="${i}">${esc(t("task.member.remove"))}</button>`;
      const resendBtn =
        m.fingerprint === myFingerprint
          ? ""
          : `<button class="task-btn tiny ghost" data-mresend="${i}" title="${esc(t("task.member.resendHint"))}">${esc(t("task.member.resend"))}</button>`;
      return `<div class="task-manage-row">
        <span class="task-pick-name">${esc(nameOfFingerprint(m.fingerprint))}</span>
        ${roleSel}${resendBtn}${removeBtn}
      </div>`;
    })
    .join("");
  const overlay = document.createElement("div");
  overlay.className = "task-modal on";
  overlay.innerHTML = `<div class="task-dialog">
    <h3>${esc(t("task.member.manage"))}</h3>
    <div class="task-manage-list">${rows}</div>
    <p class="task-pick-hint">${esc(t("task.member.resendHint"))}</p>
    <div class="task-dialog-actions">
      <button class="task-btn" data-mclose>${esc(t("task.action.cancel"))}</button>
      <button class="task-btn primary" data-msave>${esc(t("task.action.confirm"))}</button>
    </div>
  </div>`;
  app.appendChild(overlay);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  overlay
    .querySelector<HTMLElement>("[data-mclose]")
    ?.addEventListener("click", () => overlay.remove());
  const removed = new Set<number>();
  overlay.querySelectorAll<HTMLElement>("[data-mremove]").forEach((el) => {
    el.addEventListener("click", () => {
      const i = Number(el.dataset.mremove);
      removed.add(i);
      el.closest(".task-manage-row")?.classList.add("marked-remove");
    });
  });
  overlay.querySelectorAll<HTMLElement>("[data-mresend]").forEach((el) => {
    el.addEventListener("click", async () => {
      const member = members[Number(el.dataset.mresend)];
      if (!member) return;
      try {
        await invoke("v1_task_resend_to", { taskId, fingerprint: member.fingerprint });
        taskNotify(t("task.member.resent"));
      } catch (error) {
        taskNotify(trError(error, t("task.member.resend")));
      }
    });
  });
  overlay.querySelector<HTMLElement>("[data-msave]")?.addEventListener("click", async () => {
    for (let i = 0; i < members.length; i++) {
      if (removed.has(i)) {
        await invoke("v1_tasks_remove_member", {
          id: taskId,
          actor: myFingerprint || "local",
          fingerprint: members[i].fingerprint,
          signature: null,
        });
        continue;
      }
      const roleSel = overlay.querySelector<HTMLSelectElement>(`select[data-mrole="${i}"]`);
      const newRole = roleSel?.value;
      if (newRole && newRole !== members[i].role) {
        await invoke("v1_tasks_add_member", {
          id: taskId,
          actor: myFingerprint || "local",
          fingerprint: members[i].fingerprint,
          role: newRole,
          signature: null,
        });
      }
    }
    overlay.remove();
    membersCache.delete(taskId);
    await refresh();
    taskNotify(t("task.member.saved"));
  });
}

async function openTask(id: string): Promise<void> {
  selectedId = id;
  // Load members BEFORE the first render: roleOf() reads membersCache, so a
  // missing cache makes an executor look like a leader and leaks management
  // buttons (add subtask / link) until a manual refresh.
  if (isTauri()) await ensureMembers(id);
  render();
  // Load per-task detail caches (subtasks, comments, members, links, events).
  // Without this, a freshly opened task shows stale/empty subtasks (bug: first
  // open never refreshed them).
  if (isTauri()) {
    void loadDetail(id).then(() => {
      // Default comment scope: executors land on their own subtask, leaders on
      // the whole task. Only apply once per task so manual switches persist.
      if (commentFilterInitFor !== id) {
        commentFilter = defaultCommentFilter();
        commentFilterInitFor = id;
        renderComments();
      }
    });
  }
}

async function exportTasks(): Promise<void> {
  if (!isTauri()) return;
  try {
    const password = await showPrompt({
      message: t("dataArchive.setPasswordTasks"),
      password: true,
    });
    if (password === null) return;
    if (password.length < 8) {
      taskNotify(t("dataArchive.passwordShort"));
      return;
    }
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      defaultPath: "qbird-tasks.qtask",
      filters: [{ name: t("dataArchive.taskBackup"), extensions: ["qtask"] }],
    });
    if (!path) return;
    const payload = await invoke<string>("v1_tasks_export");
    const fingerprint = myFingerprint || (await invoke<string>("identity_fingerprint"));
    await invoke("v1_data_archive_export", {
      password,
      path,
      kind: "tasks",
      exporter: fingerprint,
      payload,
    });
    taskNotify(t("task.export.done"));
  } catch (error) {
    taskNotify(trError(error, t("task.export.failed")));
  }
}

async function transferOwnership(): Promise<void> {
  if (!selectedId) return;
  const taskId = selectedId;
  // Pick from already-added contacts (display name), not raw fingerprints.
  const contacts = await loadContacts();
  const options = contacts
    .filter((c) => c.fingerprint !== myFingerprint)
    .map(
      (c) =>
        `<option value="${esc(c.fingerprint)}">${esc(c.displayName)}${c.username ? ` · ${esc(c.username)}` : ""}</option>`,
    )
    .join("");
  openDialog({
    title: t("task.transfer"),
    bodyHtml: `<label class="task-label" for="transferTarget">${esc(t("task.transfer.pick"))}</label>
      <select id="transferTarget">
        <option value="">${esc(t("task.field.none"))}</option>
        ${options || `<option value="" disabled>${esc(t("task.transfer.noContacts"))}</option>`}
      </select>
      <label class="task-label" for="transferManual">${esc(t("task.transfer.manual"))}</label>
      <input id="transferManual" type="text" placeholder="${esc(t("task.transfer.manualHint"))}" />`,
    onConfirm: async (root) => {
      const picked = root.querySelector<HTMLSelectElement>("#transferTarget")!.value;
      const manual = root.querySelector<HTMLInputElement>("#transferManual")!.value.trim();
      const target = manual || picked;
      if (!target) return;
      await invoke("v1_tasks_transfer", {
        id: taskId,
        currentInitiator: myFingerprint || "local",
        newInitiator: target,
      });
      root.closest(".task-modal")?.remove();
      await refresh();
    },
  });
}

/** Preview the full HTML report in-app (no download required). */
/** Fingerprint → display name map passed to the report generator. */
function reportNames(): Record<string, string> {
  const names: Record<string, string> = {};
  for (const c of contactsCache) {
    if (c.displayName) names[c.fingerprint] = c.displayName;
  }
  return names;
}

async function previewReport(): Promise<void> {
  if (!selectedId || !isTauri()) return;
  const html = await invoke<string>("v1_tasks_report_html", {
    id: selectedId,
    names: reportNames(),
  });
  const overlay = document.createElement("div");
  overlay.className = "task-modal";
  overlay.innerHTML = `<div class="task-dialog task-report-dialog">
    <h3>${esc(t("task.report.preview"))}</h3>
    <iframe class="task-report-frame" sandbox="" title="${esc(t("task.report.preview"))}"></iframe>
    <div class="task-dialog-actions">
      <button class="task-btn" data-report-close>${esc(t("task.action.cancel"))}</button>
      <button class="task-btn primary" data-report-download>${esc(t("task.report.download"))}</button>
    </div>
  </div>`;
  app.appendChild(overlay);
  overlay.classList.add("on");
  const frame = overlay.querySelector<HTMLIFrameElement>("iframe")!;
  // srcdoc set via property avoids attribute-escaping issues with the HTML body.
  frame.srcdoc = html;
  overlay
    .querySelector<HTMLElement>("[data-report-close]")
    ?.addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  overlay.querySelector<HTMLElement>("[data-report-download]")?.addEventListener("click", () => {
    overlay.remove();
    void exportReport();
  });
}

async function exportReport(): Promise<void> {
  if (!selectedId || !isTauri()) return;
  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({
    defaultPath: "task-report.html",
    filters: [
      { name: "HTML 报告（含时间线）", extensions: ["html"] },
      { name: "Markdown", extensions: ["md"] },
    ],
  });
  if (!path) return;
  const isHtml = path.toLowerCase().endsWith(".html") || path.toLowerCase().endsWith(".htm");
  if (isHtml) {
    await invoke("v1_tasks_export_report_html", {
      id: selectedId,
      path,
      names: reportNames(),
    });
  } else {
    await invoke("v1_tasks_export_report", { id: selectedId, path });
  }
  taskNotify(t("task.archive.exported"));
}

async function importTasks(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({
      filters: [{ name: t("dataArchive.taskBackup"), extensions: ["qtask"] }],
    });
    if (!path || typeof path !== "string") return;
    let payload: string;
    if (path.toLowerCase().endsWith(".qtask")) {
      const password = await showPrompt({
        message: t("dataArchive.enterPassword"),
        password: true,
      });
      if (password === null) return;
      // The backend verifies the archive's identity fingerprint against the
      // current identity and refuses a mismatch; the error reaches the user here.
      const info = await invoke<{ payload: string }>("v1_data_archive_import", {
        password,
        path,
        kind: "tasks",
      });
      payload = info.payload;
    } else {
      throw new Error(t("dataArchive.legacyRejected"));
    }
    const added = await invoke<number>("v1_tasks_import", { json: payload });
    await refresh();
    await showAlert(t("task.import.done", { n: added }));
  } catch (error) {
    await showAlert(trError(error, t("task.import.failed")));
  }
}

/** Activity timestamps in one locale-independent Chinese format. */
function formatTimeZh(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Format an epoch date the same way in every locale: 2026年12月25日. */
function formatDueZh(epochSec: number | null): string {
  if (epochSec == null) return "";
  const d = new Date(epochSec * 1000);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** End-of-day epoch for today / tomorrow / one week from now. */
function duePreset(kind: "today" | "tomorrow" | "nextweek"): number {
  const d = new Date();
  d.setHours(23, 59, 0, 0);
  if (kind === "tomorrow") d.setDate(d.getDate() + 1);
  if (kind === "nextweek") d.setDate(d.getDate() + 7);
  return Math.floor(d.getTime() / 1000);
}

async function openCreate(): Promise<void> {
  const [contacts, conversations] = await Promise.all([loadContacts(), loadConversations()]);
  const newTaskId = "create";
  // Same picker as "add member" so creating a task and adding a later member
  // behave identically: both let the user choose manager vs executor.
  const contactRows = contactPickerHtml(contacts, new Set(), newTaskId, true);
  const taskOptions = tasks
    .map((t) => `<option value="${esc(t.id)}">${esc(t.title)}</option>`)
    .join("");
  const chatOptions = conversationOptions(conversations);
  void chatOptions;

  let readDue: () => number | null = () => null;
  let chosenSources: SourceRef[] = [];
  let chosenChatLabel = t("task.field.none");
  const dialog = openDialog({
    title: t("task.new"),
    confirmLabel: t("task.action.create"),
    bodyHtml: `<label class="task-label" for="newTitle">${esc(t("task.field.title"))}</label>
      <input id="newTitle" type="text" autofocus />
      <label class="task-label" for="newBody">${esc(t("task.field.body"))}</label>
      <textarea id="newBody" rows="3" hidden></textarea>
      <div id="newBodyHost"></div>
      ${dueFieldHtml(null)}
      <label class="task-label" for="newDueRemind">${esc(t("task.dueRemind"))}</label>
      <select id="newDueRemind">
        <option value="none">${esc(t("task.dueRemind.none"))}</option>
        <option value="86400">${esc(t("task.dueRemind.1d"))}</option>
        <option value="7200">${esc(t("task.dueRemind.2h"))}</option>
      </select>
      <label class="task-label">${esc(t("task.field.executor"))}</label>
      <div class="task-pick-list compact">${contactRows}</div>
      <label class="task-label" for="newRelated">${esc(t("task.field.relatedTask"))}</label>
      <select id="newRelated"><option value="">${esc(t("task.field.none"))}</option>${taskOptions}</select>
      <label class="task-label">${esc(t("task.field.sourceChat"))}</label>
      <button type="button" class="task-pick-trigger" id="newChatBtn">${esc(chosenChatLabel)}</button>`,
    onConfirm: async (root) => {
      const title = root.querySelector<HTMLInputElement>("#newTitle")!.value.trim();
      if (!title) return;
      const body = root.querySelector<HTMLTextAreaElement>("#newBody")!.value;
      const dueAt = readDue();
      const remindOffset = root.querySelector<HTMLSelectElement>("#newDueRemind")!.value;
      const dueReminders =
        dueAt && remindOffset !== "none"
          ? [{ offsetSec: -Number(remindOffset), remindTo: [], channel: "card" }]
          : [];
      // Selected members, honouring the per-contact role dropdown (manager or
      // executor) — the same control used by the "add member" dialog.
      const members = contacts
        .map((c, i) => {
          if (!root.querySelector<HTMLInputElement>(`input[data-pick="create-${i}"]`)?.checked) {
            return null;
          }
          const roleSel = root.querySelector<HTMLSelectElement>(`select[data-role="create-${i}"]`);
          return { fingerprint: c.fingerprint, role: roleSel?.value ?? "executor" };
        })
        .filter((m): m is { fingerprint: string; role: string } => m !== null);
      const sourceRefs = chosenSources;
      const created = await invoke<{ id: string }>("v1_tasks_create", {
        input: {
          title,
          body,
          ownerFingerprint: myFingerprint || "local",
          dueAt,
          dueReminders,
          sourceRefs,
          members,
        },
      });
      // Link to the chosen related task (if any).
      const related = root.querySelector<HTMLSelectElement>("#newRelated")!.value;
      if (related) {
        await invoke("v1_tasks_link_add", {
          taskId: related,
          relatedTaskId: created.id,
          kind: "related",
        });
      }
      root.closest(".task-modal")?.remove();
      await refresh();
      // Jump straight to the freshly created task so the user lands on what
      // they just made instead of staying on the previous selection.
      await openTask(created.id);
    },
  });

  readDue = wireDueField(dialog, null);
  wireRichBody(dialog, "newBody", "");
  dialog.querySelector<HTMLElement>("#newChatBtn")?.addEventListener("click", () => {
    pickSourceMessages(chosenSources).then((picked) => {
      chosenSources = picked;
      chosenChatLabel = picked.length
        ? picked.map((r) => r.preview.slice(0, 12)).join("、")
        : t("task.field.none");
      const btn = dialog.querySelector<HTMLElement>("#newChatBtn");
      if (btn) btn.textContent = chosenChatLabel;
    });
  });
}

/** Edit an existing task's title / body / due date. */
async function openEdit(): Promise<void> {
  if (!selectedId) return;
  const task = tasks.find((x) => x.id === selectedId);
  if (!task) return;
  const taskId = selectedId;
  let readDue: () => number | null = () => null;
  let editSources: SourceRef[] = [...task.sourceRefs];
  let editSourcesLabel = editSources.length
    ? editSources.map((r) => r.preview.slice(0, 12)).join("、")
    : t("task.field.none");
  const dialog = openDialog({
    title: t("task.action.edit"),
    confirmLabel: t("task.action.save"),
    bodyHtml: `<label class="task-label" for="editTitle">${esc(t("task.field.title"))}</label>
      <input id="editTitle" type="text" value="${esc(task.title)}" autofocus />
      <label class="task-label" for="editBody">${esc(t("task.field.body"))}</label>
      <textarea id="editBody" rows="4" hidden></textarea>
      <div id="editBodyHost"></div>
      ${dueFieldHtml(task.dueAt)}
      <label class="task-label">${esc(t("task.field.sourceChat"))}</label>
      <button type="button" class="task-pick-trigger" id="editSourcesBtn">${esc(editSourcesLabel)}</button>`,
    onConfirm: async (root) => {
      const title = root.querySelector<HTMLInputElement>("#editTitle")!.value.trim();
      if (!title) return;
      const body = root.querySelector<HTMLTextAreaElement>("#editBody")!.value;
      const dueAt = readDue();
      await invoke("v1_tasks_update", {
        id: taskId,
        actor: myFingerprint || "local",
        input: {
          title,
          body,
          dueAt,
          clearDueAt: dueAt == null,
          reason: "edit",
          sourceRefs: editSources,
        },
      });
      root.closest(".task-modal")?.remove();
      await refresh();
    },
  });
  readDue = wireDueField(dialog, task.dueAt);
  wireRichBody(dialog, "editBody", task.body);
  dialog.querySelector<HTMLElement>("#editSourcesBtn")?.addEventListener("click", () => {
    pickSourceMessages(editSources).then((picked) => {
      editSources = picked;
      editSourcesLabel = picked.length
        ? picked.map((r) => r.preview.slice(0, 12)).join("、")
        : t("task.field.none");
      const btn = dialog.querySelector<HTMLElement>("#editSourcesBtn");
      if (btn) btn.textContent = editSourcesLabel;
    });
  });
}

/** Load conversations for the "source chat" picker (id/kind/name/last_body). */
async function loadConversations(): Promise<
  Array<{ id: string; kind: string; name: string; last_body: string }>
> {
  if (!isTauri()) return conversationsCache;
  // Conversation rows carry no name: resolve direct peers via contacts and
  // groups via the group list (same approach as the forward flow).
  const [rows, contacts, groups] = await Promise.all([
    invoke<Array<{ id: string; kind: string; last_body: string }>>("v1_list_conversations").catch(
      () => [] as Array<{ id: string; kind: string; last_body: string }>,
    ),
    invoke<Array<{ fingerprint: string; display_name: string; remark: string | null }>>(
      "v1_list_contacts",
    ).catch(
      () => [] as Array<{ fingerprint: string; display_name: string; remark: string | null }>,
    ),
    invoke<Array<{ id: string; name: string }>>("v1_list_groups").catch(
      () => [] as Array<{ id: string; name: string }>,
    ),
  ]);
  const directNames = new Map(contacts.map((c) => [c.fingerprint, c.remark || c.display_name]));
  const groupNames = new Map(groups.map((g) => [g.id, g.name]));
  conversationsCache = rows
    .filter((c) => c.kind === "direct" || c.kind === "group")
    .map((c) => ({
      id: c.id,
      kind: c.kind,
      last_body: c.last_body,
      name:
        (c.kind === "group" ? groupNames.get(c.id) : directNames.get(c.id)) ||
        c.last_body ||
        c.id.slice(0, 8),
    }));
  return conversationsCache;
}

/** Synchronous view of the cache for pickers already opened after preload. */
function loadConversationsCache(): Array<{
  id: string;
  kind: string;
  name: string;
  last_body: string;
}> {
  return conversationsCache;
}

/** Options HTML for a conversation picker; value=id, label=kind · name/preview. */
function conversationOptions(
  conversations: Array<{ id: string; kind: string; name: string; last_body: string }>,
): string {
  return conversations
    .filter((c) => c.kind !== "self")
    .map((c) => {
      const label = c.name || c.last_body.trim().slice(0, 24) || c.id.slice(0, 8);
      const kind = c.kind === "group" ? t("task.chat.group") : t("task.chat.direct");
      return `<option value="${esc(c.id)}" data-name="${esc(c.name || label)}" data-kind="${esc(c.kind)}">${esc(String(kind))} · ${esc(label)}</option>`;
    })
    .join("");
}

/** Conversation picker (转发-style): pick any conversation, not only recent. */
/** Source-conversation picker (转发-style): grouped + multi-select. */
/** Read recent messages of one conversation for source selection. */
async function fetchConvMessages(conv: {
  id: string;
  kind: string;
}): Promise<Array<{ id: string; body: string; sender: string; ts: number }>> {
  if (!isTauri()) return [];
  try {
    if (conv.kind === "group") {
      const rows = await invoke<
        Array<{ id: string; body: string; sender_fingerprint?: string; created_at: number }>
      >("v1_list_group", { groupId: conv.id, limit: 40, before: null });
      return rows.map((m) => ({
        id: m.id,
        body: m.body,
        sender: m.sender_fingerprint || "",
        ts: m.created_at,
      }));
    }
    const rows = await invoke<
      Array<{ id: string; body: string; direction: string; created_at: number }>
    >("v1_list_messages", { peer: conv.id, limit: 40, offset: 0 });
    return rows.map((m) => ({
      id: m.id,
      body: m.body,
      sender: m.direction === "in" ? conv.id : myFingerprint,
      ts: m.created_at,
    }));
  } catch {
    return [];
  }
}

/** Two-step source picker: pick a friend/group, then tick concrete messages. */
function pickSourceMessages(current: SourceRef[]): Promise<SourceRef[]> {
  const list = loadConversationsCache().filter((c) => c.kind !== "self");
  const picked = new Map<string, SourceRef>();
  current.filter((r) => r.kind).forEach((r) => picked.set(r.messageId, r));

  const overlay = document.createElement("div");
  overlay.className = "task-modal on";
  const convRows = (kind: string, title: string) => {
    const rows = list
      .filter((c) => c.kind === kind)
      .map(
        (
          c,
        ) => `<button class="task-conv-row" data-pick-conv="${esc(c.id)}" data-kind="${esc(c.kind)}">
        <span class="task-pill tiny">${esc(kind === "group" ? t("task.chat.group") : t("task.chat.direct"))}</span>
        <span>${esc(c.name || c.id.slice(0, 8))}</span><span class="task-chevron">›</span>
      </button>`,
      )
      .join("");
    return rows
      ? `<div class="task-conv-group"><div class="task-conv-group-title">${esc(title)}</div>${rows}</div>`
      : "";
  };
  const paintList = () => {
    const box = overlay.querySelector<HTMLElement>("#sourceConvList")!;
    box.innerHTML =
      convRows("direct", t("task.chat.direct")) +
      convRows("group", t("task.chat.group")) +
      (list.length ? "" : `<div class="task-muted">${esc(t("task.conversation.none"))}</div>`);
    box.querySelectorAll<HTMLElement>("[data-pick-conv]").forEach((el) => {
      el.addEventListener("click", () => void openMessages(el.dataset.pickConv!, el.dataset.kind!));
    });
  };
  const openMessages = async (id: string, kind: string) => {
    const conv = list.find((c) => c.id === id);
    const label = conv?.name || id.slice(0, 8);
    const msgs = await fetchConvMessages({ id, kind });
    const box = overlay.querySelector<HTMLElement>("#sourceConvList")!;
    box.innerHTML = `<div class="task-source-step">
      <button class="task-btn tiny ghost" data-back-conv>‹ ${esc(t("task.source.back"))}</button>
      <strong>${esc(label)}</strong>
      <div class="task-msg-list">
        ${
          msgs
            .map((m) => {
              const ref = picked.get(m.id);
              return `<label class="task-msg-row ${ref ? "on" : ""}">
              <input type="checkbox" data-msg="${esc(m.id)}" ${ref ? "checked" : ""} />
              <span class="task-msg-body">${esc(m.body.trim().slice(0, 60) || t("task.source.noContent"))}</span>
            </label>`;
            })
            .join("") || `<div class="task-muted">${esc(t("task.source.noMessages"))}</div>`
        }
      </div>
    </div>`;
    box.querySelector<HTMLElement>("[data-back-conv]")?.addEventListener("click", paintList);
    box.querySelectorAll<HTMLInputElement>("[data-msg]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const msg = msgs.find((m) => m.id === cb.dataset.msg)!;
        const row = cb.closest<HTMLElement>(".task-msg-row")!;
        row.classList.toggle("on", cb.checked);
        if (cb.checked) {
          picked.set(msg.id, {
            messageId: msg.id,
            sender: msg.sender || id,
            ts: msg.ts,
            preview: msg.body.trim().slice(0, 120),
            kind,
            conversationId: id,
          });
        } else {
          picked.delete(msg.id);
        }
      });
    });
  };
  overlay.innerHTML = `<div class="task-dialog">
    <h3>${esc(t("task.field.sourceChat"))}</h3>
    <div id="sourceConvList" class="task-conv-list"></div>
    <div class="task-dialog-actions">
      <button class="task-btn" data-conv-close>${esc(t("task.action.cancel"))}</button>
      <button class="task-btn primary" data-conv-ok>${esc(t("task.action.confirm"))}</button>
    </div>
  </div>`;
  app.appendChild(overlay);
  paintList();
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  return new Promise((resolve) => {
    const close = () => {
      overlay.remove();
      resolve([...picked.values()]);
    };
    overlay.querySelector<HTMLElement>("[data-conv-close]")?.addEventListener("click", close);
    overlay.querySelector<HTMLElement>("[data-conv-ok]")?.addEventListener("click", close);
  });
}

/** Who should approve by default: creator if no subtasks, else the subtask creator. */
function defaultApprover(taskId: string, task: Task): string {
  if (subtasksCache.length === 0) return task.ownerFingerprint;
  // Prefer the actor who created the first subtask (from the event history).
  const evt = [...eventsCache]
    .sort((a, b) => a.createdAt - b.createdAt)
    .find((e) => e.op === "subtask_add");
  if (evt?.actorFingerprint) return evt.actorFingerprint;
  return subtasksCache[0]?.assigneeFingerprint || task.ownerFingerprint;
}

/** Submit for review: require all subtasks done, then pick an approver. */
async function submitForReview(): Promise<void> {
  if (!selectedId) return;
  const taskId = selectedId;
  const task = tasks.find((x) => x.id === taskId);
  if (!task) return;
  if (progress[1] > 0 && progress[0] < progress[1]) {
    taskNotify(
      t("task.review.subtasksPending", {
        pending: progress[1] - progress[0],
        done: progress[0],
        total: progress[1],
      }),
    );
    return;
  }
  const contacts = await loadContacts();
  const approver = defaultApprover(taskId, task);
  const nameOf = (fp: string) =>
    contacts.find((c) => c.fingerprint === fp)?.displayName || fp.slice(0, 8);
  const approverOptions = contacts
    .filter((c) => c.fingerprint !== myFingerprint)
    .map(
      (c) =>
        `<option value="${esc(c.fingerprint)}" ${c.fingerprint === approver ? "selected" : ""}>${esc(c.displayName)}</option>`,
    )
    .join("");
  const dialog = openDialog({
    title: t("task.review.submitTitle"),
    confirmLabel: t("task.action.submitReview"),
    bodyHtml: `<label class="task-label" for="reviewApprover">${esc(t("task.review.approver"))}</label>
      <select id="reviewApprover">
        <option value="${esc(approver)}" selected>${esc(nameOf(approver))} · ${esc(t("task.review.default"))}</option>
        ${approverOptions}
      </select>
      <p class="task-pick-hint">${esc(t("task.review.approverHint"))}</p>
      <label class="task-label" for="reviewNote">${esc(t("task.review.note"))}</label>
      <textarea id="reviewNote" rows="2" placeholder="${esc(t("task.review.noteHint"))}"></textarea>`,
    onConfirm: async (root) => {
      const chosen = root.querySelector<HTMLSelectElement>("#reviewApprover")!.value || approver;
      const note = root.querySelector<HTMLTextAreaElement>("#reviewNote")!.value.trim();
      await invoke("v1_tasks_set_approver", {
        id: taskId,
        approver: chosen,
        actor: myFingerprint || "local",
      });
      await invoke("v1_tasks_update", {
        id: taskId,
        actor: myFingerprint || "local",
        input: { group: "review", status: "review", reason: note || t("task.review.submitted") },
      });
      dialog.remove();
      await refresh();
    },
  });
}

/** Approve / reject dialog: dropdown choice + optional reason + optional approver reassignment. */
async function openApprove(): Promise<void> {
  if (!selectedId) return;
  const taskId = selectedId;
  const task = tasks.find((x) => x.id === taskId);
  if (!task) return;
  const contacts = await loadContacts();
  const nameOf = (fp: string) =>
    contacts.find((c) => c.fingerprint === fp)?.displayName ||
    fp.slice(0, 8) ||
    t("task.field.none");
  const approverOptions = contacts
    .map(
      (c) =>
        `<option value="${esc(c.fingerprint)}" ${c.fingerprint === task.approver ? "selected" : ""}>${esc(c.displayName)}</option>`,
    )
    .join("");
  openDialog({
    title: t("task.review.approveTitle"),
    confirmLabel: t("task.action.confirm"),
    bodyHtml: `<label class="task-label" for="approvalDecision">${esc(t("task.review.decision"))}</label>
      <select id="approvalDecision">
        <option value="approve">${esc(t("task.review.agree"))}</option>
        <option value="reject">${esc(t("task.review.reject"))}</option>
      </select>
      <p class="task-pick-hint" id="approvalHint">${esc(t("task.review.approveHint"))}</p>
      <label class="task-label" for="approvalReason">${esc(t("task.review.reason"))}</label>
      <textarea id="approvalReason" rows="2" placeholder="${esc(t("task.review.reasonHint"))}"></textarea>
      ${
        task.approver
          ? `<label class="task-label" for="approvalApprover">${esc(t("task.review.nextApprover"))}</label>
      <select id="approvalApprover"><option value="">${esc(t("task.field.none"))}</option>${approverOptions}</select>`
          : ""
      }`,
    onConfirm: async (root) => {
      const decision = root.querySelector<HTMLSelectElement>("#approvalDecision")!.value;
      const reason = root.querySelector<HTMLTextAreaElement>("#approvalReason")!.value.trim();
      const nextApprover = root.querySelector<HTMLSelectElement>("#approvalApprover")?.value;
      if (nextApprover) {
        await invoke("v1_tasks_set_approver", {
          id: taskId,
          approver: nextApprover,
          actor: myFingerprint || "local",
        });
      }
      await invoke("v1_tasks_update", {
        id: taskId,
        actor: myFingerprint || "local",
        input: {
          group: decision === "approve" ? "done" : "in_progress",
          status: decision,
          reason:
            reason ||
            (decision === "approve" ? t("task.review.approved") : t("task.review.rejected")),
        },
      });
      root.closest(".task-modal")?.remove();
      await refresh();
    },
  });
}

/** Initiator-only soft delete. The reason is always recorded for the audit log. */
function openTaskDeleteDialog(task: Task): void {
  openDialog({
    title: t("task.action.delete"),
    confirmLabel: t("task.action.delete"),
    bodyHtml: `<p class="task-pick-hint">${esc(t("task.delete.hint"))}</p>
      <label class="task-label" for="deleteReason">${esc(t("task.delete.reason"))}</label>
      <textarea id="deleteReason" rows="3" placeholder="${esc(t("task.delete.reasonHint"))}"></textarea>`,
    onConfirm: async (root) => {
      const reason = root.querySelector<HTMLTextAreaElement>("#deleteReason")!.value.trim();
      if (!reason) {
        root.querySelector<HTMLTextAreaElement>("#deleteReason")?.focus();
        return;
      }
      try {
        await invoke("v1_tasks_delete", {
          id: task.id,
          actor: myFingerprint || "local",
          reason,
        });
        root.closest(".task-modal")?.remove();
        selectedId = null;
        await refresh();
        taskNotify(t("task.toast.deleted"));
      } catch (error) {
        taskNotify(displayTaskError(error));
      }
    },
  });
}

/** Restore a tombstoned task from the "已删除" filter. */
async function restoreTask(task: Task): Promise<void> {
  try {
    await invoke("v1_tasks_restore", { id: task.id, actor: myFingerprint || "local" });
    selectedId = null;
    showDeleted = false;
    await refresh();
    taskNotify(t("task.toast.restored"));
  } catch (error) {
    taskNotify(displayTaskError(error));
  }
}

/** Author (or initiator) tombstones a comment; every replica shows "已删除". */
function openCommentDeleteDialog(comment: Comment): void {
  const other = comment.authorFingerprint !== myFingerprint;
  openDialog({
    title: t("task.comment.delete"),
    confirmLabel: t("task.comment.delete"),
    bodyHtml: `<p class="task-pick-hint">${esc(t("task.comment.deleteHint"))}</p>
      <label class="task-label" for="commentDeleteReason">${esc(t("task.comment.deleteReason"))}</label>
      <textarea id="commentDeleteReason" rows="2" placeholder="${esc(t("task.comment.deleteReasonHint"))}"></textarea>`,
    onConfirm: async (root) => {
      const reason = root.querySelector<HTMLTextAreaElement>("#commentDeleteReason")!.value.trim();
      if (other && !reason) {
        root.querySelector<HTMLTextAreaElement>("#commentDeleteReason")?.focus();
        return;
      }
      try {
        await invoke("v1_tasks_comment_delete", {
          id: comment.id,
          actor: myFingerprint || "local",
          reason,
        });
        root.closest(".task-modal")?.remove();
        if (selectedId) await loadComments(selectedId);
        taskNotify(t("task.toast.commentDeleted"));
      } catch (error) {
        taskNotify(displayTaskError(error));
      }
    },
  });
}

function showConfirm(to: string, op: string): void {
  if (!selectedId) return;
  pendingChange = { id: selectedId, to, op };
  const modal = document.getElementById("confirmModal")!;
  const from = tasks.find((x) => x.id === selectedId)?.group ?? "";
  const claiming = op === "advance";
  modal.querySelector<HTMLElement>("#confirmFlow")!.textContent =
    `${groupLabel(from)} → ${groupLabel(to)}`;
  const title = modal.querySelector<HTMLElement>("#confirmTitle");
  if (title) title.textContent = claiming ? t("task.confirm.claimTitle") : t("task.confirm.title");
  const label = modal.querySelector<HTMLElement>("#confirmReasonLabel");
  if (label)
    label.textContent = claiming ? t("task.confirm.claimReason") : t("task.confirm.reason");
  const input = modal.querySelector<HTMLTextAreaElement>("#confirmReason")!;
  input.value = "";
  input.placeholder = claiming ? t("task.confirm.claimHint") : t("task.confirm.reasonHint");
  modal.classList.add("on");
  modal.setAttribute("aria-hidden", "false");
  setTimeout(() => input.focus(), 0);
}

function hideConfirm(): void {
  pendingChange = null;
  const modal = document.getElementById("confirmModal");
  modal?.classList.remove("on");
  modal?.setAttribute("aria-hidden", "true");
}

async function confirmChange(): Promise<void> {
  if (!pendingChange) return;
  let reason = document.querySelector<HTMLTextAreaElement>("#confirmReason")?.value.trim() ?? "";
  const { id, to, op } = pendingChange;
  // Starting/claiming a task (todo → in_progress) needs no reason; other
  // transitions keep a reason so the activity log stays meaningful.
  if (!reason && op !== "advance") {
    document.querySelector<HTMLTextAreaElement>("#confirmReason")?.focus();
    return;
  }
  if (!reason) reason = t("task.confirm.autoReason");
  // Status changes reuse the update command with group + status + reason; the
  // backend appends a TASK_EVENT carrying the reason for the activity log.
  await invoke("v1_tasks_update", {
    id,
    actor: myFingerprint || "local",
    input: { group: to, status: op, reason },
  });
  hideConfirm();
  await refresh();
}

export async function runTaskCenter(): Promise<void> {
  // One delegated handler for inline images in task bodies, comments and
  // subtask details (all rendered as markdown).
  app.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target?.classList?.contains("md-inline-image")) {
      const img = target as HTMLImageElement;
      void showImage(img.src, img.alt);
    }
  });
  await loadIdentity();
  // Deep link: tasks.html?id=<id> on first open should land straight on the
  // task detail editor, not the task list (mirrors runNotesWindow's ?id=).
  const initialId = new URLSearchParams(window.location.search).get("id");
  if (initialId) selectedId = initialId;
  await refresh();
  // Ensure members are loaded before the first paint so role-based actions
  // (edit/approve/manage) are correct when we jump straight to a detail.
  if (selectedId && isTauri()) {
    await ensureMembers(selectedId);
    render();
  }
  if (!isTauri()) return;
  await listen<{ id: string }>("qbird://tasks-select", (event) => {
    selectedId = event.payload.id;
    // Ensure members are loaded before rendering so executor permissions are
    // correct on the very first paint (no leaked manager buttons).
    void (async () => {
      if (isTauri()) await ensureMembers(selectedId);
      await refresh();
    })();
  });
  // Any task mutation (local or from a peer) refreshes open task centers.
  // Skip while a dialog is open so in-progress editing is not lost.
  // `refresh()` only re-lists tasks; comments are fetched and cached separately,
  // so a remote comment alone would never repaint — explicitly reload the
  // detail data for the selected task as well.
  const onTaskChanged = () => {
    if (document.querySelector(".task-modal.on")) return;
    void refresh();
    if (selectedId) {
      void loadComments(selectedId);
      void loadEvents(selectedId);
      void loadLinks(selectedId);
    }
  };
  await listen("qbird://tasks-changed", onTaskChanged);

  // Inline mode: this page is loaded in an <iframe> of the main window. Tauri
  // dispatches `emit` events only to the window's top-level document, so the
  // `listen` above never fires here (it does in the standalone window). The
  // main window listens for the same event and forwards it with postMessage.
  window.addEventListener("message", (event) => {
    const kind = (event.data as { type?: string; id?: string } | null)?.type;
    if (kind === "qbird:tasks-changed") onTaskChanged();
    if (kind === "qbird:tasks-select" && typeof event.data.id === "string") {
      const targetId: string = event.data.id;
      selectedId = targetId;
      void (async () => {
        if (isTauri()) await ensureMembers(targetId);
        await refresh();
      })();
    }
  });
}
