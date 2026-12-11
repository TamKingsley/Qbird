/// Desktop-sticky window for one pinned note (sticky.html?id=<note id>).
///
/// Frameless (decorations off) with an explicitly draggable title bar, a
/// pushpin that unpins the note, and an edge-dock mode: drag to a screen edge
/// (or press 贴边) to slide almost entirely off-screen; hovering the thin tab
/// brings the note back. Dock state is per-note and survives restarts.
import "./style.css";
import "./notes.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { currentMonitor } from "@tauri-apps/api/window";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { t } from "./i18n";
import { toolIcon } from "./ui_icons";
import { showImage } from "./image_viewer";
import { gotoMessage, openNotesWindow } from "./notes_bridge";
import { renderMarkdown } from "./markdown";
import { clamp, revealPosition, type Edge } from "./sticky_dock";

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
};

const TAB = 26;
const app = document.getElementById("app") as HTMLElement;
const id = new URLSearchParams(window.location.search).get("id") ?? "";
const dockKey = `qbird.notes.dock.${id}`;
const restoreKey = `qbird.notes.restore.${id}`;
const onTopKey = `qbird.notes.ontop.${id}`;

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

function paint(item: NoteItem): void {
  app.innerHTML = `
    <div class="sticky-shell${item.done ? " done" : ""}" id="sticky-shell">
      <div class="sticky-bar" id="sticky-bar">
        <span class="sticky-bar-title"><span class="sticky-kind-icon">${toolIcon(item.kind === "todo" ? "todo" : "note")}</span>${escapeText(item.title || "未命名")}</span>
        <button type="button" class="sticky-bar-btn" data-action="ontop" aria-label="" title="">${toolIcon(onTop ? "pin" : "pinOff")}</button>
        <button type="button" class="sticky-bar-btn" data-action="dock" aria-label="${t("贴边隐藏 / 展开")}" title="${t("贴边隐藏 / 展开")}">${toolIcon(dock ? "undock" : "dock")}</button>
        <button type="button" class="sticky-bar-btn" data-action="open" aria-label="${t("在便签中心打开")}" title="${t("在便签中心打开")}">↗</button>
        <button type="button" class="sticky-bar-btn" data-action="unpin" aria-label="${t("取消钉住并关闭")}" title="${t("取消钉住并关闭")}">${toolIcon("close")}</button>
      </div>
      <div class="sticky-body">
        <div class="sticky-text md-body">${renderMarkdown(item.body)}</div>
        ${item.images.length ? `<div class="sticky-images">${item.images.map((image) => `<img data-image="${image.id}" alt="${escapeText(image.fileName)}">`).join("")}</div>` : ""}
        ${
          item.sourceKind && item.sourceId && item.sourceRefs.length
            ? `<button type="button" class="sticky-source" data-action="jump">${t("查看上下文")} · ${escapeText(item.sourceName || t("聊天"))}</button>`
            : ""
        }
      </div>
    </div>`;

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
  dock = readDock();
  onTop = readOnTop();
  paint(item);
  // The window is created always-on-top; apply a persisted "not on top" choice.
  if (!onTop)
    void invoke("v1_notes_set_always_on_top", { id, onTop: false }).catch(() => undefined);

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
