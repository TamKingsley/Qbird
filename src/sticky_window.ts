/// Desktop-sticky window for one pinned note (sticky.html?id=<note id>).
///
/// Frameless (decorations off) with an explicitly draggable title bar, a
/// pushpin that unpins the note, and an edge-dock mode: drag to a screen edge
/// (or press 贴边) to slide almost entirely off-screen; hovering the thin tab
/// brings the note back. Dock state is per-note and survives restarts.
import "./style.css";
import "./notes.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { currentMonitor } from "@tauri-apps/api/window";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { t } from "./i18n";
import { toolIcon } from "./ui_icons";
import { showImage } from "./image_viewer";
import { gotoMessage, openNotesWindow } from "./notes_bridge";
import { renderMarkdown } from "./markdown";
import { clamp, revealPosition, type Edge } from "./sticky_dock";
import { NOTE_FONTS, fontStack, readNoteFont, writeNoteFont } from "./notes_prefs";
import { isRichBody, unwrapRichHtml, wrapRichHtml } from "./notes_richtext";
import {
  createRichEditor,
  fileToThumbnailDataUrl,
  hydrateRichImages,
} from "./notes_richtext_editor";

type SourceRef = { messageId: string; sender: string; ts: number; preview: string };
type NoteImage = { id: string; fileName: string; path: string };
type NoteItem = {
  id: string;
  kind: "note" | "todo";
  title: string;
  body: string;
  done: boolean;
  sourceKind: string | null;
  sourceId: string | null;
  sourceName: string | null;
  sourceRefs: SourceRef[];
  images: NoteImage[];
  color: string;
};

const TAB = 26;
const app = document.getElementById("app") as HTMLElement;
const id = new URLSearchParams(window.location.search).get("id") ?? "";
const dockKey = `qbird.notes.dock.${id}`;
const restoreKey = `qbird.notes.restore.${id}`;
const onTopKey = `qbird.notes.ontop.${id}`;
const opacityKey = `qbird.notes.opacity.${id}`;
const STICKY_COLORS = [
  ["cream", "米白"],
  ["mint", "薄荷"],
  ["sky", "雾蓝"],
  ["lilac", "淡紫"],
  ["sand", "浅灰"],
] as const;

