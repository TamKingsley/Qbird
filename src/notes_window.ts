/// Standalone notes/todos center window (notes.html).
///
/// All state lives in the backend NoteStore: this window only renders and
/// autosaves. That keeps the feature crash-safe by construction (debounced
/// writes land in notes.db) and removable with the rest of the notes module.
import "./style.css";
import "./notes.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { t, trError } from "./i18n";
import { showImage } from "./image_viewer";
import { gotoMessage } from "./notes_bridge";
import { renderMarkdown } from "./markdown";
import { parseQuickCapture } from "./notes_quick_capture";
import { applyMarkdownFormat, type FormatAction } from "./notes_format";
import { isRichBody, noteSnippet, unwrapRichHtml, wrapRichHtml } from "./notes_richtext";
import { createRichEditor, hydrateRichImages } from "./notes_richtext_editor";
import {
  NOTE_FONTS,
  REMIND_PRESETS,
  fontStack,
  readNoteFont,
  reminderPresetEpoch,
  writeNoteFont,
} from "./notes_prefs";
import { toolIcon } from "./ui_icons";

type SourceRef = { messageId: string; sender: string; ts: number; preview: string };
type NoteImage = {
  id: string;
  itemId: string;
  position: number;
  fileName: string;
  createdAt: number;
  path: string;
};
type NoteItem = {
  id: string;
  kind: "note" | "todo";
  title: string;
  body: string;
  done: boolean;
  doneAt: number | null;
  sourceKind: string | null;
  sourceId: string | null;
  sourceName: string | null;
  sourceRefs: SourceRef[];
  remindAt: number | null;
  repeatIntervalSec: number | null;
  nextFireAt: number | null;
  pinDesktop: boolean;
  color: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  images: NoteImage[];
};

type Filter = "all" | "note" | "todo" | "open";

const app = document.getElementById("app") as HTMLElement;
let items: NoteItem[] = [];
let selectedId: string | null = null;
let filter: Filter = "all";
let activeTag: string | null = null;
let query = "";
let saveTimer = 0;
let statusText = "";
/** Notes detail body: WYSIWYG (default), rendered preview, or raw source. */
let bodyMode: "rich" | "preview" | "source" = "rich";
const imageCache = new Map<string, string>();

