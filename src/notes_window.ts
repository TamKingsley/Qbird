/// Standalone notes/todos center window (notes.html).
///
/// All state lives in the backend NoteStore: this window only renders and
/// autosaves. That keeps the feature crash-safe by construction (debounced
/// writes land in notes.db) and removable with the rest of the notes module.
import "./style.css";
import "./notes.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { t, trError } from "./i18n";
import { gotoMessage } from "./notes_bridge";
import { renderMarkdown } from "./markdown";
import { parseQuickCapture } from "./notes_quick_capture";
import { isRichBody, noteSnippet, unwrapRichHtml, wrapRichHtml } from "./notes_richtext";
import {
  createRichEditor,
  fileToThumbnailDataUrl,
  hydrateRichImages,
} from "./notes_richtext_editor";
import { showImage } from "./image_viewer";
import { showConfirm, showPrompt } from "./notes_dialog";
import pkg from "../package.json";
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

type Filter = "all" | "open";
type MainTab = "note" | "todo";
type LinkTarget = { kind: "direct" | "group"; id: string; name: string };
type NotesBackupImage = { id: string; fileName: string; dataUrl: string };
type NotesBackupItem = NoteItem & { embeddedImages: NotesBackupImage[] };
type NotesBackup = { version: 1; exportedAt: number; items: NotesBackupItem[] };
type LinkHit = {
  conversation_kind: string;
  conversation_id: string;
  conversation_name: string;
  message_id: string;
  sender: string;
  sender_name: string;
  body: string;
  created_at: number;
  kind: string;
};

const app = document.getElementById("app") as HTMLElement;
let items: NoteItem[] = [];
let selectedId: string | null = null;
let filter: Filter = "all";
let mainTab: MainTab = "note";
let activeTag: string | null = null;
let query = "";
let saveTimer = 0;
let statusText = "";
/** WYSIWYG is the only visible mode; source is a small advanced toggle. */
let showSource = false;
let linkTarget: LinkTarget | null = null;
let linkTab: "direct" | "group" = "direct";
let linkHits: LinkHit[] = [];
let linkSelected = new Set<string>();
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

function persistInlineImageSource(item: NoteItem, id: string, url: string): void {
  const escaped = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const safeId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const next = item.body.replace(
    new RegExp(`<img data-note-image="${safeId}"[^>]*>`, "g"),
    `<img data-note-image="${id}" src="${escaped}">`,
  );
  if (next !== item.body) {
    item.body = next;
    scheduleSave(item);
  }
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
    if (item.kind !== mainTab) return false;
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

function closeLinkPicker(): void {
  app.querySelector("#notes-link-overlay")?.remove();
}

function linkEmpty(node: HTMLElement, text: string): void {
  node.replaceChildren();
  const empty = document.createElement("p");
  empty.className = "notes-link-empty";
  empty.textContent = text;
  node.append(empty);
}

async function loadLinkConversations(modal: HTMLElement): Promise<void> {
  const list = modal.querySelector<HTMLElement>(".notes-link-convs");
  if (!list) return;
  list.replaceChildren();
  try {
    if (linkTab === "direct") {
      const contacts =
        await invoke<{ fingerprint: string; display_name: string; remark: string | null }[]>(
          "v1_list_contacts",
        );
      for (const contact of contacts) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "notes-link-conv";
        button.textContent = contact.remark || contact.display_name;
        button.addEventListener("click", () => {
          linkTarget = { kind: "direct", id: contact.fingerprint, name: button.textContent ?? "" };
          linkHits = [];
          linkSelected.clear();
          for (const node of list.querySelectorAll(".notes-link-conv")) {
            node.classList.toggle("selected", node === button);
          }
          void runLinkSearch(modal);
        });
        list.append(button);
      }
    } else {
      const groups = await invoke<{ id: string; name: string }[]>("v1_list_groups");
      for (const group of groups) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "notes-link-conv";
        button.textContent = group.name;
        button.addEventListener("click", () => {
          linkTarget = { kind: "group", id: group.id, name: group.name };
          linkHits = [];
          linkSelected.clear();
          for (const node of list.querySelectorAll(".notes-link-conv")) {
            node.classList.toggle("selected", node === button);
          }
          void runLinkSearch(modal);
        });
        list.append(button);
      }
    }
    if (!list.children.length) linkEmpty(list, t("暂无可选会话"));
  } catch {
    linkEmpty(list, t("读取会话失败"));
  }
}