function readOnTop(): boolean {
  try {
    const raw = localStorage.getItem(onTopKey);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

function writeOnTop(onTop: boolean): void {
  try {
    localStorage.setItem(onTopKey, onTop ? "1" : "0");
  } catch {
    /* ignore */
  }
}

function readOpacity(): number {
  try {
    const raw = Number(localStorage.getItem(opacityKey));
    return Number.isFinite(raw) && raw >= 0.55 && raw <= 1 ? raw : 1;
  } catch {
    return 1;
  }
}

function writeOpacity(value: number): void {
  try {
    localStorage.setItem(opacityKey, String(value));
  } catch {
    /* storage disabled: keep the choice for this session only */
  }
}

let note: NoteItem | null = null;
let opacity = readOpacity();
let styleOpen = false;
let editing = false;
let richDirty = false;
let saveTimer = 0;
let onTop = true;
let dock: Edge | null = null;
let revealed = false;
let programmatic = false;
let geometryTimer = 0;
let leaveTimer = 0;
/** When true the note is animating dock <-> reveal; hover/move events are noise. */
let transitioning = false;
/** Window moves under the cursor can fire synthetic mouseenter/leave; ignore them briefly. */
let hoverGuardUntil = 0;

function guardHover(ms = 600): void {
  hoverGuardUntil = Date.now() + ms;
}

function hoveringBlocked(): boolean {
  return transitioning || programmatic || Date.now() < hoverGuardUntil;
}

function readDock(): Edge | null {
  try {
    const raw = localStorage.getItem(dockKey);
    return raw === "left" || raw === "right" || raw === "top" || raw === "bottom" ? raw : null;
  } catch {
    return null;
  }
}

function writeDock(edge: Edge | null): void {
  try {
    if (edge) localStorage.setItem(dockKey, edge);
    else localStorage.removeItem(dockKey);
  } catch {
    // Storage disabled: dock still works for this session.
  }
}

function readRestore(): { x: number; y: number } | null {
  try {
    const raw = localStorage.getItem(restoreKey);
    if (!raw) return null;
    const value = JSON.parse(raw) as { x: number; y: number };
    return Number.isFinite(value.x) && Number.isFinite(value.y) ? value : null;
  } catch {
    return null;
  }
}

function writeRestore(x: number, y: number): void {
  try {
    localStorage.setItem(restoreKey, JSON.stringify({ x, y }));
  } catch {
    /* ignore */
  }
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function bodyHtml(body: string): string {
  return isRichBody(body) ? unwrapRichHtml(body) : renderMarkdown(body);
}

function persistStickyImageSource(item: NoteItem, id: string, url: string): void {
  const escaped = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const safeId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const next = item.body.replace(
    new RegExp(`<img data-note-image="${safeId}"[^>]*>`, "g"),
    `<img data-note-image="${id}" src="${escaped}">`,
  );
  if (next !== item.body) {
    item.body = next;
    richDirty = true;
    scheduleStickySave();
  }
}

async function loadStickyImage(id: string): Promise<string | null> {
  try {
    const preview = await invoke<{ data_url: string } | null>("v1_notes_image", { imageId: id });
    return preview?.data_url ?? null;
  } catch {
    return null;
  }
}

function paint(item: NoteItem): void {
  app.innerHTML = `
    <div class="sticky-shell${item.done ? " done" : ""}" id="sticky-shell" data-color="${escapeText(item.color || "cream")}" style="opacity:${opacity}">
      <div class="sticky-bar" id="sticky-bar">
        <span class="sticky-bar-title"><span class="sticky-kind-icon">${toolIcon(item.kind === "todo" ? "todo" : "note")}</span>${escapeText(item.title || "未命名")}</span>
        <button type="button" class="sticky-bar-text-btn" data-action="style" title="${t("颜色与透明度")}">${t("样式")}</button>
        <button type="button" class="sticky-bar-text-btn" data-action="edit" title="${t("直接编辑便签内容")}">${editing ? t("完成") : t("编辑")}</button>
        <button type="button" class="sticky-bar-btn" data-action="ontop" aria-label="" title="">${toolIcon(onTop ? "pin" : "pinOff")}</button>
        <button type="button" class="sticky-bar-btn" data-action="dock" aria-label="${t("贴边隐藏 / 展开")}" title="${t("贴边隐藏 / 展开")}">${toolIcon(dock ? "undock" : "dock")}</button>
        <button type="button" class="sticky-bar-btn" data-action="open" aria-label="${t("在便签中心打开")}" title="${t("在便签中心打开")}">↗</button>
        <button type="button" class="sticky-bar-btn" data-action="unpin" aria-label="${t("取消钉住并关闭")}" title="${t("取消钉住并关闭")}">${toolIcon("close")}</button>
      </div>
      ${
        styleOpen
          ? `<div class="sticky-style-panel">
              <div class="sticky-style-row"><span>${t("颜色")}</span><div class="sticky-swatches">${STICKY_COLORS.map(
                ([value, label]) =>
                  `<button type="button" class="sticky-swatch${(item.color || "cream") === value ? " selected" : ""}" data-color="${value}" title="${escapeText(label)}" aria-label="${escapeText(label)}"></button>`,
              ).join("")}</div></div>
              <label class="sticky-style-row"><span>${t("字体")}</span><select id="sticky-font">${NOTE_FONTS.map(
                (font) =>
                  `<option value="${font.value}"${(readNoteFont(item.id) || "") === font.value ? " selected" : ""}>${t(font.label)}</option>`,
              ).join("")}</select></label>
              <label class="sticky-style-row"><span>${t("透明度")}</span><input id="sticky-opacity" type="range" min="0.55" max="1" step="0.05" value="${opacity}"><span class="sticky-opacity-value">${Math.round(opacity * 100)}%</span></label>
            </div>`
          : ""
      }
      <div class="sticky-body">
        ${
          editing
            ? `<div id="sticky-rich-host"></div><span class="sticky-edit-hint">${t("自动保存，Ctrl+Enter 完成")}</span>`
            : `<div class="sticky-text md-body">${bodyHtml(item.body)}</div>`
        }
        ${item.images.length && !isRichBody(item.body) ? `<div class="sticky-images">${item.images.map((image) => `<img data-image="${image.id}" alt="${escapeText(image.fileName)}">`).join("")}</div>` : ""}
        ${
          item.sourceKind && item.sourceId && item.sourceRefs.length
            ? `<button type="button" class="sticky-source" data-action="jump" title="${t("打开对应聊天并定位到这条消息")}"><span class="sticky-source-label">${t("跳转到对话")} · ${escapeText(item.sourceName || t("聊天"))}</span><span class="sticky-source-preview">${escapeText(item.sourceRefs[0]?.preview ?? "")}</span></button>`
            : ""
        }
      </div>
    </div>`;

  const shell = app.querySelector<HTMLElement>("#sticky-shell");
  shell?.style.setProperty("--note-font", fontStack(readNoteFont(item.id)));
  app.querySelector<HTMLSelectElement>("#sticky-font")?.addEventListener("change", (event) => {
    const value = (event.target as HTMLSelectElement).value;
    writeNoteFont(item.id, value);
    shell?.style.setProperty("--note-font", fontStack(value));
  });
  const richHost = app.querySelector<HTMLElement>("#sticky-rich-host");
  if (richHost) {
    richDirty = false;
    let html = isRichBody(item.body) ? unwrapRichHtml(item.body) : renderMarkdown(item.body);
    for (const image of item.images) {
      if (!html.includes(`data-note-image="${image.id}"`)) {
        html += `<img data-note-image="${image.id}">`;
      }
    }
    const rich = createRichEditor({
      html,
      onChange: (html) => {
        // Keep the saved copy untouched until the backend confirms the write.
        item.body = wrapRichHtml(html);
        richDirty = true;
        scheduleStickySave();
      },
      onImage: async (file) => {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const subtype = file.type.split("/")[1] ?? "png";
          const image = await invoke<NoteImage>("v1_notes_save_image", {
            itemId: item.id,
            bytes,
            extension: subtype === "jpeg" ? "jpg" : subtype,
            fileName: file.name || null,
          });
          item.images.push(image);
          return { id: image.id, dataUrl: await fileToThumbnailDataUrl(file, 960) };
        } catch {
          return null;
        }
      },
      onImageClick: (url) => void showImage(url),
      placeholder: t("直接输入文字，粘贴或拖入图片…"),
    });
    richHost.append(rich);
    const area = rich.querySelector<HTMLElement>(".rich-area");
    const closeStylePanel = (): void => {
      if (!styleOpen) return;
      styleOpen = false;
      app.querySelector(".sticky-style-panel")?.remove();
    };
    area?.addEventListener("mousedown", closeStylePanel);
    area?.addEventListener("focus", closeStylePanel);
    area?.addEventListener("blur", () => void flushStickySave());
    area?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      void flushStickySave().then(() => {
        editing = false;
        paint(item);
      });
    });
    void hydrateRichImages(rich, loadStickyImage, (id, url) =>
      persistStickyImageSource(item, id, url),
    );
  }
  void hydrateRichImages(app, loadStickyImage, (id, url) =>
    persistStickyImageSource(item, id, url),
  ).then(() => {
    for (const image of app.querySelectorAll<HTMLImageElement>(
      ".sticky-text img[data-note-image]",
    )) {
      image.addEventListener("click", () => void showImage(image.src));
    }
  });
  app.querySelector('[data-action="edit"]')?.addEventListener("click", () => void toggleEdit());
  app.querySelector('[data-action="style"]')?.addEventListener("click", () => {
    styleOpen = !styleOpen;
    paint(item);
  });
  for (const swatch of app.querySelectorAll<HTMLButtonElement>(".sticky-swatch")) {
    swatch.addEventListener("click", () => {
      const value = swatch.dataset.color;
      if (value && value !== (item.color || "cream")) void setColor(item, value);
    });
  }
  const opacityInput = app.querySelector<HTMLInputElement>("#sticky-opacity");
  opacityInput?.addEventListener("input", () => {
    opacity = Number(opacityInput.value);
    writeOpacity(opacity);
    const shell = app.querySelector<HTMLElement>("#sticky-shell");
    if (shell) shell.style.opacity = String(opacity);
    const label = app.querySelector<HTMLElement>(".sticky-opacity-value");
    if (label) label.textContent = `${Math.round(opacity * 100)}%`;
  });
  for (const image of item.images) {
    void invoke<{ data_url: string } | null>("v1_notes_image", { imageId: image.id }).then(
      (preview) => {
        const node = app.querySelector<HTMLImageElement>(`[data-image="${image.id}"]`);
        if (preview && node) {
          node.src = preview.data_url;
          node.addEventListener("click", () => void showImage(preview.data_url));
        }
      },
    );
  }
  app.querySelector('[data-action="open"]')?.addEventListener("click", () => {
    void openNotesWindow(item.id).catch(() => undefined);
  });
  app.querySelector('[data-action="ontop"]')?.addEventListener("click", () => void toggleOnTop());
  const unpin = (): void => {
    void invoke("v1_notes_close_sticky", { id: item.id }).catch(() => undefined);
  };
  app.querySelector('[data-action="unpin"]')?.addEventListener("click", unpin);
  app.querySelector('[data-action="dock"]')?.addEventListener("click", () => void toggleDock());
  app.querySelector('[data-action="jump"]')?.addEventListener("click", () => {
    const first = item.sourceRefs[0];
    if (!first || !item.sourceKind || !item.sourceId) return;
    // Backend raises the main window and emits the jump event; frontend-only
    // emitTo could be lost when the main window is hidden in the tray.
    void invoke("v1_notes_goto_message", {
      kind: item.sourceKind,
      id: item.sourceId,
      messageId: first.messageId,
      name: item.sourceName || "",
    }).catch(() => undefined);
  });

  // Explicit drag: Tauri's drag-region attribute is unreliable when nested
  // spans cover the bar; startDragging() always works on a frameless window.
  app.querySelector("#sticky-bar")?.addEventListener("mousedown", (event) => {
    if ((event.target as HTMLElement).closest("button")) return;
    void getCurrentWebviewWindow()
      .startDragging()
      .catch(() => undefined);
  });
  paintDockState();
  paintOnTopState();
}