function stamp(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function snippet(item: NoteItem): string {
  return noteSnippet(item.body) || noteSnippet(item.sourceRefs[0]?.preview ?? "");
}

function bodyHtml(body: string): string {
  return isRichBody(body) ? unwrapRichHtml(body) : renderMarkdown(body);
}

async function loadInlineImage(id: string): Promise<string | null> {
  const cached = imageCache.get(id);
  if (cached) return cached;
  try {
    const preview = await invoke<{ data_url: string } | null>("v1_notes_image", { imageId: id });
    if (!preview) return null;
    imageCache.set(id, preview.data_url);
    return preview.data_url;
  } catch {
    return null;
  }
}

function selected(): NoteItem | null {
  return items.find((item) => item.id === selectedId) ?? null;
}

function filtered(): NoteItem[] {
  const needle = query.toLowerCase();
  return items.filter((item) => {
    if (filter === "note" && item.kind !== "note") return false;
    if (filter === "todo" && item.kind !== "todo") return false;
    if (filter === "open" && item.done) return false;
    if (activeTag && !item.tags.includes(activeTag)) return false;
    if (!needle) return true;
    return (
      item.title.toLowerCase().includes(needle) ||
      item.body.toLowerCase().includes(needle) ||
      item.tags.some((tag) => tag.toLowerCase().includes(needle)) ||
      item.sourceRefs.some((ref) => ref.preview.toLowerCase().includes(needle))
    );
  });
}

/** Tags sorted by frequency: the most used way to find a note comes first. */
function allTags(): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

function notify(message: string): void {
  statusText = message;
  const status = app.querySelector<HTMLElement>("#notes-status");
  if (status) status.textContent = message;
}

async function load(): Promise<void> {
  try {
    items = await invoke<NoteItem[]>("v1_notes_list");
    if (selectedId && !items.some((item) => item.id === selectedId)) selectedId = null;
    if (!selectedId && items.length) selectedId = filtered()[0]?.id ?? null;
    paint();
  } catch (error) {
    notify(trError(error, t("无法读取便签")));
  }
}

function paint(): void {
  paintTagFilters();
  paintList();
  paintDetail();
  const status = app.querySelector<HTMLElement>("#notes-status");
  if (status) status.textContent = statusText;
}

function paintTagFilters(): void {
  const row = app.querySelector<HTMLElement>("#notes-tag-filters");
  if (!row) return;
  row.replaceChildren();
  const tags = allTags();
  if (!tags.length) return;
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = `notes-tag-filter${activeTag === null ? " selected" : ""}`;
  clear.textContent = t("全部");
  clear.addEventListener("click", () => {
    activeTag = null;
    paint();
  });
  row.append(clear);
  for (const { tag, count } of tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `notes-tag-filter${activeTag === tag ? " selected" : ""}`;
    chip.textContent = `#${tag} ${count}`;
    chip.addEventListener("click", () => {
      activeTag = activeTag === tag ? null : tag;
      paint();
    });
    row.append(chip);
  }
}

function paintList(): void {
  const list = app.querySelector<HTMLElement>("#notes-list");
  if (!list) return;
  list.replaceChildren();
  const visible = filtered();
  if (!visible.length) {
    const empty = document.createElement("p");
    empty.className = "notes-empty";
    empty.textContent = items.length
      ? t("没有匹配的便签")
      : t("在上方随手写一句就能记下；也可以在聊天里选中消息，转发到「转到便签/待办」");
    list.append(empty);
    return;
  }
  for (const item of visible) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = `notes-card${item.id === selectedId ? " selected" : ""}${item.done ? " done" : ""}`;
    const head = document.createElement("div");
    head.className = "notes-card-head";
    // Type badge: the same line icons used everywhere else in the app, so a
    // note and a todo read as one visual family instead of text vs. a circle.
    const kind = document.createElement("span");
    kind.className = "notes-kind-badge";
    kind.innerHTML = toolIcon(item.kind === "todo" ? "todo" : "note");
    kind.title = t(item.kind === "todo" ? "待办" : "便签");
    head.append(kind);
    // Keep the chat-conversation link visible in the list: this is the note
    // feature that can jump back to the exact message it came from.
    if (item.sourceKind && item.sourceRefs.length) {
      const source = document.createElement("span");
      source.className = "notes-card-source";
      source.textContent = t("聊天");
      source.title = t("来自聊天消息，可跳转查看上下文");
      head.append(source);
    }
    if (item.kind === "todo") {
      const check = document.createElement("span");
      check.className = `notes-check${item.done ? " on" : ""}`;
      check.textContent = item.done ? "✓" : "";
      check.title = t(item.done ? "标记未完成" : "标记完成");
      check.addEventListener("click", (event) => {
        event.stopPropagation();
        void toggleDone(item);
      });
      head.append(check);
    }
    const title = document.createElement("span");
    title.className = "notes-card-title";
    title.textContent = item.title || t("未命名便签");
    head.append(title);
    const time = document.createElement("small");
    time.className = "notes-card-time";
    time.textContent = stamp(item.updatedAt);
    const body = document.createElement("div");
    body.className = "notes-card-snippet";
    body.textContent = snippet(item);
    card.append(head, body, time);
    card.addEventListener("click", () => {
      selectedId = item.id;
      paint();
    });
    list.append(card);
  }
}

