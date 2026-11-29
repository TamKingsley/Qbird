export type MixedContentManifestPart =
  { kind: "text"; text: string } | { kind: "image"; message_id: string };

export type MixedQueuePart = { kind: "text"; text: string } | { kind: "image"; path: string };

export type StagedImageRef = { token: string; path: string };

type ComposerPart = { kind: "text"; text: string } | { kind: "image"; token: string };

/** Insert an image marker where the user's selection currently sits. */
export function insertImageMarker(
  value: string,
  token: string,
  start: number,
  end = start,
): { value: string; caret: number } {
  const from = Math.max(0, Math.min(value.length, start));
  const to = Math.max(from, Math.min(value.length, end));
  const next = `${value.slice(0, from)}${token}${value.slice(to)}`;
  return { value: next, caret: from + token.length };
}

/** Parse text around known image markers without treating ordinary files as content parts. */
export function parseComposerParts(value: string, images: StagedImageRef[]): ComposerPart[] {
  const tokens = [...new Set(images.map((image) => image.token).filter(Boolean))];
  const parts: ComposerPart[] = [];
  let cursor = 0;
  while (cursor < value.length) {
    let foundAt = -1;
    let foundToken = "";
    for (const token of tokens) {
      const index = value.indexOf(token, cursor);
      if (index >= 0 && (foundAt < 0 || index < foundAt)) {
        foundAt = index;
        foundToken = token;
      }
    }
    if (foundAt < 0) break;
    if (foundAt > cursor) parts.push({ kind: "text", text: value.slice(cursor, foundAt) });
    parts.push({ kind: "image", token: foundToken });
    cursor = foundAt + foundToken.length;
  }
  if (cursor < value.length) parts.push({ kind: "text", text: value.slice(cursor) });
  if (!parts.length && value) parts.push({ kind: "text", text: value });
  return parts;
}

export function toMixedQueueParts(value: string, images: StagedImageRef[]): MixedQueuePart[] {
  const byToken = new Map(images.map((image) => [image.token, image.path]));
  return parseComposerParts(value, images).map((part) =>
    part.kind === "image"
      ? { kind: "image", path: byToken.get(part.token) ?? "" }
      : { kind: "text", text: part.text },
  );
}

export function moveImageMarker(
  value: string,
  images: StagedImageRef[],
  token: string,
  direction: -1 | 1,
): string {
  const parts = parseComposerParts(value, images);
  const index = parts.findIndex((part) => part.kind === "image" && part.token === token);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= parts.length) return value;
  [parts[index], parts[next]] = [parts[next], parts[index]];
  return parts.map((part) => (part.kind === "image" ? part.token : part.text)).join("");
}

export function removeImageMarker(value: string, token: string): string {
  return value.split(token).join("");
}

/** Draft text survives switching chats; staged files intentionally do not. */
export function stripImageMarkers(value: string, images: StagedImageRef[]): string {
  return images.reduce((text, image) => removeImageMarker(text, image.token), value);
}
