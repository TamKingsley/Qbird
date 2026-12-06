/// Chat-log cards for merged forwarding.
///
/// A merged-forward card is stored as an ordinary text message. The bundle
/// entries live in a child table and are loaded on demand for the detail view.
/// This module only reads ids and renders UI; it never sends messages itself.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { t, trError } from "./i18n";

export type ForwardEntry = {
  sender_name: string;
  created_at: number;
  body: string;
  kind: "text" | "file";
  file_name: string | null;
};

let cardIds = new Set<string>();
let overlay: HTMLElement | null = null;

function stamp(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export async function refreshForwardCards(): Promise<void> {
  if (!isTauri()) return;
  try {
    cardIds = new Set(await invoke<string[]>("v1_forward_message_ids"));
  } catch {
    cardIds = new Set();
  }
}

export function isForwardCard(id: string): boolean {
  return cardIds.has(id);
}

export function clearForwardCards(): void {
  cardIds = new Set();
  closeDetail();
}

function closeDetail(): void {
  overlay?.remove();
  overlay = null;
}

function renderEntry(entry: ForwardEntry): HTMLElement {
  const row = document.createElement("div");
  row.className = "forward-detail-row";
  const head = document.createElement("div");
  head.className = "forward-detail-head";
  head.textContent = `${entry.sender_name}  ${stamp(entry.created_at)}`;
  const body = document.createElement("div");
  body.className = "forward-detail-body";
  body.textContent =
    entry.kind === "file" ? `[${t("文件")}] ${entry.file_name ?? entry.body}` : entry.body;
  row.append(head, body);
  return row;
}

export async function openForwardDetail(messageId: string, title: string): Promise<void> {
  closeDetail();
  const backdrop = document.createElement("div");
  backdrop.className = "close-dialog-backdrop";
  const dialog = document.createElement("section");
  dialog.className = "close-dialog forward-detail";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", t("聊天记录"));
  const heading = document.createElement("h2");
  heading.textContent = title || t("聊天记录");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = t("正在读取会话…");
  const actions = document.createElement("div");
  actions.className = "close-dialog-actions";
  const close = document.createElement("button");
  close.className = "outline";
  close.textContent = t("关闭");
  close.addEventListener("click", closeDetail);
  actions.append(close);
  dialog.append(heading, status, actions);
  backdrop.append(dialog);
  document.body.append(backdrop);
  overlay = backdrop;
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) closeDetail();
  });
  try {
    const entries = await invoke<ForwardEntry[]>("v1_forward_entries", { messageId });
    const list = document.createElement("div");
    list.className = "forward-detail-list";
    for (const entry of entries) list.append(renderEntry(entry));
    status.replaceWith(list);
  } catch (error) {
    status.textContent = trError(error, t("无法读取聊天记录"));
  }
}

export type ForwardComposeItem = {
  sender_name: string;
  created_at: number;
  body: string;
  kind: "text" | "file";
  file_name: string | null;
};

export type ForwardComposeTarget = { id: string; kind: "direct" | "group"; name: string };

/// Queue one chat-log card to the chosen conversation. The card lands in the
/// normal outbox, so delivery, retry and acknowledgement need no special path.
export async function sendMergedForward(
  items: ForwardComposeItem[],
  target: ForwardComposeTarget,
): Promise<void> {
  if (!isTauri() || !items.length) return;
  const entries = items.map((item) => ({
    sender_name: item.sender_name,
    created_at: item.created_at,
    body: item.body,
    kind: item.kind,
    file_name: item.file_name,
  }));
  const title = `${t("聊天记录")}（${items.length} ${t("条")}）`;
  const command = target.kind === "direct" ? "v1_queue_forward_direct" : "v1_queue_forward_group";
  await invoke(command, { peer: target.id, groupId: target.id, title, entries });
  await refreshForwardCards();
}