function paintDetail(): void {
  const detail = app.querySelector<HTMLElement>("#notes-detail");
  if (!detail) return;
  detail.replaceChildren();
  const item = selected();
  if (!item) {
    const empty = document.createElement("p");
    empty.className = "notes-empty";
    empty.textContent = t("从左侧选择一条便签");
    detail.append(empty);
    return;
  }

  // Header: kind toggle + done + delete.
  const head = document.createElement("div");
  head.className = "notes-detail-head";
  const kinds = document.createElement("div");
  kinds.className = "notes-kind-switch";
  for (const [value, label] of [
    ["note", t("便签"), "note"],
    ["todo", t("待办"), "todo"],
  ] as const) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `notes-kind-chip${item.kind === value ? " selected" : ""}`;
    chip.innerHTML = `${toolIcon(value === "todo" ? "todo" : "note")}<span>${label}</span>`;
    chip.addEventListener("click", () => {
      if (item.kind === value) return;
      void patch(item, { kind: value });
    });
    kinds.append(chip);
  }
  head.append(kinds);
  if (item.kind === "todo") {
    const doneWrap = document.createElement("label");
    doneWrap.className = "notes-done-toggle";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = item.done;
    check.addEventListener("change", () => void toggleDone(item));
    doneWrap.append(check, document.createTextNode(t("已完成")));
    head.append(doneWrap);
  }
  const spacer = document.createElement("span");
  spacer.style.flex = "1";
  const pin = document.createElement("button");
  pin.className = "notes-pin";
  pin.textContent = item.pinDesktop ? t("取消钉住") : t("钉到桌面");
  pin.addEventListener("click", () => void togglePin(item));
  const del = document.createElement("button");
  del.className = "notes-delete";
  del.textContent = t("删除");
  del.addEventListener("click", () => void remove(item));
  head.append(spacer, pin, del);

  // Title + body, autosaved.
  const title = document.createElement("input");
  title.className = "notes-title-input";
  title.value = item.title;
  title.placeholder = t("标题");
  title.maxLength = 60;
  title.addEventListener("input", () => {
    item.title = title.value;
    scheduleSave(item);
  });
  // WYSIWYG is the default: ordinary users click buttons and paste images
  // instead of writing Markdown. Source mode stays for power users.
  const bodyBlock = document.createElement("div");
  bodyBlock.className = "notes-body-block";
  const bodyTools = document.createElement("div");
  bodyTools.className = "notes-body-tools";
  for (const [mode, label] of [
    ["rich", t("图文")],
    ["preview", t("预览")],
    ["source", t("源码")],
  ] as const) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = `notes-body-tab${bodyMode === mode ? " selected" : ""}`;
    tab.textContent = label;
    tab.addEventListener("click", () => {
      if (bodyMode === mode) return;
      void flushSave(item);
      bodyMode = mode;
      paintDetail();
    });
    bodyTools.append(tab);
  }
  // Typography without memorising syntax: a font picker plus one-click format
  // buttons that write the Markdown for the user.
  const fontSelect = document.createElement("select");
  fontSelect.className = "notes-font-select";
  fontSelect.title = t("字体");
  for (const font of NOTE_FONTS) {
    const option = document.createElement("option");
    option.value = font.value;
    option.textContent = t(font.label);
    fontSelect.append(option);
  }
  fontSelect.value = readNoteFont(item.id);
  fontSelect.addEventListener("change", () => {
    writeNoteFont(item.id, fontSelect.value);
    const stack = fontStack(fontSelect.value);
    for (const node of bodyBlock.querySelectorAll<HTMLElement>(
      ".notes-body-input, .md-body, .rich-area",
    )) {
      node.style.fontFamily = stack;
    }
  });
  bodyTools.append(fontSelect);
  if (bodyMode === "source") {
    const formats = document.createElement("div");
    formats.className = "notes-format-tools";
    for (const [action, label] of [
      ["heading", t("标题")],
      ["bold", t("加粗")],
      ["bullet", t("列表")],
      ["todo", t("待办")],
      ["quote", t("引用")],
      ["code", t("代码")],
    ] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "notes-format-btn";
      button.textContent = label;
      // Keep the textarea selection while the button is clicked.
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => {
        const area = bodyBlock.querySelector<HTMLTextAreaElement>(".notes-body-input");
        if (!area) return;
        const result = applyMarkdownFormat(
          area.value,
          area.selectionStart,
          area.selectionEnd,
          action as FormatAction,
        );
        area.value = result.value;
        item.body = result.value;
        area.focus();
        area.setSelectionRange(result.start, result.end);
        scheduleSave(item);
        const preview = bodyBlock.querySelector<HTMLElement>(".md-body");
        if (preview) preview.innerHTML = renderMarkdown(item.body);
      });
      formats.append(button);
    }
    bodyTools.append(formats);
  }

  const font = fontStack(readNoteFont(item.id));
  if (bodyMode === "rich") {
    const rich = createRichEditor({
      html: isRichBody(item.body) ? unwrapRichHtml(item.body) : renderMarkdown(item.body),
      onChange: (html) => {
        item.body = wrapRichHtml(html);
        scheduleSave(item);
      },
      onImage: async (file) => {
        const image = await saveImageFile(item, file, false);
        if (!image) return null;
        const url = await loadInlineImage(image.id);
        return url ? { id: image.id, dataUrl: url } : null;
      },
      placeholder: t("直接输入文字，粘贴或拖入图片即可图文混排"),
    });
    rich.style.fontFamily = font;
    bodyBlock.append(rich);
    void hydrateRichImages(rich, loadInlineImage);
  } else if (bodyMode === "preview") {
    const previewNode = document.createElement("div");
    previewNode.className = "notes-body-preview md-body";
    previewNode.style.fontFamily = font;
    previewNode.innerHTML = bodyHtml(item.body);
    bodyBlock.append(previewNode);
    void hydrateRichImages(previewNode, loadInlineImage);
  } else {
    const body = document.createElement("textarea");
    body.className = "notes-body-input";
    body.style.fontFamily = font;
    body.value = item.body;
    body.placeholder = t("源码模式：可直接编辑 Markdown 或富文本 HTML");
    body.addEventListener("input", () => {
      item.body = body.value;
      scheduleSave(item);
    });
    body.addEventListener("blur", () => void flushSave(item));
    body.addEventListener("paste", (event) => {
      const file = [...(event.clipboardData?.files ?? [])].find((entry) =>
        entry.type.startsWith("image/"),
      );
      if (!file) return;
      event.preventDefault();
      void saveImageFile(item, file);
    });
    bodyBlock.append(body);
  }
  bodyBlock.prepend(bodyTools);

  // Images: thumbnails plus add/paste actions (attachments live in
  // notes_attachments; the store does the atomic copy).
  const imageBlock = document.createElement("div");
  imageBlock.className = "notes-images-block";
  if (item.images.length) {
    const row = document.createElement("div");
    row.className = "notes-images";
    for (const image of item.images) {
      const cell = document.createElement("div");
      cell.className = "notes-image-cell";
      const img = document.createElement("img");
      img.alt = image.fileName;
      const cached = imageCache.get(image.id);
      if (cached) img.src = cached;
      else
        void invoke<{ name: string; data_url: string } | null>("v1_notes_image", {
          imageId: image.id,
        }).then((preview) => {
          if (preview) {
            imageCache.set(image.id, preview.data_url);
            img.src = preview.data_url;
          }
        });
      img.addEventListener("click", () => {
        const url = imageCache.get(image.id);
        if (url) void showImage(url);
      });
      const drop = document.createElement("button");
      drop.className = "notes-image-drop";
      drop.textContent = "×";
      drop.title = t("删除图片");
      drop.addEventListener("click", () => void removeImage(item, image));
      cell.append(img, drop);
      row.append(cell);
    }
    imageBlock.append(row);
  }
  const imageActions = document.createElement("div");
  imageActions.className = "notes-images-actions";
  const addImage = document.createElement("button");
  addImage.className = "notes-pin";
  addImage.textContent = t("添加图片");
  addImage.addEventListener("click", () => void addImageFromDialog(item));
  const pasteImage = document.createElement("button");
  pasteImage.className = "notes-pin";
  pasteImage.textContent = t("粘贴剪贴板图片");
  pasteImage.addEventListener("click", () => void pasteImageFromClipboard(item));
  imageActions.append(addImage, pasteImage);
  imageBlock.append(imageActions);
  // Personal tags: capsule chips with add/remove, autosaved like the title.
  const tagRow = document.createElement("div");
  tagRow.className = "notes-tag-row";
  const tagLabel = document.createElement("span");
  tagLabel.textContent = t("标签");
  const tagChips = document.createElement("div");
  tagChips.className = "notes-tag-chips";
  const paintChips = () => {
    tagChips.innerHTML = "";
    for (const tag of item.tags) {
      const chip = document.createElement("span");
      chip.className = "notes-tag-chip";
      chip.append(document.createTextNode(tag));
      const del = document.createElement("button");
      del.type = "button";
      del.className = "notes-tag-chip-del";
      del.textContent = "×";
      del.title = t("删除标签");
      del.addEventListener("click", () => {
        item.tags = item.tags.filter((x) => x !== tag);
        paintChips();
        scheduleSave(item);
      });
      chip.append(del);
      tagChips.append(chip);
    }
  };
  const tagInput = document.createElement("input");
  tagInput.className = "notes-tag-input";
  tagInput.placeholder = t("标签提示");
  const addTag = () => {
    const value = tagInput.value.trim().replace(/^#/, "");
    if (value && !item.tags.includes(value)) {
      item.tags.push(value);
      paintChips();
      scheduleSave(item);
    }
    tagInput.value = "";
  };
  tagInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === "," || e.key === "，") {
      e.preventDefault();
      addTag();
    }
  });
  tagInput.addEventListener("blur", addTag);
  paintChips();
  tagRow.append(tagLabel, tagChips, tagInput);
  detail.append(head, title, tagRow, bodyBlock, imageBlock);

  // Source reference card: every ref line jumps to its own message.
  if (item.sourceKind && item.sourceId && item.sourceRefs.length) {
    const source = document.createElement("div");
    source.className = "notes-source";
    const label = document.createElement("div");
    label.className = "notes-source-label";
    label.textContent = t("来自：{name}", { name: item.sourceName || t("聊天") });
    source.append(label);
    for (const ref of item.sourceRefs.slice(0, 6)) {
      const line = document.createElement("button");
      line.type = "button";
      line.className = "notes-source-ref";
      line.textContent = `${ref.sender}：${ref.preview}`;
      line.title = t("点击跳转到聊天记录");
      line.addEventListener(
        "click",
        () =>
          void gotoMessage({
            kind: item.sourceKind as string,
            id: item.sourceId as string,
            messageId: ref.messageId,
            name: item.sourceName || "",
          }).catch(() => notify(t("跳转失败"))),
      );
      source.append(line);
    }
    const jump = document.createElement("button");
    jump.className = "notes-source-jump";
    jump.textContent = t("查看上下文");
    jump.addEventListener("click", () => {
      const first = item.sourceRefs[0];
      if (!first) return;
      void gotoMessage({
        kind: item.sourceKind as string,
        id: item.sourceId as string,
        messageId: first.messageId,
        name: item.sourceName || "",
      }).catch(() => notify(t("跳转失败")));
    });
    source.append(jump);
    detail.append(source);
  }

  detail.append(reminderRow(item));

  const meta = document.createElement("div");
  meta.className = "notes-meta";
  meta.textContent = `${t("创建于")} ${stamp(item.createdAt)}`;
  detail.append(meta);
}

