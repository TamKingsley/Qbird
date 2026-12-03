// PixPin-style simplified region capture.
// The Rust side hides the main window, grabs the whole virtual desktop and opens
// this frameless window covering every monitor at physical-pixel size. A region
// can be drawn, moved and resized before it is cropped and handed back to the
// chat as a staged attachment (never sent directly).
import { invoke } from "@tauri-apps/api/core";
import {
  captureScale,
  clamp,
  cssPointToPhysical,
  physicalSize,
  rectToPhysical,
  windowAtPhysical,
  windowToCss,
  type WindowRect,
} from "./capture_geometry";
import "./capture.css";

type Capture = {
  data_url: string;
  width: number;
  height: number;
  origin_x: number;
  origin_y: number;
  dpi_scale: number;
};
type Rect = { x: number; y: number; w: number; h: number };
type Mode = "idle" | "draw" | "move" | "resize";

const root = document.querySelector<HTMLDivElement>("#capture-root");
if (!root) throw new Error("capture root missing");

const image = document.createElement("img");
image.className = "shot";
image.alt = "Screen capture";
root.append(image);

const selection = document.createElement("div");
selection.className = "selection";
selection.innerHTML =
  '<span class="size"></span>' +
  ["nw", "n", "ne", "e", "se", "s", "sw", "w"]
    .map((dir) => `<div class="handle" data-dir="${dir}"></div>`)
    .join("");
root.append(selection);

// Window-picking preview: hovering an application window outlines it so a single
// click selects the whole window, like QQ / PixPin. It never intercepts pointer
// events; hit-testing happens against the list from the backend.
const windowHover = document.createElement("div");
windowHover.className = "window-hover";
windowHover.innerHTML = '<span class="window-title"></span>';
root.append(windowHover);

const toolbar = document.createElement("div");
toolbar.className = "toolbar";
toolbar.innerHTML =
  '<span class="toolbar-grip" role="button" aria-label="Drag toolbar" title="Drag to move"></span>' +
  '<span class="hint">Drag to select · Enter / Esc</span>' +
  '<button type="button" data-act="cancel">Cancel</button>' +
  '<button type="button" class="primary" data-act="confirm">Confirm and add to composer</button>';
root.append(toolbar);

const loading = document.createElement("div");
loading.className = "loading";
loading.textContent = "Preparing screenshot…";
root.append(loading);

const sizeLabel = selection.querySelector<HTMLElement>(".size");
const hoverTitle = windowHover.querySelector<HTMLElement>(".window-title");

let shot: Capture | null = null;
let rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
let mode: Mode = "idle";
let dragStart = { x: 0, y: 0 };
let baseRect: Rect = { ...rect };
let handleDir = "";
let windows: WindowRect[] = [];
let hoverWin: Rect | null = null;

// The toolbar can be dragged out of the way of the region being selected. Its
// position is remembered per machine and re-clamped on restore, because the
// viewport size changes with DPI scale and monitor layout.
const TOOLBAR_POS_KEY = "qbird.capture.toolbar";
const TOOLBAR_MARGIN = 12;
let toolbarDrag: { x: number; y: number; left: number; top: number } | null = null;

function placeToolbar(left: number, top: number): void {
  const maxLeft = Math.max(TOOLBAR_MARGIN, window.innerWidth - toolbar.offsetWidth - TOOLBAR_MARGIN);
  const maxTop = Math.max(TOOLBAR_MARGIN, window.innerHeight - toolbar.offsetHeight - TOOLBAR_MARGIN);
  toolbar.style.left = `${clamp(left, TOOLBAR_MARGIN, maxLeft)}px`;
  toolbar.style.top = `${clamp(top, TOOLBAR_MARGIN, maxTop)}px`;
}

function restoreToolbarPosition(): void {
  try {
    const raw = localStorage.getItem(TOOLBAR_POS_KEY);
    const pos = raw ? (JSON.parse(raw) as { left: number; top: number }) : null;
    if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
      placeToolbar(pos.left, pos.top);
      return;
    }
  } catch {
    /* fall through to the default position */
  }
  placeToolbar(
    (window.innerWidth - toolbar.offsetWidth) / 2,
    window.innerHeight - toolbar.offsetHeight - 28,
  );
}

