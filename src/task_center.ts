/// Standalone collaborative task center (tasks.html).
///
/// All state lives in the backend TaskStore. This window renders the board,
/// the create form and task detail; writes go through v1_tasks_* commands that
/// append an event for every change. Permission rules (who may advance /
/// regress / complete) are mirrored from the PRD; the backend records events.

import "./style.css";
import "./task.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "./i18n";

type Role = "initiator" | "manager" | "executor";
type Task = {
  id: string;
  title: string;
  body: string;
  group: string;
  ownerFingerprint: string;
  status: string;
  dueAt: number | null;
  sourceRefs: unknown[];
  lamport: number;
  createdAt: number;
  updatedAt: number;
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
  editedAt: number | null;
  createdAt: number;
};

const GROUPS = ["todo", "in_progress", "review", "done", "terminated"] as const;
const TERMINAL = new Set<string>(["done", "terminated"]);

const app = document.getElementById("app") as HTMLElement;
let tasks: Task[] = [];
let selectedId: string | null = null;
let myFingerprint = "";
let membersCache = new Map<string, Member[]>();
let pendingChange: { id: string; to: string; op: string } | null = null;
let commentsCache: Comment[] = [];
let replyToId: string | null = null;
type Subtask = {
  id: string;
  parentTaskId: string;
  title: string;
  assigneeFingerprint: string;
  done: boolean;
  doneAt: number | null;
  sortOrder: number;
};
let subtasksCache: Subtask[] = [];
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
}

async function refresh(): Promise<void> {
  if (!isTauri()) return;
  tasks = await invoke<Task[]>("v1_tasks_list");
  render();
}

function roleOf(taskId: string): Role | null {
  const members = membersCache.get(taskId) ?? [];
  const me = members.find((m) => m.fingerprint === myFingerprint);
  if (me) return me.role as Role;
  if (tasks.find((x) => x.id === taskId)?.ownerFingerprint === myFingerprint) return "initiator";
  return null;
}

async function ensureMembers(taskId: string): Promise<void> {
  if (membersCache.has(taskId)) return;
  if (!isTauri()) return;
  membersCache.set(taskId, await invoke<Member[]>("v1_tasks_members", { id: taskId }));
}

function render(): void {
  const detail = selectedId ? tasks.find((x) => x.id === selectedId) : null;
  app.innerHTML = `
    <div class="task-shell">
      <header class="task-top">
        <div class="task-brand"><span class="task-dot"></span>${esc(t("task.title"))}</div>
        <div class="task-top-actions">
          <button class="task-btn" data-act="export">${esc(t("task.export"))}</button>
          <button class="task-btn" data-act="import">${esc(t("task.import"))}</button>
          <button class="task-btn primary" data-act="new">＋ ${esc(t("task.new"))}</button>
        </div>
      </header>
      <div class="task-body">
        ${detail ? renderDetail(detail) : renderBoard()}
      </div>
      <div class="task-modal" id="confirmModal" aria-hidden="true">
        <div class="task-dialog">
          <h3>${esc(t("task.confirm.title"))}</h3>
          <p id="confirmFlow" class="task-flow"></p>
          <label class="task-label" for="confirmReason">${esc(t("task.confirm.reason"))}</label>
          <textarea id="confirmReason" rows="3" placeholder="${esc(t("task.confirm.reasonHint"))}"></textarea>
          <div class="task-dialog-actions">
            <button class="task-btn" data-act="cancel-change">${esc(t("task.action.cancel"))}</button>
            <button class="task-btn primary" data-act="confirm-change">${esc(t("task.action.confirm"))}</button>
          </div>
        </div>
      </div>
    </div>`;
  wire();
}

