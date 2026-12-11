/// Pure note-draft building from a forward selection. Deliberately free of
/// runtime imports (type-only imports are erased) so plain node tests can
/// cover it, same as the other *_math/geometry helpers.
import type { ForwardItem } from "./forward_flow";

export type NoteSourceRef = {
  messageId: string;
  sender: string;
  ts: number;
  preview: string;
};

export type NoteForwardSource = {
  kind: "self" | "direct" | "group";
  id: string;
  name: string;
};

export type NoteForwardPayload = {
  items: ForwardItem[];
  merged: boolean;
  comment: string;
  title: string;
  kind: "note" | "todo";
};

export type NoteDraft = {
  title: string;
  body: string;
  refs: NoteSourceRef[];
  imageParts: { messageId: string; fileName: string | null }[];
};

// Kept in sync with `forward_parts.isImageName`; duplicated so this module
// stays dependency-free for node tests.
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?)$/i;

function isImageName(name: string | null): boolean {
  return !!name && IMAGE_NAME.test(name);
}

/** Pure formatting step (unit-tested): turns the selection into note content. */
export function buildNoteDraft(payload: NoteForwardPayload): NoteDraft {
  const refs: NoteSourceRef[] = [];
  const blocks: string[] = [];
  const imageParts: { messageId: string; fileName: string | null }[] = [];

  const partsOf = (item: ForwardItem) =>
    item.parts?.length
      ? item.parts
      : [
          item.kind === "file"
            ? {
                kind: "file" as const,
                message_id: item.id,
                file_name: item.file_name,
                body: item.body,
              }
            : { kind: "text" as const, text: item.body },
        ];

  for (const item of payload.items) {
    const lines: string[] = [];
    for (const part of partsOf(item)) {
      if (part.kind === "text") {
        if (part.text.trim()) lines.push(part.text.trim());
        continue;
      }
      const name = part.file_name ?? part.body;
      if (isImageName(part.file_name)) {
        imageParts.push({ messageId: part.message_id, fileName: part.file_name });
      } else {
        lines.push(`[文件] ${name}`);
      }
    }
    const preview = (lines[0] ?? "[图片]").replace(/\s+/g, " ").slice(0, 40);
    refs.push({
      messageId: item.id,
      sender: item.sender_name,
      ts: item.created_at,
      preview,
    });
    // Merged forwarding groups consecutive same-sender lines into one bubble;
    // one-by-one keeps every message as its own line.
    const head = `${item.sender_name}：`;
    const last = blocks[blocks.length - 1];
    if (payload.merged && lines.length && last !== undefined && last.startsWith(head)) {
      blocks[blocks.length - 1] = `${last}\n${lines.join("\n")}`;
      continue;
    }
    blocks.push(lines.length ? `${head}${lines.join("\n")}` : `${head}[图片]`);
  }

  const title =
    payload.title ||
    (blocks[0] ?? "")
      .replace(/^[^：]*：/, "")
      .replace(/\s+/g, " ")
      .slice(0, 20) ||
    `聊天记录（${payload.items.length} 条）`;
  const body = [...blocks, payload.comment ? `留言：${payload.comment}` : ""]
    .filter(Boolean)
    .join("\n\n");
  return { title, body, refs, imageParts };
}