function saveToolbarPosition(): void {
  try {
    localStorage.setItem(
      TOOLBAR_POS_KEY,
      JSON.stringify({ left: toolbar.offsetLeft, top: toolbar.offsetTop }),
    );
  } catch {
    /* the toolbar position is a convenience, never a requirement */
  }
}

function onGripDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  toolbarDrag = {
    x: event.clientX,
    y: event.clientY,
    left: toolbar.offsetLeft,
    top: toolbar.offsetTop,
  };
  (event.target as Element).setPointerCapture?.(event.pointerId);
}

function onGripMove(event: PointerEvent): void {
  if (!toolbarDrag) return;
  placeToolbar(
    toolbarDrag.left + event.clientX - toolbarDrag.x,
    toolbarDrag.top + event.clientY - toolbarDrag.y,
  );
}

function onGripUp(): void {
  if (!toolbarDrag) return;
  toolbarDrag = null;
  saveToolbarPosition();
}

function currentScale() {
  return captureScale(
    shot ?? { width: window.innerWidth, height: window.innerHeight },
    { width: window.innerWidth, height: window.innerHeight },
    shot?.dpi_scale ?? 0,
  );
}

/// Shows the hover outline only while no selection exists: both layers use the
/// same dimming shadow, so showing them together would darken the screen twice.
function paintHover(): void {
  if (!hoverWin || rect.w >= 1) {
    windowHover.classList.remove("visible");
    return;
  }
  windowHover.classList.add("visible");
  windowHover.style.left = `${hoverWin.x}px`;
  windowHover.style.top = `${hoverWin.y}px`;
  windowHover.style.width = `${hoverWin.w}px`;
  windowHover.style.height = `${hoverWin.h}px`;
}

function paint(): void {
  paintHover();
  if (rect.w < 1 || rect.h < 1) {
    selection.classList.remove("visible");
    return;
  }
  selection.classList.add("visible");
  selection.style.left = `${rect.x}px`;
  selection.style.top = `${rect.y}px`;
  selection.style.width = `${rect.w}px`;
  selection.style.height = `${rect.h}px`;
  if (sizeLabel && shot) {
    sizeLabel.textContent = physicalSize(rect, currentScale());
  }
}

/// Tracks which application window sits under the cursor. Called on idle pointer
/// moves; the window list is fetched once per capture from the backend.
function updateHover(event: PointerEvent): void {
  if (!shot || mode !== "idle") return;
  if (windows.length === 0) {
    if (hoverWin) {
      hoverWin = null;
      paintHover();
    }
    return;
  }
  const scale = currentScale();
  const origin = { x: shot.origin_x, y: shot.origin_y };
  const point = cssPointToPhysical({ x: event.clientX, y: event.clientY }, origin, scale);
  const win = windowAtPhysical(point, windows);
  if (!win) {
    if (hoverWin) {
      hoverWin = null;
      paintHover();
    }
    return;
  }
  hoverWin = windowToCss(win, origin, scale);
  const size = `${win.width} × ${win.height}`;
  if (hoverTitle) hoverTitle.textContent = win.title ? `${win.title} · ${size}` : size;
  paintHover();
}

function hit(event: PointerEvent): { type: Mode; dir: string } {
  const target = event.target as HTMLElement;
  const dir = target.dataset?.dir;
  if (dir) return { type: "resize", dir };
  if (target.closest(".selection")) return { type: "move", dir: "" };
  return { type: "draw", dir: "" };
}

function onPointerDown(event: PointerEvent): void {
  if ((event.target as HTMLElement).closest(".toolbar")) return;
  if (event.button !== 0) return;
  const { type, dir } = hit(event);
  mode = type;
  handleDir = dir;
  dragStart = { x: event.clientX, y: event.clientY };
  baseRect = { ...rect };
  if (type === "draw") {
    rect = { x: event.clientX, y: event.clientY, w: 0, h: 0 };
    paint();
  }
  (event.target as Element).setPointerCapture?.(event.pointerId);
}