function renderBoard(): string {
  if (tasks.length === 0) return `<div class="task-empty">${esc(t("task.empty"))}</div>`;
  return `<div class="task-board">${GROUPS.map((g) => {
    const items = tasks.filter((x) => x.group === g);
    return `<section class="task-col" data-group="${g}">
      <div class="task-col-head"><span>${esc(groupLabel(g))}</span><span class="task-count">${items.length}</span></div>
      <div class="task-col-body">
        ${items
          .map(
            (x) => `<article class="task-card" data-open="${esc(x.id)}" tabindex="0">
          <div class="task-card-title">${esc(x.title)}</div>
          <div class="task-card-meta">${x.dueAt ? `<span class="task-pill">${esc(t("task.field.due"))} ${new Date(x.dueAt * 1000).toLocaleDateString()}</span>` : ""}</div>
        </article>`,
          )
          .join("")}
      </div>
    </section>`;
  }).join("")}</div>`;
}

function renderDetail(task: Task): string {
  const role = roleOf(task.id);
  const locked = TERMINAL.has(task.group);
  const canAdvance = !locked && role !== "executor" && role !== null;
  const canRegress = !locked && role === "initiator";
  const canFinish = !locked && role === "initiator";
  const currentIndex = GROUPS.indexOf(task.group as (typeof GROUPS)[number]);
  const nextGroup = GROUPS[Math.min(currentIndex + 1, GROUPS.length - 1)];
  const prevGroup = GROUPS[Math.max(currentIndex - 1, 0)];

  return `<div class="task-detail">
    <div class="task-detail-head">
      <button class="task-btn ghost" data-act="back">‹ ${esc(t("task.all"))}</button>
      <div class="task-detail-actions">
        ${canAdvance && currentIndex < 3 ? `<button class="task-btn" data-act="advance" data-to="${nextGroup}" data-op="advance">${esc(t("task.action.advance"))}</button>` : ""}
        ${canRegress && currentIndex > 0 ? `<button class="task-btn" data-act="advance" data-to="${prevGroup}" data-op="regress">${esc(t("task.action.regress"))}</button>` : ""}
        ${canFinish && task.group !== "done" && task.group !== "terminated" ? `<button class="task-btn" data-act="advance" data-to="done" data-op="done">${esc(t("task.action.done"))}</button>` : ""}
        ${canFinish && !TERMINAL.has(task.group) ? `<button class="task-btn danger" data-act="advance" data-to="terminated" data-op="terminate">${esc(t("task.action.terminate"))}</button>` : ""}
        ${role === "initiator" && locked ? `<button class="task-btn" data-act="advance" data-to="todo" data-op="restart">${esc(t("task.action.restart"))}</button>` : ""}
        ${locked ? `<button class="task-btn" data-act="archive-export">${esc(t("task.archive.export"))}</button>` : ""}
        ${role === "initiator" ? `<button class="task-btn" data-act="transfer">${esc(t("task.transfer"))}</button>` : ""}
      </div>
    </div>
    ${locked ? `<div class="task-lock">${esc(t("task.locked"))}</div>` : ""}
    <div class="task-detail-grid">
      <div class="task-detail-main">
        <div class="task-detail-group">${esc(groupLabel(task.group))} · ${esc(role ? t(`task.role.${role}`) : "")}${task.dueAt ? `<span class="task-pill ${overdueDays(task.dueAt) > 0 && !TERMINAL.has(task.group) ? "overdue" : ""}">${esc(t("task.field.due"))} ${new Date(task.dueAt * 1000).toLocaleDateString()}${overdueDays(task.dueAt) > 0 && !TERMINAL.has(task.group) ? ` · ${esc(t("task.overdue", { n: overdueDays(task.dueAt) }))}` : ""}</span>` : ""}</div>
        <h2 class="task-detail-title">${esc(task.title)}</h2>
        <div class="task-detail-body">${esc(task.body)}</div>
      </div>
      <aside class="task-detail-side">
        <div class="task-side-label">${esc(t("task.field.members"))}</div>
        <div class="task-members" id="memberList"></div>
        ${role === "initiator" && !locked ? `<button class="task-btn ghost task-member-add" data-act="member-add">＋ ${esc(t("task.member.add"))}</button>` : ""}
      </aside>
    </div>
    ${
      progress[1] > 0 || role === "initiator" || role === "manager"
        ? `<section class="task-subtasks">
      <h3 class="task-section-title">${esc(t("task.subtasks"))} <span class="task-pill">${esc(t("task.subtask.progress"))} ${progress[0]}/${progress[1]}</span></h3>
      <div id="subtaskList" class="task-subtask-list"></div>
      ${locked ? "" : `<button class="task-btn ghost" data-act="subtask-add">${esc(t("task.subtask.add"))}</button>`}
    </section>`
        : ""
    }
    <section class="task-links-sec">
      <h3 class="task-section-title">${esc(t("task.links"))}</h3>
      <div id="linkList" class="task-link-list"></div>
      ${locked ? "" : `<button class="task-btn ghost" data-act="link-add">${esc(t("task.link.add"))}</button>`}
    </section>
    <section class="task-activity-sec">
      <h3 class="task-section-title">${esc(t("task.activity"))}</h3>
      <div id="activityList" class="task-activity-list"></div>
    </section>
    <section class="task-comments">
      <h3 class="task-section-title">${esc(t("task.comments"))}</h3>
      <div id="commentList" class="task-comment-list"></div>
      ${
        locked
          ? ""
          : `<div class="task-comment-compose">
        <div id="replyBanner" class="task-reply-banner" style="display:none"></div>
        <textarea id="commentInput" rows="2" placeholder="${esc(t("task.comment.placeholder"))}"></textarea>
        <div class="task-comment-actions">
          <span class="task-scope-note">${esc(t("task.comment.scope.task"))}</span>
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
  app.querySelector<HTMLElement>('[data-act="new"]')?.addEventListener("click", openCreate);
  app.querySelector<HTMLElement>('[data-act="export"]')?.addEventListener("click", exportTasks);
  app.querySelector<HTMLElement>('[data-act="import"]')?.addEventListener("click", importTasks);
  app
    .querySelector<HTMLElement>('[data-act="archive-export"]')
    ?.addEventListener("click", exportReport);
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
    .querySelector<HTMLElement>('[data-act="cancel-change"]')
    ?.addEventListener("click", hideConfirm);
  app
    .querySelector<HTMLElement>('[data-act="confirm-change"]')
    ?.addEventListener("click", confirmChange);
  app
    .querySelector<HTMLElement>('[data-act="comment-send"]')
    ?.addEventListener("click", sendComment);
  app.querySelector<HTMLElement>('[data-act="subtask-add"]')?.addEventListener("click", addSubtask);
  app.querySelector<HTMLElement>('[data-act="link-add"]')?.addEventListener("click", addLink);
  app
    .querySelector<HTMLElement>('[data-act="member-add"]')
    ?.addEventListener("click", openMemberPicker);
  if (selectedId) {
    void loadMembers(selectedId);
    void loadComments(selectedId);
    void loadSubtasks(selectedId);
    void loadLinks(selectedId);
    void loadEvents(selectedId);
  }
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
  // Show newest first.
  box.innerHTML = [...eventsCache]
    .reverse()
    .map(
      (e) => `<div class="task-activity-row">
      <div class="task-activity-meta"><span class="task-pill">${esc(e.op)}</span><span>${esc(e.actorFingerprint.slice(0, 8))}</span><span class="task-comment-time">${new Date(e.createdAt * 1000).toLocaleString()}</span></div>
      ${e.reason ? `<div class="task-activity-reason">${esc(t("task.activity.reason"))}：${esc(e.reason)}</div>` : ""}
      ${e.before && e.after ? `<div class="task-activity-change">${esc(e.before)} → ${esc(e.after)}</div>` : ""}
    </div>`,
    )
    .join("");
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
      const id = el.dataset.openLink!;
      selectedId = id;
      render();
    });
  });
}

