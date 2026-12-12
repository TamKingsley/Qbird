export type MixedContentManifestPart =
  { kind: "text"; text: string } | { kind: "image"; message_id: string };

export type MixedQueuePart = { kind: "text"; text: string } | { kind: "image"; path: string };

export type StagedImageRef = {
  token: string;
  path: string;
  name?: string;
  preview?: string | null;
};

type TextImagePart = { kind: "text"; text: string } | { kind: "image"; token: string };

type ComposerPart = TextImagePart | { kind: "mention"; name: string };

/** Attribute that marks an atomic image node inside a contenteditable composer. */
export const IMAGE_NODE_ATTR = "data-img-token";

/** Attribute that marks an atomic @mention node inside a contenteditable composer. */
export const MENTION_NODE_ATTR = "data-mention-name";

/** Private-use markers wrapping a mention name inside a serialized snapshot. */
const MENTION_OPEN = "\uE000";
const MENTION_CLOSE = "\uE001";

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
export function parseComposerParts(value: string, images: StagedImageRef[]): TextImagePart[] {
  const tokens = [...new Set(images.map((image) => image.token).filter(Boolean))];
  const parts: TextImagePart[] = [];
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

/*
 * DOM layer. The composer is a contenteditable element whose direct children are
 * text nodes plus atomic image nodes (span[contenteditable=false][data-img-token]).
 * Keeping the DOM as the single source of truth means the sending order is simply
 * the document order — no marker bookkeeping and no risk of a stale text snapshot.
 */

function appendText(parts: ComposerPart[], text: string): void {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (last?.kind === "text") last.text += text;
  else parts.push({ kind: "text", text });
}

/** Walk the composer DOM into ordered text / image parts. */
export function editorParts(root: HTMLElement): ComposerPart[] {
  const parts: ComposerPart[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      appendText(parts, node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as HTMLElement;
    const token = element.getAttribute(IMAGE_NODE_ATTR);
    if (token) {
      parts.push({ kind: "image", token });
      return;
    }
    const mention = element.getAttribute(MENTION_NODE_ATTR);
    if (mention !== null) {
      parts.push({ kind: "mention", name: mention });
      return;
    }
    if (element.tagName === "BR") {
      appendText(parts, "\n");
      return;
    }
    const block = element.tagName === "DIV" || element.tagName === "P" || element.tagName === "LI";
    if (block && parts.length) appendText(parts, "\n");
    for (const child of Array.from(element.childNodes)) walk(child);
  };
  for (const child of Array.from(root.childNodes)) walk(child);
  return parts;
}

/** Plain text with image nodes omitted — used for drafts and @mention matching. */
export function editorText(root: HTMLElement): string {
  return editorParts(root)
    .map((part) => {
      if (part.kind === "mention") return `${mentionLabel(part.name)} `;
      return part.kind === "text" ? part.text : "";
    })
    .join("");
}

/** Convert DOM parts into the queue payload, ignoring orphan image nodes. */
export function editorQueueParts(
  parts: ComposerPart[],
  images: StagedImageRef[],
): MixedQueuePart[] {
  const byToken = new Map(images.map((image) => [image.token, image.path]));
  const result: MixedQueuePart[] = [];
  for (const part of parts) {
    if (part.kind === "text") result.push({ kind: "text", text: part.text });
    else if (part.kind === "mention")
      result.push({ kind: "text", text: `${mentionLabel(part.name)} ` });
    else {
      const path = byToken.get(part.token);
      if (path) result.push({ kind: "image", path });
    }
  }
  return result;
}

/** Render a text-only draft into the composer (staged images are session-scoped). */
export function setEditorText(root: HTMLElement, value: string): void {
  root.textContent = value;
}

/**
 * Serialize the live composer into a marker-preserving snapshot. Text becomes
 * literal text and atomic image nodes become their tokens, so a full page
 * re-render can rebuild the same interleaving of words and stickers.
 */
export function serializeEditor(root: HTMLElement): string {
  return editorParts(root)
    .map((part) => {
      if (part.kind === "mention") return `${MENTION_OPEN}${part.name}${MENTION_CLOSE}`;
      return part.kind === "text" ? part.text : part.token;
    })
    .join("");
}

/** Parse a snapshot: @mentions first, then image tokens inside the remaining text. */
function parseSnapshotParts(value: string, images: StagedImageRef[]): ComposerPart[] {
  const result: ComposerPart[] = [];
  let cursor = 0;
  while (cursor < value.length) {
    const open = value.indexOf(MENTION_OPEN, cursor);
    if (open < 0) {
      result.push(...parseComposerParts(value.slice(cursor), images));
      break;
    }
    if (open > cursor) result.push(...parseComposerParts(value.slice(cursor, open), images));
    const close = value.indexOf(MENTION_CLOSE, open + 1);
    if (close < 0) {
      result.push({ kind: "text", text: value.slice(open) });
      break;
    }
    result.push({ kind: "mention", name: value.slice(open + 1, close) });
    cursor = close + 1;
  }
  return result;
}

/**
 * Rebuild a composer from a marker-preserving snapshot. Every staged image
 * token becomes an atomic node again with its original preview; unknown tokens
 * are dropped so a stale snapshot can never resurrect a removed attachment.
 */
export function setEditorFromSnapshot(
  root: HTMLElement,
  snapshot: string,
  images: StagedImageRef[],
): void {
  const byToken = new Map(images.map((image) => [image.token, image]));
  const nodes: (Node | string)[] = [];
  for (const part of parseSnapshotParts(snapshot, images)) {
    if (part.kind === "text") {
      nodes.push(part.text);
      continue;
    }
    if (part.kind === "mention") {
      nodes.push(createMentionNode(root.ownerDocument, part.name));
      continue;
    }
    const image = byToken.get(part.token);
    if (image)
      nodes.push(
        createImageNode(
          root.ownerDocument,
          part.token,
          image.name ?? image.path,
          image.preview ?? null,
        ),
      );
  }
  root.replaceChildren(...nodes);
}

/** Text before the caret, used for the @mention query at an arbitrary cursor position. */
export function caretTextBefore(root: HTMLElement): string {
  const selection = root.ownerDocument.getSelection();
  const anchor = selection?.anchorNode;
  if (!selection?.rangeCount || !anchor || !root.contains(anchor)) return editorText(root);
  const range = selection.getRangeAt(0).cloneRange();
  range.selectNodeContents(root);
  range.setEnd(anchor, selection.anchorOffset);
  return range.toString();
}

/** Create an atomic @mention node that backspace removes as one unit. */
/** Display form of a mention, tolerating names that already carry a leading @. */
function mentionLabel(name: string): string {
  return name.startsWith("@") ? name : `@${name}`;
}

export function createMentionNode(document: Document, name: string): HTMLElement {
  const node = document.createElement("span");
  node.className = "mention-chip";
  node.setAttribute("contenteditable", "false");
  node.setAttribute(MENTION_NODE_ATTR, name);
  // Callers may already pass a leading @ (the "everyone" entry does), so the
  // chip must not end up with "@@name".
  node.textContent = mentionLabel(name);
  return node;
}

/** Replace the trailing @query with an atomic mention node, keeping the caret usable. */
export function replaceCaretMention(root: HTMLElement, name: string): void {
  const selection = root.ownerDocument.getSelection();
  if (!selection?.rangeCount || !root.contains(selection.anchorNode)) return;
  const range = selection.getRangeAt(0);
  const node = range.startContainer;
  if (node.nodeType !== 3) return;
  const offset = range.startOffset;
  const text = node.textContent ?? "";
  // Match the @query ending exactly at the caret within this text node, so a
  // query spanning multiple nodes never corrupts text outside the mention.
  const match = /(^|\s)@[^\s@]*$/.exec(text.slice(0, offset));
  if (!match) return;
  const from = offset - (match[0].length - match[1].length);
  const chip = createMentionNode(root.ownerDocument, name);
  const trailing = text.slice(offset);
  const space = /\s/.test(trailing.slice(0, 1)) ? "" : " ";
  const fragment = root.ownerDocument.createDocumentFragment();
  fragment.append(chip);
  if (space) fragment.append(root.ownerDocument.createTextNode(space));
  range.setStart(node, from);
  range.setEnd(node, offset);
  range.deleteContents();
  range.insertNode(fragment);
  const anchor = space && chip.nextSibling ? chip.nextSibling : chip;
  const caret = root.ownerDocument.createRange();
  caret.setStartAfter(anchor);
  caret.collapse(true);
  selection.removeAllRanges();
  selection.addRange(caret);
}

/** Create the atomic image node inserted into a contenteditable composer. */
export function createImageNode(
  document: Document,
  token: string,
  name: string,
  preview: string | null,
): HTMLElement {
  const node = document.createElement("span");
  node.className = "inline-image";
  node.setAttribute("contenteditable", "false");
  node.setAttribute(IMAGE_NODE_ATTR, token);
  const image = document.createElement("img");
  image.src = preview ?? "";
  image.alt = name;
  // The filename lives in the tooltip: a caption, a remove button and sort
  // arrows made the chip bulky, and images can be reordered by dragging.
  image.title = name;
  node.appendChild(image);
  return node;
}

/** Insert an atomic node at the current selection (or at the end when unfocused). */
export function insertImageNode(root: HTMLElement, node: HTMLElement): void {
  const selection = root.ownerDocument.getSelection();
  if (selection?.rangeCount && root.contains(selection.anchorNode)) {
    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(node);
    const after = root.ownerDocument.createRange();
    after.setStartAfter(node);
    after.collapse(true);
    selection.removeAllRanges();
    selection.addRange(after);
    root.focus();
  } else {
    root.appendChild(node);
  }
  root.normalize();
}

function findImageNode(root: HTMLElement, token: string): HTMLElement | undefined {
  return Array.from(root.querySelectorAll<HTMLElement>(`[${IMAGE_NODE_ATTR}]`)).find(
    (item) => item.getAttribute(IMAGE_NODE_ATTR) === token,
  );
}

/**
 * Resolve the thumbnail of a staged image clicked inside a composer. Sent
 * images have their own preview path; this covers the unsent inline node.
 */
export function stagedPreviewFrom(
  target: EventTarget | null,
): { src: string; name: string } | null {
  const element = target as Element | null;
  const node = element?.closest?.(`[${IMAGE_NODE_ATTR}]`);
  if (!node || !node.closest(".compose-editor")) return null;
  const image = node.querySelector("img");
  const src = image?.getAttribute("src") ?? "";
  if (!src) return null;
  return {
    src,
    name: image?.getAttribute("alt") || image?.getAttribute("title") || "",
  };
}

/** Remove the image node carrying the given token. */
export function removeImageNode(root: HTMLElement, token: string): boolean {
  const node = findImageNode(root, token);
  if (!node) return false;
  node.remove();
  root.normalize();
  return true;
}

/** Swap an image node with its adjacent part (text stays intact). */
export function moveImageNode(root: HTMLElement, token: string, direction: -1 | 1): boolean {
  const node = findImageNode(root, token);
  if (!node?.parentNode) return false;
  const sibling = direction < 0 ? node.previousSibling : node.nextSibling;
  if (!sibling) return false;
  if (direction < 0) node.parentNode.insertBefore(node, sibling);
  else node.parentNode.insertBefore(node, sibling.nextSibling);
  root.normalize();
  return true;
}