async function setColor(item: NoteItem, color: string): Promise<void> {
  try {
    const updated = await invoke<NoteItem>("v1_notes_update", {
      id: item.id,
      patch: { color },
    });
    item.color = updated.color;
    if (note?.id === item.id) note.color = updated.color;
    paint(item);
    await emit("qbird://notes-changed");
  } catch {
    // Colour is cosmetic only: keep the current look if the write fails.
  }
}

function scheduleStickySave(): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void flushStickySave(), 300);
}

async function flushStickySave(): Promise<void> {
  window.clearTimeout(saveTimer);
  if (!note || !richDirty) return;
  const area = app.querySelector<HTMLElement>(".rich-area");
  if (!area) return;
  const body = wrapRichHtml(area.innerHTML);
  if (body === note.body) {
    richDirty = false;
    return;
  }
  try {
    const updated = await invoke<NoteItem>("v1_notes_update", {
      id: note.id,
      patch: { body },
    });
    note.body = updated.body;
    richDirty = false;
    // Let an open notes center refresh its list without stealing editor focus.
    await emit("qbird://notes-changed");
  } catch {
    // Keep the local text and retry on the next edit; never lose what was typed.
    richDirty = true;
  }
}

function toggleEdit(): void {
  const item = note;
  if (!item) return;
  if (!editing) {
    editing = true;
    paint(item);
    app.querySelector<HTMLTextAreaElement>("#sticky-edit")?.focus();
    return;
  }
  void flushStickySave().then(() => {
    editing = false;
    paint(item);
  });
}