async function addLink(): Promise<void> {
  if (!selectedId) return;
  const title = window.prompt(t("task.link.add"));
  if (!title?.trim()) return;
  const created = await invoke<{ id: string }>("v1_tasks_create", {
    input: { title: title.trim(), ownerFingerprint: myFingerprint || "local" },
  });
  await invoke("v1_tasks_link_add", {
    taskId: selectedId,
    relatedTaskId: created.id,
    kind: "supplement",
  });
  await loadLinks(selectedId);
}

async function loadSubtasks(taskId: string): Promise<void> {
  if (!isTauri()) return;
  [subtasksCache, progress] = await Promise.all([
    invoke<Subtask[]>("v1_tasks_subtasks", { taskId, fingerprint: myFingerprint || "local" }),
    invoke<[number, number]>("v1_tasks_subtask_progress", { taskId }),
  ]);
  renderSubtasks();
}

function renderSubtasks(): void {
  const box = document.getElementById("subtaskList");
  if (!box) return;
  box.innerHTML = subtasksCache
    .map(
      (s) => `<label class="task-subtask ${s.done ? "done" : ""}">
      <input type="checkbox" data-subtoggle="${esc(s.id)}" ${s.done ? "checked" : ""} />
      <span class="task-subtask-title">${esc(s.title)}</span>
      <span class="task-subtask-assignee">${esc(s.assigneeFingerprint.slice(0, 8))}</span>
    </label>`,
    )
    .join("");
  box.querySelectorAll<HTMLInputElement>("[data-subtoggle]").forEach((el) => {
    el.addEventListener("change", async () => {
      if (!selectedId) return;
      await invoke("v1_tasks_subtask_toggle", {
        id: el.dataset.subtoggle,
        taskId: selectedId,
        done: el.checked,
        actor: myFingerprint || "local",
      });
      await loadSubtasks(selectedId);
    });
  });
}

