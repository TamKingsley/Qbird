/// Chat-log cards for merged forwarding.
///
/// A merged-forward card is stored as an ordinary text message. The bundle
/// entries live in a child table and are loaded on demand for the detail view.
/// Image/sticker entries carry a small thumbnail so the detail can replay the
/// original bubble instead of a flat `[文件]` text row.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { t, trError } from "./i18n";
import { showImage } from "./image_viewer";
import { isImageName, type ForwardPart } from "./forward_parts";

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

export type ForwardBubblePart =
  | { kind: "text"; text: string }
  | { kind: "image"; preview: string; name: string }
  | { kind: "file"; name: string };

export type ForwardBubble = {
  sender_name: string;
  created_at: number;
  parts: ForwardBubblePart[];
};

/// Entries are stored one per bubble piece (a text block or a picture). The
/// detail must replay the original shape, so consecutive pieces from the same
/// sender at the same moment collapse back into a single bubble.
export function groupForwardEntries(entries: readonly ForwardEntry[]): ForwardBubble[] {
  const bubbles: ForwardBubble[] = [];
  for (const entry of entries) {
    const part: ForwardBubblePart =
      entry.kind === "file"
        ? entry.preview && isImageName(entry.file_name)
          ? { kind: "image", preview: entry.preview, name: entry.file_name ?? entry.body }
          : { kind: "file", name: entry.file_name ?? entry.body }
        : { kind: "text", text: entry.body };
    const last = bubbles[bubbles.length - 1];
    if (last && last.sender_name === entry.sender_name && last.created_at === entry.created_at) {
      last.parts.push(part);
    } else {
      bubbles.push({
        sender_name: entry.sender_name,
        created_at: entry.created_at,
        parts: [part],
      });
    }
  }
  return bubbles;
}

function imageNode(preview: string, name: string): HTMLImageElement {
  const image = document.createElement("img");
  image.src = preview;
  image.alt = name || t("图片");
  image.loading = "lazy";
  image.addEventListener("click", () => showImage(image.src, image.alt));
  return image;
}

function renderBubble(bubble: ForwardBubble, mine: string): HTMLElement {
  const outgoing = bubble.sender_name === t("我") || (!!mine && bubble.sender_name === mine);
  const row = document.createElement("div");
  row.className = `forward-detail-row ${outgoing ? "outgoing" : "incoming"}`;

  const avatar = document.createElement("span");
  avatar.className = "forward-detail-avatar";
  avatar.textContent = bubble.sender_name.slice(0, 1) || "?";
  avatar.title = bubble.sender_name;

  const column = document.createElement("div");
  column.className = "forward-detail-column";
  const head = document.createElement("div");
  head.className = "forward-detail-head";
  head.textContent = `${bubble.sender_name}  ${stamp(bubble.created_at)}`;
  const body = document.createElement("div");

  const only = bubble.parts.length === 1 ? bubble.parts[0] : null;
  if (only?.kind === "image") {
    body.className = "forward-detail-bubble image";
    body.append(imageNode(only.preview, only.name));
  } else if (only?.kind === "file") {
    body.className = "forward-detail-bubble file";
    body.textContent = `[${t("文件")}] ${only.name}`;
  } else if (only?.kind === "text") {
    body.className = "forward-detail-bubble";
    body.textContent = only.text;
  } else {
    // One mixed bubble: keep text and pictures in their original order.
    body.className = "forward-detail-bubble stack";
    for (const part of bubble.parts) {
      if (part.kind === "text") {
        const chunk = document.createElement("div");
        chunk.className = "forward-detail-chunk";
        chunk.textContent = part.text;
        body.append(chunk);
      } else if (part.kind === "image") {
        body.append(imageNode(part.preview, part.name));
      } else {
        const chunk = document.createElement("div");
        chunk.className = "forward-detail-file";
        chunk.textContent = `[${t("文件")}] ${part.name}`;
        body.append(chunk);
      }
    }
  }

  column.append(head, body);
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
    for (const bubble of groupForwardEntries(entries)) list.append(renderBubble(bubble, mine));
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
  /// Ordered pieces of one visible bubble; a mixed bubble forwards as one item
  /// but still produces one entry per picture and text block.
  parts?: ForwardPart[];
};

