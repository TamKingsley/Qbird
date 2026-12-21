import "./style.css";
import "./records.css";
import "./files.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { t } from "./i18n";
import { showAlert, showConfirm } from "./notes_dialog";
import { loadChatDisplay, getShowSeconds } from "./chat_prefs";
import {
  canOperateFile,
  fileBadge,
  fileStatusKey,
  filesListState,
  formatFileSize,
  formatFileTime,
  parseFilesScope,
  resolveConversationLabel,
  type ConversationFile,
  type FileConversation,
  type FilesCategory,
  type FilesDirection,
  type FilesScope,
} from "./files_window_state";

/// Standalone file manager window (files.html). Two modes:
/// - ?scope=conversation&kind=<self|direct|group>&id=<id>: files of one chat
/// - ?scope=all: every verified direct chat and active group, with a picker.

type Contact = {
  fingerprint: string;
  display_name: string;
  remark: string | null;
};
type GroupSummary = { id: string; name: string };
type PickedConversation = { kind: "all" } | { kind: "direct" | "group"; id: string };

let scope: FilesScope = { mode: null };
let kind: "self" | "direct" | "group" = "direct";
let target = "";
let title = t("files.title");
let filter = "";
let category: FilesCategory = "all";
let direction: FilesDirection = "all";
let picked: PickedConversation = { kind: "all" };
let conversations: FileConversation[] = [];
let rows: ConversationFile[] = [];
let rowOffset = 0;
let rowHasMore = false;
const rowPageSize = 100;
let loadSequence = 0;
let searchTimer: number | null = null;
let loading = true;
let loadError = "";
let actionError = "";
let showSeconds = false;

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function extLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toUpperCase() : "";
  if (!ext) return "FILE";
  return ext.length > 4 ? ext.slice(0, 4) : ext;
}

function conversationKey(kindValue: string, id: string): string {
  return `${kindValue}:${id}`;
}

async function resolveTitle(): Promise<void> {
  if (scope.mode !== "conversation") {
    title = t("files.title");
    return;
  }
  if (kind === "self") {
    title = t("files.conversationTitle", { name: t("自己") });
    return;
  }
  try {
    if (kind === "direct") {
      const contacts = await invoke<Contact[]>("v1_list_contacts");
      const name = resolveConversationLabel("direct", target, contacts, [], t("自己"));
      title = t("files.conversationTitle", { name });
      return;
    }
    const groups = await invoke<GroupSummary[]>("v1_list_groups");
    const name = resolveConversationLabel("group", target, [], groups, t("自己"));
    title = t("files.conversationTitle", { name });
  } catch {
    title = t("files.title");
  }
}

function scheduleLoadRows(immediate = false): void {
  if (searchTimer !== null) window.clearTimeout(searchTimer);
  loadSequence += 1;
  rowOffset = 0;
  rowHasMore = false;
  loadError = "";
  actionError = "";
  loading = true;
  render();
  if (immediate) {
    searchTimer = null;
    void loadRows();
    return;
  }
  searchTimer = window.setTimeout(() => {
    searchTimer = null;
    void loadRows();
  }, 250);
}

async function loadConversations(): Promise<void> {
  try {
    conversations = await invoke<FileConversation[]>("v1_file_conversations");
  } catch {
    conversations = [];
  }
}

async function loadRows(): Promise<void> {
  const sequence = ++loadSequence;
  loading = true;
  loadError = "";
  render();
  try {
    let result: ConversationFile[];
    const args = {
      query: filter.trim(),
      category,
      direction,
      limit: rowPageSize + 1,
      offset: rowOffset,
    };
    if (scope.mode === "conversation") {
      result = await invoke<ConversationFile[]>("v1_list_conversation_files", {
        kind,
        target,
        ...args,
      });
    } else if (picked.kind === "all") {
      result = await invoke<ConversationFile[]>("v1_list_all_files", args);
    } else {
      result = await invoke<ConversationFile[]>("v1_list_conversation_files", {
        kind: picked.kind,
        target: picked.id,
        ...args,
      });
    }
    if (sequence !== loadSequence) return;
    rowHasMore = result.length > rowPageSize;
    rows = result.slice(0, rowPageSize);
  } catch (error) {
    if (sequence === loadSequence) {
      rows = [];
      rowHasMore = false;
      loadError = t("files.loadFailed", { error: String(error) });
    }
  } finally {
    if (sequence === loadSequence) {
      loading = false;
      render();
    }
  }
}

