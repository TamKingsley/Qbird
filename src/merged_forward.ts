/// Chat-log cards for merged forwarding.
///
/// A merged-forward card is stored as an ordinary text message. The bundle
/// entries live in a child table and are loaded on demand for the detail view.
/// Image/sticker entries carry a small thumbnail so the detail can replay the
/// original bubble instead of a flat `[文件]` text row.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { t, trError } from "./i18n";
import { showImage } from "./image_viewer";

export type ForwardEntry = {
  sender_name: string;
  created_at: number;
  body: string;
  kind: "text" | "file";
  file_name: string | null;
  preview?: string | null;
};

let cardIds = new Set<string>();
let overlay: HTMLElement | null = null;

function isImageName(name: string | null): boolean {
  return !!name && /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
}

function stamp(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function myNickname(): Promise<string> {
  try {
    const profile = await invoke<{ nickname?: string }>("v1_profile");
    return profile.nickname ?? "";
  } catch {
    return "";
  }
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

function renderEntry(entry: ForwardEntry, mine: string): HTMLElement {
  const outgoing = entry.sender_name === t("我") || (!!mine && entry.sender_name === mine);
  const row = document.createElement("div");
  row.className = `forward-detail-row ${outgoing ? "outgoing" : "incoming"}`;

  const avatar = document.createElement("span");
  avatar.className = "forward-detail-avatar";
  avatar.textContent = entry.sender_name.slice(0, 1) || "?";
  avatar.title = entry.sender_name;

  const column = document.createElement("div");
  column.className = "forward-detail-column";
  const head = document.createElement("div");
  head.className = "forward-detail-head";
  head.textContent = `${entry.sender_name}  ${stamp(entry.created_at)}`;
  const bubble = document.createElement("div");
  bubble.className = "forward-detail-bubble";

  if (entry.kind === "file") {
    if (entry.preview && isImageName(entry.file_name)) {
      bubble.classList.add("image");
      const image = document.createElement("img");
      image.src = entry.preview;
      image.alt = entry.file_name ?? t("图片");
      image.loading = "lazy";
      image.addEventListener("click", () => showImage(image.src, image.alt));
      bubble.append(image);
    } else {
      bubble.classList.add("file");
      const label = document.createElement("span");
      label.textContent = `[${t("文件")}] ${entry.file_name ?? entry.body}`;
      bubble.append(label);
    }
  } else {
    bubble.textContent = entry.body;
  }
  column.append(head, bubble);
  row.append(...(outgoing ? [column, avatar] : [avatar, column]));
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
    const [entries, mine] = await Promise.all([
      invoke<ForwardEntry[]>("v1_forward_entries", { messageId }),
      myNickname(),
    ]);
    const list = document.createElement("div");
    list.className = "forward-detail-list";
    for (const entry of entries) list.append(renderEntry(entry, mine));
    status.replaceWith(list);
  } catch (error) {
    status.textContent = trError(error, t("无法读取聊天记录"));
  }
}

export type ForwardComposeItem = {
  id: string;
  sender_name: string;
  created_at: number;
  body: string;
  kind: "text" | "file";
  file_name: string | null;
};

export type ForwardComposeTarget = { id: string; kind: "direct" | "group"; name: string };

/// Queue one chat-log card to the chosen conversation. The card lands in the
/// normal outbox, so delivery, retry and acknowledgement need no special path.
/// Image/sticker entries get a bounded thumbnail from the local attachment.
export async function sendMergedForward(
  items: ForwardComposeItem[],
  target: ForwardComposeTarget,
): Promise<void> {
  if (!isTauri() || !items.length) return;
  const entries = await Promise.all(
    items.map(async (item) => {
      let preview: string | null = null;
      if (item.kind === "file" && isImageName(item.file_name)) {
        const command =
          target.kind === "direct" ? "v1_forward_thumbnail" : "v1_group_forward_thumbnail";
        try {
          preview = await invoke<string | null>(command, {
            messageId: item.id,
            ...(target.kind === "group" ? { groupId: target.id } : {}),
          });
        } catch {
          preview = null;
        }
      }
      return {
        sender_name: item.sender_name,
        created_at: item.created_at,
        body: item.body,
        kind: item.kind,
        file_name: item.file_name,
        preview,
      };
    }),
  );
  const title = `${t("聊天记录")}（${items.length} ${t("条")}）`;
  const command = target.kind === "direct" ? "v1_queue_forward_direct" : "v1_queue_forward_group";
  await invoke(command, { peer: target.id, groupId: target.id, title, entries });
  await refreshForwardCards();
}