async function addSubtask(): Promise<void> {
  if (!selectedId) return;
  const title = window.prompt(t("task.subtask.add"));
  if (!title?.trim()) return;
  await invoke("v1_tasks_subtask_add", {
    taskId: selectedId,
    title: title.trim(),
    assignee: myFingerprint || "local",
    actor: myFingerprint || "local",
  });
  await loadSubtasks(selectedId);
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
  if (commentsCache.length === 0) {
    box.innerHTML = `<div class="task-muted">${esc(t("task.comment.empty"))}</div>`;
    return;
  }
  box.innerHTML = commentsCache
    .map((c) => {
      const reply =
        c.parentId && c.replySender
          ? `<div class="task-reply-ref">${esc(t("task.comment.reply"))} @${esc(c.replySender.slice(0, 8))}：${esc(c.replyPreview ?? "")}</div>`
          : "";
      const locked = TERMINAL.has(tasks.find((x) => x.id === c.taskId)?.group ?? "");
      return `<div class="task-comment" data-comment="${esc(c.id)}">
        <div class="task-comment-meta"><span>${esc(c.authorFingerprint.slice(0, 8))}</span><span class="task-comment-time">${new Date(c.createdAt * 1000).toLocaleString()}${c.editedAt ? " · " : ""}</span></div>
        ${reply}
        <div class="task-comment-body">${esc(c.body)}</div>
        ${locked ? "" : `<button class="task-btn ghost task-reply-btn" data-reply="${esc(c.id)}">${esc(t("task.comment.reply"))}</button>`}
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
        banner.textContent = `${t("task.comment.reply")} @${parent?.authorFingerprint.slice(0, 8) ?? ""}`;
      }
      document.querySelector<HTMLTextAreaElement>("#commentInput")?.focus();
    });
  });
}

async function sendComment(): Promise<void> {
  if (!selectedId) return;
  const input = document.querySelector<HTMLTextAreaElement>("#commentInput");
  const body = input?.value.trim() ?? "";
  if (!body) return;
  await invoke("v1_tasks_comment_add", {
    taskId: selectedId,
    author: myFingerprint || "local",
    body,
    scope: null,
    parentId: replyToId,
    sourceRefs: [],
  });
  replyToId = null;
  await loadComments(selectedId);
}

async function loadMembers(taskId: string): Promise<void> {
  await ensureMembers(taskId);
  const box = document.getElementById("memberList");
  if (!box) return;
  const members = membersCache.get(taskId) ?? [];
  box.innerHTML =
    members
      .map(
        (m) =>
          `<div class="task-member"><span>${esc(m.fingerprint.slice(0, 8))}</span><span class="task-role">${esc(t(`task.role.${m.role}`))}</span></div>`,
      )
      .join("") || `<div class="task-muted">—</div>`;
}

type PickContact = { fingerprint: string; displayName: string };

async function openMemberPicker(): Promise<void> {
  if (!selectedId || !isTauri()) return;
  const taskId = selectedId;
  await ensureMembers(taskId);
  const existing = new Set((membersCache.get(taskId) ?? []).map((m) => m.fingerprint));
  existing.add(myFingerprint);
  const contacts = await invoke<PickContact[]>("v1_list_contacts");
  const available = contacts.filter((c) => !existing.has(c.fingerprint));

  const overlay = document.createElement("div");
  overlay.className = "task-modal";
  overlay.id = "memberModal";
  const rows = available.length
    ? available
        .map(
          (c, i) => `<label class="task-pick-row">
              <input type="checkbox" data-pick="${i}" />
              <span class="task-pick-name">${esc(c.displayName || c.fingerprint.slice(0, 8))}</span>
              <select data-role="${i}" aria-label="${esc(t("task.field.role"))}">
                <option value="manager">${esc(t("task.role.manager"))}</option>
                <option value="executor" selected>${esc(t("task.role.executor"))}</option>
              </select>
            </label>`,
        )
        .join("")
    : `<div class="task-muted">${esc(t("task.member.none"))}</div>`;
  overlay.innerHTML = `<div class="task-dialog">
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
    const checks = overlay.querySelectorAll<HTMLInputElement>("input[data-pick]");
    let added = 0;
    for (const check of checks) {
      if (!check.checked) continue;
      const i = Number(check.dataset.pick);
      const roleSel = overlay.querySelector<HTMLSelectElement>(`select[data-role="${i}"]`);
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
        workspaceNotify(displayTaskError(error));
      }
    }
    overlay.remove();
    membersCache.delete(taskId);
    await refresh();
    if (added > 0) workspaceNotify(t("task.member.added", { n: added }));
  });
}