function toLocalInput(epoch: number): string {
  const date = new Date(epoch * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function reminderRow(item: NoteItem): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "notes-remind";
  const label = document.createElement("label");
  label.textContent = t("提醒");
  const input = document.createElement("input");
  input.type = "datetime-local";
  if (item.remindAt) input.value = toLocalInput(item.remindAt);
  const repeat = document.createElement("select");
  for (const [value, text] of [
    ["", t("不重复")],
    ["1800", t("每 30 分钟")],
    ["3600", t("每小时")],
    ["86400", t("每天")],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    repeat.append(option);
  }
  repeat.value = item.repeatIntervalSec ? String(item.repeatIntervalSec) : "";
  const save = (): void => {
    if (!input.value) {
      void patch(item, { clearReminder: true });
      return;
    }
    const epoch = Math.floor(new Date(input.value).getTime() / 1000);
    void patch(item, {
      remindAt: epoch,
      repeatIntervalSec: repeat.value ? Number(repeat.value) : null,
    });
  };
  input.addEventListener("change", save);
  repeat.addEventListener("change", save);
  wrap.append(label, input, repeat);
  if (item.remindAt || item.nextFireAt) {
    const state = document.createElement("span");
    state.className = "notes-remind-state";
    state.textContent = item.nextFireAt
      ? `${t("下次提醒")} ${stamp(item.nextFireAt)}`
      : t("提醒已触发");
    const snooze = document.createElement("button");
    snooze.className = "notes-pin";
    snooze.textContent = t("10 分钟后提醒");
    snooze.addEventListener("click", () => {
      void (async () => {
        const updated = await invoke<NoteItem>("v1_notes_snooze", {
          id: item.id,
          until: Math.floor(Date.now() / 1000) + 600,
        });
        const index = items.findIndex((entry) => entry.id === item.id);
        if (index >= 0) items[index] = updated;
        paint();
      })().catch((error) => notify(trError(error, t("保存失败"))));
    });
    wrap.append(state, snooze);
  }
  return wrap;
}

async function saveImageFile(
  item: NoteItem,
  file: File,
  repaint = true,
): Promise<NoteImage | null> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const subtype = file.type.split("/")[1] ?? "png";
    const extension = subtype === "jpeg" ? "jpg" : subtype;
    const image = await invoke<NoteImage>("v1_notes_save_image", {
      itemId: item.id,
      bytes,
      extension,
      fileName: file.name || null,
    });
    item.images.push(image);
    if (repaint) paintDetail();
    return image;
  } catch (error) {
    notify(trError(error, t("图片保存失败")));
    return null;
  }
}