function sidebarHtml(): string {
  const allActive = picked.kind === "all";
  const items = [
    `<button class="files-conv${allActive ? " active" : ""}" data-conv-kind="all" data-conv-id="">` +
      `<span class="files-conv-label">${escapeText(t("files.allConversations"))}</span>` +
      `</button>`,
  ];
  for (const conversation of conversations) {
    const active =
      picked.kind !== "all" && picked.kind === conversation.kind && picked.id === conversation.id;
    const label =
      conversation.kind === "self" ? t("自己") : conversation.name || conversation.id.slice(0, 8);
    items.push(
      `<button class="files-conv${active ? " active" : ""}" data-conv-kind="${escapeText(conversation.kind)}" data-conv-id="${escapeText(conversation.id)}">` +
        `<span class="files-conv-label">${escapeText(label)}</span>` +
        `<span class="files-conv-count">${conversation.file_count}</span>` +
        `</button>`,
    );
  }
  return `<aside class="files-sidebar" aria-label="${escapeText(t("files.conversations"))}">
    <div class="files-sidebar-head">${escapeText(t("files.conversations"))}</div>
    ${items.join("")}
  </aside>`;
}

function segButton(
  group: "category" | "direction",
  value: string,
  label: string,
  activeValue: string,
): string {
  return `<button type="button" class="${value === activeValue ? "active" : ""}" data-filter-group="${group}" data-filter-value="${value}" aria-pressed="${value === activeValue}">${escapeText(label)}</button>`;
}

function rowHtml(row: ConversationFile): string {
  const name = row.file_name || row.conversation_name || row.id;
  const badge = fileBadge(name);
  const statusKey = fileStatusKey(row);
  const usable = canOperateFile(row);
  const recalled = row.recalled_at !== null;
  const directionLabel = row.direction === "outgoing" ? t("files.outgoing") : t("files.incoming");
  const directionClass = row.direction === "outgoing" ? "files-out" : "files-in";
  const meta = [
    scope.mode === "all" ? escapeText(row.conversation_name) : "",
    `<span class="${directionClass}">${escapeText(directionLabel)}</span>`,
    escapeText(row.sender_name || t("对方")),
    escapeText(formatFileSize(row.file_size)),
    escapeText(formatFileTime(row.created_at, showSeconds)),
    `<span class="${statusKey === "files.statusFailed" ? "files-status-failed" : ""}">${escapeText(t(statusKey))}</span>`,
  ].filter(Boolean);
  const data = `data-message-id="${escapeText(row.id)}" data-conversation-kind="${escapeText(row.conversation_kind)}" data-conversation-id="${escapeText(row.conversation_id)}" data-file-name="${escapeText(name)}"`;
  return `<div class="files-row">
    <span class="files-icon ${badge}" aria-hidden="true">${escapeText(extLabel(name))}</span>
    <div class="files-main-col">
      <div class="files-name${recalled ? " recalled" : ""}">${escapeText(name)}</div>
      <div class="files-meta">${meta.join(" · ")}</div>
      <div class="files-actions">
        <button type="button" class="primary" data-file-action="preview" ${data} ${usable ? "" : "disabled"}>${escapeText(t("files.preview"))}</button>
        <button type="button" data-file-action="reveal" ${data} ${usable ? "" : "disabled"}>${escapeText(t("files.openFolder"))}</button>
        <button type="button" data-file-action="saveas" ${data} ${usable ? "" : "disabled"}>${escapeText(t("files.saveAs"))}</button>
        <button type="button" data-file-action="chat" ${data} ${recalled ? "disabled" : ""}>${escapeText(t("files.showInChat"))}</button>
        <button type="button" class="danger" data-file-action="delete" ${data}>${escapeText(t("files.delete"))}</button>
      </div>
    </div>
  </div>`;
}