function paintOnTopState(): void {
  const button = app.querySelector<HTMLButtonElement>('[data-action="ontop"]');
  if (!button) return;
  const label = t(onTop ? "便签取消置顶" : "便签置顶");
  button.innerHTML = toolIcon(onTop ? "pin" : "pinOff");
  button.setAttribute("aria-label", label);
  button.title = label;
  button.classList.toggle("active", onTop);
}

async function toggleOnTop(): Promise<void> {
  onTop = !onTop;
  writeOnTop(onTop);
  paintOnTopState();
  try {
    await invoke("v1_notes_set_always_on_top", { id, onTop });
  } catch {
    // Keep the UI optimistic; worst case the window keeps its current z-order
    // until the next restart, when the persisted flag is reapplied.
  }
}

function paintDockState(): void {
  const shell = app.querySelector<HTMLElement>("#sticky-shell");
  shell?.classList.toggle("docked", !!dock && !revealed);
  const button = app.querySelector<HTMLButtonElement>('[data-action="dock"]');
  if (button) {
    const label = t(dock ? "展开便签" : "贴边隐藏");
    button.innerHTML = toolIcon(dock ? "undock" : "dock");
    button.setAttribute("aria-label", label);
    button.title = label;
  }
}

async function nearestEdge(): Promise<Edge> {
  const current = getCurrentWebviewWindow();
  const monitor = await currentMonitor();
  const scale = (monitor?.scaleFactor as number) || 1;
  const position = await current.outerPosition();
  const size = await current.outerSize();
  const x = position.x / scale;
  const y = position.y / scale;
  const w = size.width / scale;
  const h = size.height / scale;
  const area = monitor?.workArea;
  const left = area ? area.position.x / scale : 0;
  const top = area ? area.position.y / scale : 0;
  const right = area ? (area.position.x + area.size.width) / scale : x + w + 40;
  const bottom = area ? (area.position.y + area.size.height) / scale : y + h + 40;
  const distances: [Edge, number][] = [
    ["left", Math.abs(x - left)],
    ["right", Math.abs(right - (x + w))],
    ["top", Math.abs(y - top)],
    ["bottom", Math.abs(bottom - (y + h))],
  ];
  distances.sort((a, b) => a[1] - b[1]);
  return distances[0][0];
}