async function addImageFromDialog(item: NoteItem): Promise<void> {
  const path = await openFileDialog({
    multiple: false,
    filters: [{ name: t("图片"), extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }],
  });
  if (typeof path !== "string") return;
  try {
    const image = await invoke<NoteImage>("v1_notes_attach_from_path", {
      itemId: item.id,
      path,
      fileName: null,
    });
    item.images.push(image);
    paintDetail();
  } catch (error) {
    notify(trError(error, t("图片保存失败")));
  }
}

async function pasteImageFromClipboard(item: NoteItem): Promise<void> {
  try {
    const clips = await navigator.clipboard.read();
    for (const clip of clips) {
      const type = clip.types.find((value) => value.startsWith("image/"));
      if (!type) continue;
      const blob = await clip.getType(type);
      await saveImageFile(item, new File([blob], `paste.${type.split("/")[1] ?? "png"}`, { type }));
      return;
    }
    notify(t("剪贴板里没有图片"));
  } catch (error) {
    notify(trError(error, t("粘贴失败")));
  }
}

async function togglePin(item: NoteItem): Promise<void> {
  try {
    if (item.pinDesktop) await invoke("v1_notes_close_sticky", { id: item.id });
    else await invoke("v1_notes_open_sticky", { id: item.id });
    const updated = await invoke<NoteItem | null>("v1_notes_get", { id: item.id });
    if (updated) {
      const index = items.findIndex((entry) => entry.id === item.id);
      if (index >= 0) items[index] = updated;
    }
    paint();
  } catch (error) {
    notify(trError(error, t("操作失败")));
  }
}