function onPointerMove(event: PointerEvent): void {
  if (toolbarDrag) return;
  if (mode === "idle") {
    updateHover(event);
    return;
  }
  const dx = event.clientX - dragStart.x,
    dy = event.clientY - dragStart.y;
  if (mode === "draw") {
    rect = {
      x: clamp(Math.min(dragStart.x, dragStart.x + dx), 0, window.innerWidth),
      y: clamp(Math.min(dragStart.y, dragStart.y + dy), 0, window.innerHeight),
      w: Math.abs(dx),
      h: Math.abs(dy),
    };
  } else if (mode === "move") {
    rect = {
      ...baseRect,
      x: clamp(baseRect.x + dx, 0, window.innerWidth - baseRect.w),
      y: clamp(baseRect.y + dy, 0, window.innerHeight - baseRect.h),
    };
  } else if (mode === "resize") {
    let left = baseRect.x,
      top = baseRect.y,
      right = baseRect.x + baseRect.w,
      bottom = baseRect.y + baseRect.h;
    if (handleDir.includes("w")) left = clamp(baseRect.x + dx, 0, right - 4);
    if (handleDir.includes("e")) right = clamp(right + dx, left + 4, window.innerWidth);
    if (handleDir.includes("n")) top = clamp(baseRect.y + dy, 0, bottom - 4);
    if (handleDir.includes("s")) bottom = clamp(bottom + dy, top + 4, window.innerHeight);
    rect = { x: left, y: top, w: right - left, h: bottom - top };
  }
  paint();
}

function onPointerUp(event: PointerEvent): void {
  if (mode === "draw") {
    const moved = Math.abs(event.clientX - dragStart.x) + Math.abs(event.clientY - dragStart.y);
    if (moved < 4 && hoverWin) {
      // A click without dragging selects the whole window under the cursor.
      rect = { ...hoverWin };
    } else if (rect.w < 6 || rect.h < 6) {
      rect = { x: 0, y: 0, w: 0, h: 0 };
    }
    paint();
  }
  mode = "idle";
  handleDir = "";
}

let finishing = false;

async function finish(confirm: boolean): Promise<void> {
  if (finishing) return;
  finishing = true;
  if (!shot) {
    void invoke("v1_end_capture", { path: null }).catch(() => undefined);
    return;
  }
  if (!confirm || rect.w < 1 || rect.h < 1) {
    await invoke("v1_end_capture", { path: null }).catch(() => undefined);
    return;
  }
  try {
    const src = rectToPhysical(rect, currentScale());
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(src.w));
    canvas.height = Math.max(1, Math.round(src.h));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not crop the screenshot");
    context.drawImage(
      image,
      src.x,
      src.y,
      src.w,
      src.h,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
    if (!blob) throw new Error("Could not crop the screenshot");
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    const path = await invoke<string>("v1_save_temp_image", { bytes, extension: "png" });
    await invoke("v1_end_capture", { path });
  } catch {
    await invoke("v1_end_capture", { path: null }).catch(() => undefined);
  }
}

document.addEventListener("pointerdown", onPointerDown);
document.addEventListener("pointermove", onPointerMove);
document.addEventListener("pointermove", onGripMove);
document.addEventListener("pointerup", onPointerUp);
document.addEventListener("pointerup", onGripUp);
toolbar.querySelector<HTMLElement>(".toolbar-grip")?.addEventListener("pointerdown", onGripDown);
window.addEventListener("resize", () => placeToolbar(toolbar.offsetLeft, toolbar.offsetTop));
document.addEventListener("dblclick", (event) => {
  if (mode === "idle" && (event.target as HTMLElement).closest(".selection")) void finish(true);
});
toolbar.addEventListener("click", (event) => {
  const act = (event.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
  if (act === "confirm") void finish(true);
  else if (act === "cancel") void finish(false);
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    void finish(false);
  } else if (event.key === "Enter") {
    event.preventDefault();
    void finish(true);
  }
});

async function start(): Promise<void> {
  try {
    shot = await invoke<Capture>("v1_capture_current");
  } catch {
    loading.textContent = "Screenshot expired. Click the capture button again.";
    window.setTimeout(() => {
      void invoke("v1_end_capture", { path: null }).catch(() => undefined);
    }, 1200);
    return;
  }
  image.src = shot.data_url;
  await image.decode().catch(() => undefined);
  loading.remove();
  // Window list powers hover-to-highlight; a failure just disables that mode and
  // leaves free-hand selection working.
  windows = await invoke<WindowRect[]>("v1_capture_windows").catch(() => []);
}

restoreToolbarPosition();
void start();
