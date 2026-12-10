/// One visible bubble can hold several ordered pieces: typed text, images and
/// files. Forwarding has to keep all of them, otherwise a mixed image+text
/// bubble silently loses everything except the image the user happened to
/// right-click. These helpers translate the stored batch/manifest shape into a
/// flat, ordered part list that the forward flow, the clipboard and the merged
/// chat-log composer can all consume.

export type ForwardPart =
  | { kind: "text"; text: string }
  | { kind: "file"; message_id: string; file_name: string | null; body: string };

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?)$/i;

/// Images stay inside the bubble (mixed queue / thumbnail); other files travel
/// as standalone file messages. Both chats and the card detail must agree on
/// this split, so the predicate lives here.
export function isImageName(name: string | null): boolean {
  return !!name && IMAGE_NAME.test(name);
}

export function isImagePart(part: ForwardPart): boolean {
  return part.kind === "file" && isImageName(part.file_name);
}

/** Ordered text/image manifest shared by every image in a mixed bubble. */
export type ManifestPart = { kind: "text"; text: string } | { kind: "image"; message_id: string };

/** Minimal message shape the part builders need from the loaded chat history. */
export type BubbleImage = { id: string; file_name: string | null; body: string };

type Lookup = (messageId: string) => BubbleImage | null;

function filePart(image: BubbleImage): ForwardPart {
  return {
    kind: "file",
    message_id: image.id,
    file_name: image.file_name,
    body: image.body,
  };
}

/// Manifest order is the source of truth for interleaved text and images.
/// Images that have not finished arriving are skipped instead of producing a
/// dangling entry the receiver could never open.
export function partsFromManifest(parts: readonly ManifestPart[], lookup: Lookup): ForwardPart[] {
  const result: ForwardPart[] = [];
  for (const part of parts) {
    if (part.kind === "text") {
      if (part.text) result.push({ kind: "text", text: part.text });
      continue;
    }
    const image = lookup(part.message_id);
    if (image) result.push(filePart(image));
  }
  return result;
}

/// Legacy batches carry only a caption plus image messages: the caption was
/// typed above the grid, so it goes first and the images keep upload order.
export function partsFromBatch(caption: string, images: readonly BubbleImage[]): ForwardPart[] {
  const parts: ForwardPart[] = [];
  if (caption.trim()) parts.push({ kind: "text", text: caption });
  for (const image of images) parts.push(filePart(image));
  return parts;
}

export function partsText(parts: readonly ForwardPart[]): string {
  return parts
    .filter((part): part is { kind: "text"; text: string } => part.kind === "text")
    .map((part) => part.text)
    .join("\n");
}

/// Clipboard form: text parts keep their line breaks, files become a readable
/// `[文件] name` line so a mixed bubble never pastes as an empty string.
export function partsCopyText(parts: readonly ForwardPart[], fileLabel: string): string {
  return parts
    .map((part) =>
      part.kind === "text" ? part.text : `[${fileLabel}] ${part.file_name ?? part.body}`,
    )
    .join("\n");
}

/** Message ids backing the file parts, used when deleting a whole bubble. */
export function partsMessageIds(parts: readonly ForwardPart[]): string[] {
  return parts
    .filter(
      (
        part,
      ): part is { kind: "file"; message_id: string; file_name: string | null; body: string } =>
        part.kind === "file",
    )
    .map((part) => part.message_id);
}