function scheduleSave(item: NoteItem): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void flushSave(item), 300);
}

async function flushSave(item: NoteItem): Promise<void> {
  window.clearTimeout(saveTimer);
  try {
    const updated = await invoke<NoteItem>("v1_notes_update", {
      id: item.id,
      patch: { title: item.title, body: item.body, tags: item.tags },
    });
    const index = items.findIndex((entry) => entry.id === item.id);
    if (index >= 0) items[index] = updated;
  } catch (error) {
    notify(trError(error, t("保存失败")));
  }
}

async function patch(item: NoteItem, changes: Record<string, unknown>): Promise<void> {
  try {
    const updated = await invoke<NoteItem>("v1_notes_update", { id: item.id, patch: changes });
    const index = items.findIndex((entry) => entry.id === item.id);
    if (index >= 0) items[index] = updated;
    paint();
  } catch (error) {
    notify(trError(error, t("保存失败")));
  }
}

async function toggleDone(item: NoteItem): Promise<void> {
  try {
    const updated = await invoke<NoteItem>("v1_notes_set_done", { id: item.id, done: !item.done });
    const index = items.findIndex((entry) => entry.id === item.id);
    if (index >= 0) items[index] = updated;
    paint();
  } catch (error) {
    notify(trError(error, t("保存失败")));
  }
}