function renderLinkHits(modal: HTMLElement): void {
  const hitsNode = modal.querySelector<HTMLElement>(".notes-link-hits");
  const preview = modal.querySelector<HTMLElement>(".notes-link-preview");
  if (!hitsNode || !preview) return;
  hitsNode.replaceChildren();
  preview.replaceChildren();
  for (const hit of linkHits) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `notes-link-hit${linkSelected.has(hit.message_id) ? " selected" : ""}`;
    const previewText = hit.body.replace(/\s+/g, " ").slice(0, 60);
    row.textContent = `${hit.sender_name}：${previewText}`;
    row.addEventListener("click", () => {
      if (linkSelected.has(hit.message_id)) linkSelected.delete(hit.message_id);
      else linkSelected.add(hit.message_id);
      renderLinkHits(modal);
    });
    hitsNode.append(row);
  }
  if (!linkHits.length)
    linkEmpty(hitsNode, linkTarget ? t("没有匹配的记录") : t("先选一个好友或群"));
  for (const hit of linkHits.filter((entry) => linkSelected.has(entry.message_id))) {
    const card = document.createElement("div");
    card.className = "notes-link-card";
    const label = document.createElement("div");
    label.className = "notes-link-card-label";
    label.textContent = `${t("来自")} · ${linkTarget?.name ?? hit.conversation_name}`;
    const body = document.createElement("div");
    body.className = "notes-link-card-body";
    body.textContent = `${hit.sender_name}：${hit.body.replace(/\s+/g, " ")}`;
    const jump = document.createElement("button");
    jump.type = "button";
    jump.className = "notes-source-jump";
    jump.textContent = t("跳转原消息");
    jump.addEventListener("click", () => {
      void gotoMessage({
        kind: hit.conversation_kind,
        id: hit.conversation_id,
        messageId: hit.message_id,
        name: hit.conversation_name,
      }).catch(() => notify(t("跳转失败")));
    });
    card.append(label, body, jump);
    preview.append(card);
  }
  if (!preview.children.length) linkEmpty(preview, t("勾选记录后在这里预览"));
}

async function runLinkSearch(modal: HTMLElement): Promise<void> {
  const hitsNode = modal.querySelector<HTMLElement>(".notes-link-hits");
  const query =
    modal.querySelector<HTMLInputElement>(".notes-link-search-input")?.value.trim() ?? "";
  if (!hitsNode) return;
  if (!linkTarget) {
    linkEmpty(hitsNode, t("先选一个好友或群"));
    return;
  }
  if (!query) {
    // Recent messages are loaded directly so an unverified contact (which the
    // cross-conversation search filters out) still shows its records here.
    try {
      const target = linkTarget;
      const recent =
        target.kind === "direct"
          ? await invoke<
              { id: string; sender: string; body: string; created_at: number; kind: string }[]
            >("v1_list_messages", { peer: target.id, limit: 50, offset: 0 })
          : await invoke<
              { id: string; sender_name: string; body: string; created_at: number; kind: string }[]
            >("v1_list_group", { groupId: target.id, limit: 50, before: null });
      linkHits = recent.map((message) => ({
        conversation_kind: target.kind,
        conversation_id: target.id,
        conversation_name: target.name,
        message_id: message.id,
        sender: "",
        sender_name: "sender_name" in message ? message.sender_name : message.sender,
        body: message.body,
        created_at: message.created_at,
        kind: message.kind,
      }));
      linkSelected.clear();
      renderLinkHits(modal);
      return;
    } catch {
      // Fall through to the filtered search; it may still work for this peer.
    }
  }
  try {
    linkHits = await invoke<LinkHit[]>("v1_search_all", {
      query,
      category: "all",
      conversationKind: linkTarget.kind,
      conversationId: linkTarget.id,
      limit: 50,
      offset: 0,
    });
    linkSelected.clear();
    renderLinkHits(modal);
  } catch {
    linkEmpty(hitsNode, t("搜索失败"));
  }
}