function render(): void {
  document.title = title;
  const app = document.getElementById("app")!;
  const focusedInput =
    document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
  const focusedId = focusedInput?.id ?? "";
  const searchCaret = focusedId === "files-search" ? (focusedInput?.selectionStart ?? null) : null;
  const listState = filesListState(loading, loadError, rows.length);
  let listContent: string;
  switch (listState) {
    case "loading":
      listContent = `<p class="files-empty">${escapeText(t("files.loading"))}</p>`;
      break;
    case "error":
      listContent = `<p class="files-empty files-error">${escapeText(loadError)}</p>`;
      break;
    case "empty":
      listContent =
        scope.mode === "conversation" && kind === "self"
          ? `<p class="files-empty">${escapeText(t("files.emptySelf"))}</p>`
          : `<p class="files-empty">${escapeText(t("files.empty"))}</p>`;
      break;
    case "rows":
      listContent = rows.map(rowHtml).join("");
      break;
  }
  const pagination =
    rowHasMore || rowOffset > 0
      ? `<nav class="records-pagination" aria-label="${escapeText(t("files.title"))}">
          <button class="outline" id="files-prev" ${rowOffset <= 0 || loading ? "disabled" : ""}>${escapeText(t("files.prev"))}</button>
          <span>${escapeText(t("files.page", { n: Math.floor(rowOffset / rowPageSize) + 1 }))}</span>
          <button class="outline" id="files-next" ${!rowHasMore || loading ? "disabled" : ""}>${escapeText(t("files.next"))}</button>
        </nav>`
      : "";
  const count = rowOffset + rows.length + (rowHasMore ? "+" : "");
  app.innerHTML = `
    <div class="files-window">
      <header class="files-titlebar" data-tauri-drag-region>
        <strong data-tauri-drag-region>${escapeText(title)}</strong>
        <button class="files-close" id="files-close" aria-label="${escapeText(t("关闭"))}" title="${escapeText(t("关闭"))}">✕</button>
      </header>
      <div class="files-layout">
        ${scope.mode === "all" ? sidebarHtml() : ""}
        <div class="files-main">
          <div class="files-toolbar">
            <input id="files-search" type="search" maxlength="200" placeholder="${escapeText(t("files.search"))}" aria-label="${escapeText(t("files.search"))}" value="${escapeText(filter)}">
            <div class="files-seg" role="group" aria-label="${escapeText(t("files.all"))}">
              ${segButton("category", "all", t("files.all"), category)}
              ${segButton("category", "image", t("files.images"), category)}
              ${segButton("category", "document", t("files.documents"), category)}
            </div>
            <div class="files-seg" role="group" aria-label="${escapeText(t("files.allDirections"))}">
              ${segButton("direction", "all", t("files.allDirections"), direction)}
              ${segButton("direction", "incoming", t("files.incoming"), direction)}
              ${segButton("direction", "outgoing", t("files.outgoing"), direction)}
            </div>
          </div>
          <div class="files-list" id="files-list">${listContent}</div>
          ${pagination}
          <div class="files-statusbar" role="status">${escapeText(actionError)}</div>
          <footer class="files-foot">${escapeText(t("files.footer", { n: count }))}</footer>
        </div>
      </div>
    </div>`;
  if (focusedId) {
    const nextFocus = document.getElementById(focusedId);
    nextFocus?.focus();
    if (
      nextFocus instanceof HTMLInputElement &&
      nextFocus.type === "search" &&
      searchCaret !== null
    ) {
      nextFocus.setSelectionRange(searchCaret, searchCaret);
    }
  }
  document.getElementById("files-close")!.addEventListener("click", () => {
    void invoke("v1_close_current_window").catch((error) => {
      void showAlert(`${t("关闭窗口失败：")}${String(error)}`);
    });
  });
  const search = document.getElementById("files-search") as HTMLInputElement;
  search.addEventListener("input", () => {
    filter = search.value.trim();
    scheduleLoadRows();
  });
  for (const button of app.querySelectorAll<HTMLButtonElement>("button[data-filter-group]")) {
    button.addEventListener("click", () => {
      const group = button.dataset.filterGroup;
      const value = button.dataset.filterValue ?? "all";
      if (group === "category") category = value as FilesCategory;
      else direction = value as FilesDirection;
      scheduleLoadRows(true);
    });
  }
  for (const button of app.querySelectorAll<HTMLButtonElement>("button[data-conv-kind]")) {
    button.addEventListener("click", () => {
      const kindValue = button.dataset.convKind!;
      if (kindValue === "all") picked = { kind: "all" };
      else picked = { kind: kindValue as "direct" | "group", id: button.dataset.convId! };
      actionError = "";
      scheduleLoadRows(true);
    });
  }
  for (const button of app.querySelectorAll<HTMLButtonElement>("button[data-file-action]")) {
    button.addEventListener("click", () => {
      void handleFileAction(button.dataset.fileAction!, button);
    });
  }
  document.getElementById("files-prev")?.addEventListener("click", () => {
    if (rowOffset <= 0 || loading) return;
    rowOffset = Math.max(0, rowOffset - rowPageSize);
    void loadRows();
  });
  document.getElementById("files-next")?.addEventListener("click", () => {
    if (!rowHasMore || loading) return;
    rowOffset += rowPageSize;
    void loadRows();
  });
}