async function remove(item: NoteItem): Promise<void> {
  if (!window.confirm(t("确定删除这条便签吗？图片会一并删除。"))) return;
  try {
    await invoke("v1_notes_delete", { id: item.id });
    items = items.filter((entry) => entry.id !== item.id);
    if (selectedId === item.id) selectedId = filtered()[0]?.id ?? null;
    paint();
  } catch (error) {
    notify(trError(error, t("删除失败")));
  }
}

async function removeImage(item: NoteItem, image: NoteImage): Promise<void> {
  try {
    await invoke("v1_notes_delete_image", { id: image.id });
    imageCache.delete(image.id);
    item.images = item.images.filter((entry) => entry.id !== image.id);
    paintDetail();
  } catch (error) {
    notify(trError(error, t("删除失败")));
  }
}

async function createQuickCapture(kind: "note" | "todo"): Promise<void> {
  const input = app.querySelector<HTMLInputElement>("#notes-capture");
  const draft = parseQuickCapture(input?.value ?? "");
  if (!draft) {
    notify(t("写点内容再记下"));
    input?.focus();
    return;
  }
  const preset = app.querySelector<HTMLSelectElement>("#notes-remind-preset")?.value ?? "";
  const remindAt = kind === "todo" ? reminderPresetEpoch(preset, Date.now() / 1000) : null;
  try {
    const item = await invoke<NoteItem>("v1_notes_create", {
      input: {
        kind,
        title: draft.title,
        body: draft.body,
        tags: draft.tags,
        remindAt,
      },
    });
    items.unshift(item);
    selectedId = item.id;
    filter = "all";
    activeTag = null;
    query = "";
    if (input) input.value = "";
    const search = app.querySelector<HTMLInputElement>("#notes-search");
    if (search) search.value = "";
    for (const node of app.querySelectorAll<HTMLElement>(".notes-filter")) {
      node.classList.toggle("selected", node.dataset.filter === "all");
    }
    const presetSelect = app.querySelector<HTMLSelectElement>("#notes-remind-preset");
    if (presetSelect) presetSelect.value = "";
    paint();
    notify(kind === "todo" ? t("待办已记下") : t("已记下，可以继续写"));
    input?.focus();
  } catch (error) {
    notify(trError(error, t("保存失败")));
  }
}

async function createNote(): Promise<void> {
  try {
    const item = await invoke<NoteItem>("v1_notes_create", { input: { kind: "note" } });
    items.unshift(item);
    selectedId = item.id;
    filter = "all";
    activeTag = null;
    paint();
    app.querySelector<HTMLInputElement>(".notes-title-input")?.focus();
  } catch (error) {
    notify(trError(error, t("创建失败")));
  }
}