async function openLinkPicker(item: NoteItem): Promise<void> {
  closeLinkPicker();
  linkTarget = null;
  linkHits = [];
  linkSelected.clear();
  linkTab = "direct";
  const overlay = document.createElement("div");
  overlay.id = "notes-link-overlay";
  overlay.className = "notes-link-overlay";
  overlay.innerHTML = `
    <div class="notes-link-modal">
      <div class="notes-link-head"><strong>${t("关联对话")}</strong><button type="button" data-action="link-close">×</button></div>
      <div class="notes-link-tabs">
        <button type="button" data-tab="direct">${t("好友")}</button>
        <button type="button" data-tab="group">${t("群")}</button>
      </div>
      <input class="notes-link-search-input" type="search" placeholder="${t("搜索消息，留空显示最近记录")}" aria-label="${t("搜索消息")}">
      <div class="notes-link-columns">
        <div><div class="notes-link-label">${t("会话")}</div><div class="notes-link-convs"></div></div>
        <div><div class="notes-link-label">${t("记录")}</div><div class="notes-link-hits"></div></div>
        <div><div class="notes-link-label">${t("预览")}</div><div class="notes-link-preview"></div></div>
      </div>
      <div class="notes-link-foot">
        <button type="button" data-action="link-cancel">${t("取消")}</button>
        <button type="button" data-action="link-confirm">${t("添加关联")}</button>
      </div>
    </div>`;
  app.append(overlay);
  overlay.querySelector('[data-action="link-close"]')?.addEventListener("click", closeLinkPicker);
  overlay.querySelector('[data-action="link-cancel"]')?.addEventListener("click", closeLinkPicker);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) closeLinkPicker();
  });
  for (const tab of overlay.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    tab.addEventListener("click", () => {
      linkTab = tab.dataset.tab === "group" ? "group" : "direct";
      linkTarget = null;
      linkHits = [];
      linkSelected.clear();
      for (const node of overlay.querySelectorAll(".notes-link-tabs button")) {
        node.classList.toggle("selected", node === tab);
      }
      void loadLinkConversations(overlay);
      void runLinkSearch(overlay);
    });
  }
  let searchTimer = 0;
  overlay
    .querySelector<HTMLInputElement>(".notes-link-search-input")
    ?.addEventListener("input", () => {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => void runLinkSearch(overlay), 250);
    });
  overlay.querySelector('[data-action="link-confirm"]')?.addEventListener("click", () => {
    if (!linkTarget) {
      notify(t("先选一个好友或群"));
      return;
    }
    const refs = linkHits
      .filter((hit) => linkSelected.has(hit.message_id))
      .map((hit) => ({
        messageId: hit.message_id,
        sender: hit.sender_name,
        ts: hit.created_at,
        preview: hit.body.replace(/\s+/g, " ").slice(0, 40),
      }));
    if (!refs.length) {
      notify(t("至少选一条记录"));
      return;
    }
    void (async () => {
      const target = linkTarget;
      if (!target) return;
      await patch(item, {
        sourceKind: target.kind,
        sourceId: target.id,
        sourceName: target.name,
        sourceRefs: refs,
      });
      closeLinkPicker();
      notify(t("已关联对话"));
    })().catch(() => notify(t("关联失败")));
  });
  overlay.querySelector(".notes-link-tabs [data-tab='direct']")?.classList.add("selected");
  await loadLinkConversations(overlay);
  renderLinkHits(overlay);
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
      ? t("没有匹配的内容")
      : mainTab === "todo"
        ? t("在上方写一句，回车就能记一条提醒")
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
  const link = document.createElement("button");
  link.className = "notes-pin";
  link.textContent = t("关联对话");
  link.addEventListener("click", () => void openLinkPicker(item));
  head.append(spacer, link, pin, del);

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
  // One editing surface only. Source view is an advanced link, not a mode tab.
  const bodyBlock = document.createElement("div");
  bodyBlock.className = "notes-body-block";
  const bodyTools = document.createElement("div");
  bodyTools.className = "notes-body-tools";
  const sourceLink = document.createElement("button");
  sourceLink.type = "button";
  sourceLink.className = "notes-source-link";
  sourceLink.textContent = showSource ? t("返回图文") : t("查看源码");
  sourceLink.addEventListener("click", () => {
    void flushSave(item);
    showSource = !showSource;
    paintDetail();
  });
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
  bodyTools.append(fontSelect, sourceLink);
  const font = fontStack(readNoteFont(item.id));
  if (!showSource) {
    let html = isRichBody(item.body) ? unwrapRichHtml(item.body) : renderMarkdown(item.body);
    // Old notes kept images as separate attachments; surface them inline so
    // the attachment strip is no longer needed in the editing surface.
    for (const image of item.images) {
      if (!html.includes(`data-note-image="${image.id}"`)) {
        html += `<img data-note-image="${image.id}">`;
      }
    }
    const rich = createRichEditor({
      html,
      onChange: (next) => {
        item.body = wrapRichHtml(next);
        scheduleSave(item);
      },
      onImage: async (file) => {
        const image = await saveImageFile(item, file, false);
        if (!image) return null;
        return { id: image.id, dataUrl: await fileToThumbnailDataUrl(file) };
      },
      onImageClick: (url) => void showImage(url),
      placeholder: t("直接输入文字，粘贴或拖入图片即可图文混排"),
    });
    rich.style.fontFamily = font;
    bodyBlock.append(rich);
    void hydrateRichImages(rich, loadInlineImage, (id, url) =>
      persistInlineImageSource(item, id, url),
    );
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
  detail.append(head, title, tagRow, bodyBlock);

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

  if (mainTab === "todo") detail.append(reminderRow(item));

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
  if (!(await showConfirm(t("确定删除这条便签吗？图片会一并删除。")))) return;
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
    const item = await invoke<NoteItem>("v1_notes_create", { input: { kind: mainTab } });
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

function backupFileName(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `qbird-notes-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.json`;
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("invalid image data");
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function localFingerprint(): Promise<string> {
  return invoke<string>("identity_fingerprint");
}

async function exportNotesBackup(): Promise<void> {
  try {
    const password = await showPrompt({
      message: t("dataArchive.setPasswordNotes"),
      password: true,
    });
    if (password === null) return;
    if (password.length < 8) {
      notify(t("dataArchive.passwordShort"));
      return;
    }
    const path = await saveFileDialog({
      defaultPath: backupFileName().replace(/\.json$/, ".qnote"),
      filters: [{ name: t("Qbird 便签备份"), extensions: ["qnote"] }],
    });
    if (typeof path !== "string") return;
    const backupItems: NotesBackupItem[] = [];
    for (const item of items) {
      const embeddedImages: NotesBackupImage[] = [];
      for (const image of item.images) {
        try {
          const preview = await invoke<{ data_url: string } | null>("v1_notes_image", {
            imageId: image.id,
          });
          if (preview) {
            embeddedImages.push({
              id: image.id,
              fileName: image.fileName,
              dataUrl: preview.data_url,
            });
          }
        } catch {
          // Skip images whose file is missing; keep the note itself.
        }
      }
      backupItems.push({ ...item, embeddedImages });
    }
    const backup: NotesBackup = {
      version: 1,
      exportedAt: Math.floor(Date.now() / 1000),
      items: backupItems,
    };
    const fingerprint = await localFingerprint();
    await invoke("v1_data_archive_export", {
      password,
      path,
      kind: "notes",
      exporter: fingerprint,
      payload: JSON.stringify(backup),
    });
    notify(
      `${t("已导出 {n} 条便签与提醒", { n: backupItems.length })}；${t("dataArchive.boundHint")}`,
    );
  } catch (error) {
    notify(trError(error, t("导出失败")));
  }
}

async function importNotesBackup(): Promise<void> {
  try {
    const path = await openFileDialog({
      multiple: false,
      filters: [{ name: t("Qbird 便签备份"), extensions: ["qnote"] }],
    });
    if (typeof path !== "string") return;
    if (!(await showConfirm(t("导入会追加便签与提醒，不会覆盖现有数据，继续吗？")))) return;
    let raw: string;
    if (path.toLowerCase().endsWith(".qnote")) {
      const password = await showPrompt({
        message: t("dataArchive.enterPassword"),
        password: true,
      });
      if (password === null) return;
      // The backend verifies the exporter fingerprint before returning any payload.
      const info = await invoke<{ payload: string }>("v1_data_archive_import", {
        password,
        path,
        kind: "notes",
      });
      raw = info.payload;
    } else {
      throw new Error(t("dataArchive.legacyRejected"));
    }
    const backup = JSON.parse(raw) as NotesBackup;
    if (backup.version !== 1 || !Array.isArray(backup.items)) throw new Error("invalid backup");
    for (const saved of backup.items) {
      const item = await invoke<NoteItem>("v1_notes_create", {
        input: {
          kind: saved.kind,
          title: saved.title,
          body: saved.body,
          tags: saved.tags,
          color: saved.color,
          sourceKind: saved.sourceKind,
          sourceId: saved.sourceId,
          sourceName: saved.sourceName,
          sourceRefs: saved.sourceRefs,
          remindAt: saved.remindAt,
          repeatIntervalSec: saved.repeatIntervalSec,
        },
      });
      let body = saved.body;
      for (const image of saved.embeddedImages ?? []) {
        try {
          const extension = image.dataUrl.match(/^data:image\/(\w+)/)?.[1] ?? "png";
          const created = await invoke<NoteImage>("v1_notes_save_image", {
            itemId: item.id,
            bytes: dataUrlToBytes(image.dataUrl),
            extension: extension === "jpeg" ? "jpg" : extension,
            fileName: image.fileName,
          });
          body = body.split(image.id).join(created.id);
        } catch {
          // Keep the original reference if one image cannot be restored.
        }
      }
      if (body !== saved.body) {
        await invoke("v1_notes_update", { id: item.id, patch: { body } });
      }
      if (saved.done) await invoke("v1_notes_set_done", { id: item.id, done: true });
    }
    await load();
    notify(t("已导入 {n} 条便签与提醒", { n: backup.items.length }));
  } catch (error) {
    notify(trError(error, t("导入失败")));
  }
}

function updateShellChrome(): void {
  for (const tab of app.querySelectorAll<HTMLElement>(".notes-main-tab")) {
    tab.classList.toggle("selected", tab.dataset.tab === mainTab);
  }
  const capture = app.querySelector<HTMLButtonElement>('[data-action="quick-capture"]');
  if (capture) capture.textContent = mainTab === "todo" ? t("记提醒") : t("记下");
  const newButton = app.querySelector<HTMLButtonElement>('[data-action="new"]');
  if (newButton) newButton.textContent = `＋ ${mainTab === "todo" ? t("空白提醒") : t("空白便签")}`;
  const preset = app.querySelector<HTMLSelectElement>("#notes-remind-preset");
  if (preset) preset.hidden = mainTab !== "todo";
}

function shell(): void {
  app.innerHTML = `
    <div class="notes-shell">
      <div class="notes-toolbar">
        <div class="notes-capture">
          <input id="notes-capture" class="notes-capture-input" type="text" placeholder="${t("随手写一句，回车就记下（#标签 便于以后整理）")}" aria-label="${t("速记")}">
          <button type="button" class="notes-capture-btn" data-action="quick-capture">${mainTab === "todo" ? t("记提醒") : t("记下")}</button>
          <select id="notes-remind-preset" class="notes-remind-preset" aria-label="${t("提醒时间")}">
            ${REMIND_PRESETS.map(
              (preset) => `<option value="${preset.value}">${t(preset.label)}</option>`,
            ).join("")}
          </select>
        </div>
      </div>
      <div class="notes-main-tabs" role="tablist">
        <button type="button" class="notes-main-tab${mainTab === "note" ? " selected" : ""}" data-tab="note">${t("便签")}</button>
        <button type="button" class="notes-main-tab${mainTab === "todo" ? " selected" : ""}" data-tab="todo">${t("提醒")}</button>
      </div>
      <div class="notes-subbar">
        <input id="notes-search" class="notes-search" type="search" placeholder="${t("搜索标题、内容、标签")}" aria-label="${t("搜索便签")}">
        <div class="notes-filters" role="tablist">
          ${(["all", "open"] as Filter[])
            .map(
              (value) =>
                `<button type="button" class="notes-filter${filter === value ? " selected" : ""}" data-filter="${value}">${
                  value === "all" ? t("全部") : t("未完成")
                }</button>`,
            )
            .join("")}
        </div>
        <button type="button" class="notes-new" data-action="new">＋ ${mainTab === "todo" ? t("空白提醒") : t("空白便签")}</button>
      </div>
      <div id="notes-tag-filters" class="notes-tag-filters" aria-label="${t("按标签筛选")}"></div>
      <div class="notes-body">
        <div id="notes-list" class="notes-list"></div>
        <div id="notes-detail" class="notes-detail"></div>
      </div>
      <div class="notes-footer">
        <span id="notes-status" role="status"></span>
        <div class="notes-footer-actions">
          <button type="button" data-action="notes-export" title="${t("dataArchive.boundHint")}">${t("导出备份")}</button>
          <button type="button" data-action="notes-import" title="${t("dataArchive.legacyRejected")}">${t("导入备份")}</button>
          <span class="notes-version" title="${t("当前版本")}">${pkg.version}</span>
        </div>
      </div>
    </div>`;

  app.querySelector<HTMLInputElement>("#notes-capture")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void createQuickCapture(mainTab);
  });
  app.querySelector('[data-action="quick-capture"]')?.addEventListener("click", () => {
    void createQuickCapture(mainTab);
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
  for (const tab of app.querySelectorAll<HTMLButtonElement>(".notes-main-tab")) {
    tab.addEventListener("click", () => {
      const next = tab.dataset.tab === "todo" ? "todo" : "note";
      if (next === mainTab) return;
      mainTab = next;
      filter = "all";
      activeTag = null;
      selectedId = null;
      updateShellChrome();
      paint();
      app.querySelector<HTMLInputElement>("#notes-capture")?.focus();
    });
  }
  app.querySelector('[data-action="new"]')?.addEventListener("click", () => void createNote());
  app
    .querySelector('[data-action="notes-export"]')
    ?.addEventListener("click", () => void exportNotesBackup());
  app
    .querySelector('[data-action="notes-import"]')
    ?.addEventListener("click", () => void importNotesBackup());
  updateShellChrome();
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