async function moveTo(x: number, y: number): Promise<void> {
  // A window move generates synthetic mouseenter/leave and onMoved events.
  // Mark the whole move as a transition so none of them can re-trigger docking.
  transitioning = true;
  programmatic = true;
  guardHover();
  try {
    await getCurrentWebviewWindow().setPosition(new LogicalPosition(x, y));
  } finally {
    programmatic = false;
    // Keep the transition flag a little longer than the move so the trailing
    // onMoved event (which can arrive after setPosition resolves) is ignored.
    window.setTimeout(() => {
      transitioning = false;
    }, 120);
  }
}

async function applyDock(edge: Edge): Promise<void> {
  const current = getCurrentWebviewWindow();
  const monitor = await currentMonitor();
  const scale = (monitor?.scaleFactor as number) || 1;
  const size = await current.outerSize();
  const w = size.width / scale;
  const h = size.height / scale;
  const area = monitor?.workArea;
  const left = area ? area.position.x / scale : 0;
  const top = area ? area.position.y / scale : 0;
  const right = area ? (area.position.x + area.size.width) / scale : left + w + 200;
  const bottom = area ? (area.position.y + area.size.height) / scale : top + h + 200;
  const position = await current.outerPosition();
  let x = position.x / scale;
  let y = position.y / scale;
  if (!readRestore()) writeRestore(x, y);
  if (edge === "left") x = left - w + TAB;
  if (edge === "right") x = right - TAB;
  if (edge === "top") y = top - h + TAB;
  if (edge === "bottom") y = bottom - TAB;
  revealed = false;
  await moveTo(x, y);
  paintDockState();
}