function displayTaskError(error: unknown): string {
  return typeof error === "string" ? error : String(error);
}

function workspaceNotify(message: string): void {
  window.alert(message);
}

async function openTask(id: string): Promise<void> {
  selectedId = id;
  render();
}

async function exportTasks(): Promise<void> {
  if (!isTauri()) return;
  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({
    defaultPath: "qbird-tasks.json",
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (!path) return;
  await invoke("v1_tasks_export_to", { path });
}

async function transferOwnership(): Promise<void> {
  if (!selectedId) return;
  const target = window.prompt(t("task.transfer"));
  if (!target?.trim()) return;
  await invoke("v1_tasks_transfer", {
    id: selectedId,
    currentInitiator: myFingerprint || "local",
    newInitiator: target.trim(),
  });
  await refresh();
}

async function exportReport(): Promise<void> {
  if (!selectedId || !isTauri()) return;
  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({
    defaultPath: "task-report.md",
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (!path) return;
  await invoke("v1_tasks_export_report", { id: selectedId, path });
}

async function importTasks(): Promise<void> {
  if (!isTauri()) return;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const path = await open({ filters: [{ name: "JSON", extensions: ["json"] }] });
  if (!path || typeof path !== "string") return;
  const added = await invoke<number>("v1_tasks_import_from", { path });
  await refresh();
  window.alert(t("task.import.done", { n: added }));
}

function openCreate(): void {
  const overlay = document.createElement("div");
  overlay.className = "task-modal";
  overlay.id = "createModal";
  overlay.innerHTML = `<div class="task-dialog">
    <h3>${esc(t("task.new"))}</h3>
    <label class="task-label" for="newTitle">${esc(t("task.field.title"))}</label>
    <input id="newTitle" type="text" autofocus />
    <label class="task-label" for="newBody">${esc(t("task.field.body"))}</label>
    <textarea id="newBody" rows="4"></textarea>
    <label class="task-label" for="newDue">${esc(t("task.field.due"))}</label>
    <input id="newDue" type="date" />
    <label class="task-label" for="newDueRemind">${esc(t("task.dueRemind"))}</label>
    <select id="newDueRemind">
      <option value="none">${esc(t("task.dueRemind.none"))}</option>
      <option value="86400">${esc(t("task.dueRemind.1d"))}</option>
      <option value="7200">${esc(t("task.dueRemind.2h"))}</option>
    </select>
    <div class="task-dialog-actions">
      <button class="task-btn" id="createCancel">${esc(t("task.action.cancel"))}</button>
      <button class="task-btn primary" id="createGo">${esc(t("task.action.create"))}</button>
    </div>
  </div>`;
  app.appendChild(overlay);
  overlay.classList.add("on");
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) overlay.remove();
  });
  overlay
    .querySelector<HTMLElement>("#createCancel")
    ?.addEventListener("click", () => overlay.remove());
  overlay.querySelector<HTMLElement>("#createGo")?.addEventListener("click", async () => {
    const title = overlay.querySelector<HTMLInputElement>("#newTitle")!.value.trim();
    if (!title) return;
    const body = overlay.querySelector<HTMLTextAreaElement>("#newBody")!.value;
    const due = overlay.querySelector<HTMLInputElement>("#newDue")!.value;
    const dueAt = due ? Math.floor(new Date(`${due}T23:59:00`).getTime() / 1000) : null;
    const remindOffset = overlay.querySelector<HTMLSelectElement>("#newDueRemind")!.value;
    const dueReminders =
      dueAt && remindOffset !== "none"
        ? [{ offsetSec: -Number(remindOffset), remindTo: [], channel: "card" }]
        : [];
    await invoke("v1_tasks_create", {
      input: {
        title,
        body,
        ownerFingerprint: myFingerprint || "local",
        dueAt,
        dueReminders,
      },
    });
    overlay.remove();
    await refresh();
  });
}

function showConfirm(to: string, op: string): void {
  if (!selectedId) return;
  pendingChange = { id: selectedId, to, op };
  const modal = document.getElementById("confirmModal")!;
  const from = tasks.find((x) => x.id === selectedId)?.group ?? "";
  modal.querySelector<HTMLElement>("#confirmFlow")!.textContent =
    `${groupLabel(from)} → ${groupLabel(to)}`;
  modal.querySelector<HTMLTextAreaElement>("#confirmReason")!.value = "";
  modal.classList.add("on");
  modal.setAttribute("aria-hidden", "false");
  setTimeout(() => modal.querySelector<HTMLTextAreaElement>("#confirmReason")?.focus(), 0);
}

function hideConfirm(): void {
  pendingChange = null;
  const modal = document.getElementById("confirmModal");
  modal?.classList.remove("on");
  modal?.setAttribute("aria-hidden", "true");
}

async function confirmChange(): Promise<void> {
  if (!pendingChange) return;
  const reason = document.querySelector<HTMLTextAreaElement>("#confirmReason")?.value.trim() ?? "";
  if (!reason) {
    document.querySelector<HTMLTextAreaElement>("#confirmReason")?.focus();
    return;
  }
  const { id, to, op } = pendingChange;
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
  await loadIdentity();
  await refresh();
  if (!isTauri()) return;
  await listen<{ id: string }>("qbird://tasks-select", (event) => {
    selectedId = event.payload.id;
    void refresh();
  });
}