export type ForwardComposeTarget = { id: string; kind: "direct" | "group"; name: string };

/// Where the selected messages live: attachments must be resolved from their
/// own conversation, not from the forwarding target.
export type ForwardSource = { kind: "direct" | "group"; id: string };

function composeParts(item: ForwardComposeItem): ForwardPart[] {
  if (item.parts?.length) return item.parts;
  return item.kind === "file"
    ? [{ kind: "file", message_id: item.id, file_name: item.file_name, body: item.body }]
    : [{ kind: "text", text: item.body }];
}

async function thumbnailFor(source: ForwardSource, messageId: string): Promise<string | null> {
  const command = source.kind === "direct" ? "v1_forward_thumbnail" : "v1_group_forward_thumbnail";
  try {
    return await invoke<string | null>(command, {
      messageId,
      ...(source.kind === "group" ? { groupId: source.id } : {}),
    });
  } catch {
    return null;
  }
}

/// Files cannot ride inside the card payload, so they are queued as real file
/// messages right after it: the recipient can download them while the sender's
/// copy still exists, and a moved/deleted source is counted as missing.
async function sendFilePart(
  source: ForwardSource,
  target: ForwardComposeTarget,
  messageId: string,
): Promise<boolean> {
  try {
    const resolved = await invoke<{ name: string; path: string } | null>(
      source.kind === "direct" ? "v1_attachment_for_forward" : "v1_group_attachment_for_forward",
      source.kind === "direct" ? { messageId } : { groupId: source.id, messageId },
    );
    if (!resolved) return false;
    if (target.kind === "direct")
      await invoke("v1_queue_direct_file", { peer: target.id, path: resolved.path });
    else await invoke("v1_queue_group_file", { groupId: target.id, path: resolved.path });
    return true;
  } catch {
    return false;
  }
}

/// Queue one chat-log card to the chosen conversation. The card lands in the
/// normal outbox, so delivery, retry and acknowledgement need no special path.
/// Image/sticker entries get a bounded thumbnail; plain files travel as real
/// transfers so they stay downloadable.
export async function sendMergedForward(
  items: ForwardComposeItem[],
  target: ForwardComposeTarget,
  source: ForwardSource,
): Promise<{ missingFiles: number }> {
  if (!isTauri() || !items.length) return { missingFiles: 0 };
  const entries: ForwardEntry[] = [];
  const files: string[] = [];
  for (const item of items) {
    for (const part of composeParts(item)) {
      if (part.kind === "text") {
        if (!part.text) continue;
        entries.push({
          sender_name: item.sender_name,
          created_at: item.created_at,
          body: part.text,
          kind: "text",
          file_name: null,
          preview: null,
        });
        continue;
      }
      const image = isImageName(part.file_name);
      entries.push({
        sender_name: item.sender_name,
        created_at: item.created_at,
        body: part.body,
        kind: "file",
        file_name: part.file_name,
        preview: image ? await thumbnailFor(source, part.message_id) : null,
      });
      if (!image) files.push(part.message_id);
    }
  }
  if (!entries.length) return { missingFiles: 0 };
  // Count bubbles, not pieces: one mixed bubble must read as one record even
  // though it produces a text entry plus one entry per picture.
  const title = `${t("聊天记录")}（${items.length} ${t("条")}）`;
  const command = target.kind === "direct" ? "v1_queue_forward_direct" : "v1_queue_forward_group";
  await invoke(command, { peer: target.id, groupId: target.id, title, entries });
  await refreshForwardCards();
  let missingFiles = 0;
  for (const messageId of files) {
    if (!(await sendFilePart(source, target, messageId))) missingFiles += 1;
  }
  return { missingFiles };
}