async function reveal(): Promise<void> {
  if (!dock) return;
  const current = getCurrentWebviewWindow();
  const monitor = await currentMonitor();
  const scale = (monitor?.scaleFactor as number) || 1;
  const size = await current.outerSize();
  const w = size.width / scale;
  const h = size.height / scale;
  const area = monitor?.workArea;
  const left = area ? area.position.x / scale : 0;
  const top = area ? area.position.y / scale : 0;
  const right = area ? (area.position.x + area.size.width) / scale : left + w + 200;
  const bottom = area ? (area.position.y + area.size.height) / scale : top + h + 200;
  const position = await current.outerPosition();
  const target = revealPosition(
    dock,
    { x: position.x / scale, y: position.y / scale },
    { width: w, height: h },
    { x: left, y: top, width: right - left, height: bottom - top },
  );
  revealed = true;
  await moveTo(target.x, target.y);
  paintDockState();
}

async function toggleDock(): Promise<void> {
  if (dock) {
    dock = null;
    writeDock(null);
    revealed = false;
    const restore = readRestore();
    if (restore) await moveTo(restore.x, restore.y);
    paintDockState();
    return;
  }
  dock = await nearestEdge();
  writeDock(dock);
  await applyDock(dock);
}

export async function runStickyWindow(): Promise<void> {
  if (!isTauri() || !id) return;
  const item = await invoke<NoteItem | null>("v1_notes_get", { id });
  if (!item) {
    app.textContent = t("便签不存在");
    return;
  }
  note = item;
  dock = readDock();
  onTop = readOnTop();
  paint(item);
  // The window is created always-on-top; apply a persisted "not on top" choice.
  if (!onTop)
    void invoke("v1_notes_set_always_on_top", { id, onTop: false }).catch(() => undefined);

  window.addEventListener("beforeunload", () => void flushStickySave());
  const current = getCurrentWebviewWindow();
  // Hover the docked tab to expand; leave to hide again. Programmatic moves
  // generate synthetic enter/leave events, so ignore them during the guard.
  document.body.addEventListener("mouseenter", () => {
    if (dock && !revealed && !hoveringBlocked()) void reveal();
  });
  document.body.addEventListener("mouseleave", () => {
    window.clearTimeout(leaveTimer);
    leaveTimer = window.setTimeout(() => {
      if (!dock || !revealed || hoveringBlocked()) return;
      void applyDock(dock);
    }, 260);
  });

  const saveGeometry = (): void => {
    window.clearTimeout(geometryTimer);
    geometryTimer = window.setTimeout(() => {
      // Never persist the off-screen docked coordinates as the normal position.
      if (!dock && !revealed && !programmatic)
        void invoke("v1_notes_save_geometry", { id }).catch(() => undefined);
    }, 500);
  };
  void current
    .onMoved(() => {
      // During a dock/reveal animation the position change is ours; reacting to
      // it re-docks the window under the cursor and causes endless blinking.
      if (hoveringBlocked()) return;
      saveGeometry();
      if (dock) {
        void nearestEdge().then((edge) => {
          if (edge !== dock) {
            dock = edge;
            writeDock(edge);
            paintDockState();
          }
          // Do NOT re-apply the dock here: a genuine drag should leave the note
          // where the user dropped it until they hover away and it re-docks.
        });
      }
    })
    .catch(() => undefined);
  void current.onResized(() => saveGeometry()).catch(() => undefined);

  // Restore a docked state on startup, or remember the first visible position.
  if (dock) void applyDock(dock);
  else {
    const position = await current.outerPosition();
    const scale = (await currentMonitor())?.scaleFactor || 1;
    if (!readRestore()) writeRestore(position.x / scale, position.y / scale);
  }
}