function shell(): void {
  app.innerHTML = `
    <div class="notes-shell">
      <div class="notes-toolbar">
        <h1>${t("便签")}</h1>
        <div class="notes-capture">
          <input id="notes-capture" class="notes-capture-input" type="text" placeholder="${t("随手写一句，回车就记下（#标签 便于以后整理）")}" aria-label="${t("速记")}">
          <button type="button" class="notes-capture-btn" data-action="quick-capture">${t("记下")}</button>
          <button type="button" class="notes-capture-todo" data-action="quick-todo">${t("记待办")}</button>
          <select id="notes-remind-preset" class="notes-remind-preset" aria-label="${t("提醒时间")}">
            ${REMIND_PRESETS.map(
              (preset) => `<option value="${preset.value}">${t(preset.label)}</option>`,
            ).join("")}
          </select>
        </div>
      </div>
      <div class="notes-subbar">
        <input id="notes-search" class="notes-search" type="search" placeholder="${t("搜索标题、内容、标签")}" aria-label="${t("搜索便签")}">
        <div class="notes-filters" role="tablist">
          ${(["all", "note", "todo", "open"] as Filter[])
            .map(
              (value) =>
                `<button type="button" class="notes-filter${filter === value ? " selected" : ""}" data-filter="${value}">${
                  value === "all"
                    ? t("全部")
                    : value === "note"
                      ? t("便签")
                      : value === "todo"
                        ? t("待办")
                        : t("未完成")
                }</button>`,
            )
            .join("")}
        </div>
        <button type="button" class="notes-new" data-action="new">＋ ${t("空白便签")}</button>
      </div>
      <div id="notes-tag-filters" class="notes-tag-filters" aria-label="${t("按标签筛选")}"></div>
      <div class="notes-body">
        <div id="notes-list" class="notes-list"></div>
        <div id="notes-detail" class="notes-detail"></div>
      </div>
      <div class="notes-footer"><span id="notes-status" role="status"></span></div>
    </div>`;

  app.querySelector<HTMLInputElement>("#notes-capture")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void createQuickCapture("note");
  });
  app.querySelector('[data-action="quick-capture"]')?.addEventListener("click", () => {
    void createQuickCapture("note");
  });
  app.querySelector('[data-action="quick-todo"]')?.addEventListener("click", () => {
    void createQuickCapture("todo");
  });
  app.querySelector("#notes-search")?.addEventListener("input", (event) => {
    query = (event.target as HTMLInputElement).value.trim();
    paintList();
  });
  for (const button of app.querySelectorAll<HTMLButtonElement>(".notes-filter")) {
    button.addEventListener("click", () => {
      filter = (button.dataset.filter as Filter) || "all";
      for (const node of app.querySelectorAll<HTMLElement>(".notes-filter")) {
        node.classList.toggle("selected", node === button);
      }
      paintList();
    });
  }
  app.querySelector('[data-action="new"]')?.addEventListener("click", () => void createNote());
}

export async function runNotesWindow(): Promise<void> {
  if (!isTauri()) return;
  shell();
  // Pre-selection: ?id=<note id> on first open, event on later requests
  // (reminder popup "查看" jumps straight to the note).
  const initialId = new URLSearchParams(window.location.search).get("id");
  if (initialId) selectedId = initialId;
  void listen<{ id: string }>("qbird://notes-select", (event) => {
    selectedId = event.payload.id;
    if (!items.some((item) => item.id === selectedId)) void load();
    else paint();
  }).catch(() => undefined);
  // A desktop sticky can edit a note while this window stays open. Refresh the
  // list in place so focus in the detail editor is never stolen.
  void listen("qbird://notes-changed", () => {
    void invoke<NoteItem[]>("v1_notes_list")
      .then((fresh) => {
        items = fresh;
        paintTagFilters();
        paintList();
      })
      .catch(() => undefined);
  }).catch(() => undefined);
  // Flush the WAL when the window loses focus or closes: the editor's last
  // debounced write is also forced on blur, so nothing waits for a timer.
  window.addEventListener("blur", () => {
    const item = selected();
    if (item) void flushSave(item);
    void invoke("v1_notes_flush").catch(() => undefined);
  });
  window.addEventListener("beforeunload", () => {
    void invoke("v1_notes_flush").catch(() => undefined);
  });
  await load();
  // Opening notes from the chat should land on the quick-capture box, not on
  // a random old note: writing takes one keystroke without hunting for a form.
  if (!initialId) app.querySelector<HTMLInputElement>("#notes-capture")?.focus();
}