async function handleFileAction(action: string, button: HTMLButtonElement): Promise<void> {
  if (!isTauri()) return;
  const messageId = button.dataset.messageId!;
  const conversationKind = button.dataset.conversationKind!;
  const conversationId = button.dataset.conversationId!;
  const name = button.dataset.fileName || "";
  actionError = "";
  try {
    if (action === "preview") {
      await invoke("v1_files_open_preview", {
        kind: conversationKind,
        id: conversationId,
        messageId,
        name,
      });
    } else if (action === "reveal") {
      if (conversationKind === "group") {
        await invoke("v1_reveal_group_attachment", { groupId: conversationId, messageId });
      } else {
        await invoke("v1_reveal_attachment", { messageId });
      }
    } else if (action === "saveas") {
      const path = await saveFileDialog({ title: t("files.saveAs"), defaultPath: name }).catch(
        () => null,
      );
      if (!path) return;
      await invoke("v1_save_attachment_as", {
        kind: conversationKind,
        target: conversationId,
        messageId,
        path,
      });
    } else if (action === "chat") {
      await invoke("v1_files_goto_message", {
        kind: conversationKind,
        id: conversationId,
        messageId,
        name,
      });
    } else if (action === "delete") {
      if (!(await showConfirm(t("files.deleteConfirm", { name })))) return;
      await invoke("v1_delete_messages", {
        kind: conversationKind,
        id: conversationId,
        ids: [messageId],
      });
      if (scope.mode === "all") await loadConversations();
      await loadRows();
      return;
    }
  } catch (error) {
    if (action === "delete") {
      void showAlert(t("files.deleteFailed", { error: String(error) }));
    } else if (action === "saveas") {
      actionError = t("files.saveFailed", { error: String(error) });
      render();
    } else {
      actionError = String(error);
      render();
    }
  }
}

export async function runFilesWindow(): Promise<void> {
  loading = true;
  loadError = "";
  window.addEventListener("error", (event) => {
    loadError = `${t("files.loadFailed", { error: event.message })}`;
    loading = false;
    render();
  });
  window.addEventListener("unhandledrejection", (event) => {
    loadError = `${t("files.loadFailed", { error: String(event.reason) })}`;
    loading = false;
    render();
  });
  const parsed = parseFilesScope(window.location.search);
  scope = parsed;
  if (parsed.mode === null) {
    loading = false;
    loadError = `${t("files.invalidParams")} ${window.location.search}`;
    render();
    return;
  }
  if (parsed.mode === "conversation") {
    kind = parsed.kind;
    target = parsed.target;
  }
  render();
  await loadChatDisplay();
  showSeconds = getShowSeconds();
  if (scope.mode === "all") await loadConversations();
  await resolveTitle();
  try {
    await loadRows();
  } catch (error) {
    loading = false;
    loadError = t("files.loadFailed", { error: String(error) });
    render();
  }
}
