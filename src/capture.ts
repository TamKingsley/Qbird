// PixPin-style screenshot editor.
// The Rust side hides the main window, grabs the whole virtual desktop in
// physical pixels and opens this frameless window covering every monitor at that
// exact physical size. A region can be drawn, moved and resized; annotations are
// rendered on a canvas above the shot and baked into the export. The result is
// handed back to the chat as a staged attachment (never sent directly).
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { initTheme } from "./theme";

void initTheme();
import {
  captureScale,
  clamp,
  cssPointToPhysical,
  physicalSize,
  rectToPhysical,
  windowAtPhysical,
  windowToCss,
  type Scale,
  type WindowRect,
} from "./capture_geometry";
import { createEditorState, type EditOp, type ToolId } from "./capture_editor";
import {
  getTool,
  registerTool,
  TOOL_ORDER,
  type ToolContext,
  type ToolDescriptor,
} from "./capture_tools";
import "./capture_tool_shapes";
import "./capture_tool_pen";
import "./capture_tool_mosaic";
import "./capture_tool_eraser";
import { isEditingText, resetSequence } from "./capture_tool_text";
import { detectTextRegions, pixelateRegion, type MosaicData } from "./capture_mosaic_geometry";
import { erasedIndices, visibleOps } from "./capture_erase_geometry";
import {
  cancelColourPick,
  isPickingColour,
  sampleColour,
  setColourLabels,
  setPixelSampler,
} from "./capture_color";
import { setLang, t, type Lang } from "./i18n";
import { toolIcon } from "./ui_icons";
import "./capture.css";

/// Metadata of one captured desktop. The pixels are served over the
/// `qbird-shot` protocol keyed by `id` — never as a base64 string through IPC.
type ShotMeta = {
  id: number;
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

// The overlay is its own webview, so the colour picker's labels are pushed in
// from the shared dictionary rather than read inside the tool modules.
function applyStrings(): void {
  loading.textContent = t("capture.loading");
  setColourLabels({
    custom: t("capture.customColor"),
    pick: t("capture.pickColor"),
    hint: t("capture.picking"),
  });
}

// --- Layers --------------------------------------------------------------
//
// Stacking order matters. The dim layer must sit above the annotations so a
// region outside the selection stays dimmed even while drawing, and the
// selection is above both so its box-shadow can punch a bright hole through.
//   shot < annotations < scrim / hole < toolbar < loading

const image = document.createElement("img");
image.className = "shot";
image.alt = "Screen capture";
root.append(image);

const annotation = document.createElement("canvas");
annotation.className = "annotation-layer";
root.append(annotation);

const scrim = document.createElement("div");
scrim.className = "scrim";
root.append(scrim);

const selection = document.createElement("div");
selection.className = "selection";
selection.innerHTML =
  '<span class="size"></span>' +
  ["nw", "n", "ne", "e", "se", "s", "sw", "w"]
    .map((dir) => `<div class="handle" data-dir="${dir}"></div>`)
    .join("");
root.append(selection);

// Window-picking preview: hovering an application window outlines it and keeps
// it bright while the rest of the screen stays dimmed, like QQ / PixPin. It
// never intercepts pointer events; hit-testing runs against the backend list.
const windowHover = document.createElement("div");
windowHover.className = "window-hover";
windowHover.innerHTML = '<span class="window-title"></span>';
root.append(windowHover);

const toolbar = document.createElement("div");
toolbar.className = "toolbar";
root.append(toolbar);

const loading = document.createElement("div");
loading.className = "loading";
root.append(loading);
// Needs `loading` to exist, so the call lives here rather than next to the
// definition above.
applyStrings();

const sizeLabel = selection.querySelector<HTMLElement>(".size");
const hoverTitle = windowHover.querySelector<HTMLElement>(".window-title");

let shot: ShotMeta | null = null;
let rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
let mode: Mode = "idle";
let dragStart = { x: 0, y: 0 };
let baseRect: Rect = { ...rect };
let handleDir = "";
let windows: WindowRect[] = [];
let hoverWin: Rect | null = null;
let hoverWinTitle = "";

let editor = createEditorState();
const ops: EditOp[] = [];
let draft: EditOp | null = null;
/// True between pointerdown and pointerup while an annotation tool is active.
/// Tools must not react to hover: without this guard the pen kept drawing a
/// trail whenever the cursor moved, no button held.
let toolDown = false;

// --- Toolbar placement ---------------------------------------------------
//
// The toolbar is positioned with left/top (not a fixed flex row) so it can be
// dragged clear of the region being selected. The position is remembered per
// machine and re-clamped on restore, because viewport size changes with DPI
// scale and monitor layout.
const TOOLBAR_POS_KEY = "qbird.capture.toolbar";
const TOOLBAR_MARGIN = 12;
let toolbarDrag: { x: number; y: number; left: number; top: number } | null = null;

function placeToolbar(left: number, top: number): void {
  const maxLeft = Math.max(
    TOOLBAR_MARGIN,
    window.innerWidth - toolbar.offsetWidth - TOOLBAR_MARGIN,
  );
  const maxTop = Math.max(
    TOOLBAR_MARGIN,
    window.innerHeight - toolbar.offsetHeight - TOOLBAR_MARGIN,
  );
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

// --- Geometry ------------------------------------------------------------

function currentScale(): Scale {
  return captureScale(
    shot ?? { width: window.innerWidth, height: window.innerHeight },
    { width: window.innerWidth, height: window.innerHeight },
    shot?.dpi_scale ?? 0,
  );
}

// --- Colour sampling ------------------------------------------------------
//
// The eyedropper reads one pixel straight out of the captured image, so what the
// user sees is what they get: no second screen grab, no colour management drift.

const probe = document.createElement("canvas");
probe.width = 1;
probe.height = 1;

function sampleShotPixel(cssX: number, cssY: number): string | null {
  if (!shot) return null;
  const scale = currentScale();
  const x = Math.floor(cssX * scale.x);
  const y = Math.floor(cssY * scale.y);
  if (x < 0 || y < 0 || x >= shot.width || y >= shot.height) return null;
  const ctx = probe.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, 1, 1);
  ctx.drawImage(image, x, y, 1, 1, 0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  const hex = (value: number): string => value.toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

setPixelSampler(sampleShotPixel);

// --- Annotation rendering -------------------------------------------------
//
// `select` is built in: it owns the selection rectangle and never enters `ops`.
registerTool({ id: "select", label: "capture.tool.select" });

function context2d(): CanvasRenderingContext2D | null {
  return annotation.getContext("2d");
}

function activeTool(): ToolDescriptor | undefined {
  return getTool(editor.tool);
}

function setDraft(op: EditOp | null): void {
  draft = op;
  renderAnnotations();
}

function commit(op: EditOp): void {
  ops.push(op);
  editor.history.push(op);
  draft = null;
  renderAnnotations();
  renderToolbar();
}

/// Pixelation preview for the mosaic tool. The exported file is pixelated for
/// real by the export step; on screen the region must *look* pixelated too,
/// otherwise the tool reads as a grey box rather than a redaction. The blocks are
/// sampled from the captured image itself, so what the user approves is what
/// gets exported.
const mosaicBuffer = document.createElement("canvas");
function paintMosaic(ctx: CanvasRenderingContext2D, data: MosaicData, scale: Scale): void {
  if (!shot || data.w < 1 || data.h < 1) return;
  // Device-pixel geometry, rounded so blocks line up on the physical grid.
  const dx = Math.round(data.x * scale.x);
  const dy = Math.round(data.y * scale.y);
  const dw = Math.max(1, Math.round(data.w * scale.x));
  const dh = Math.max(1, Math.round(data.h * scale.y));
  const block = Math.max(2, Math.round(data.block * scale.x));
  const cols = Math.max(1, Math.ceil(dw / block));
  const rows = Math.max(1, Math.ceil(dh / block));
  mosaicBuffer.width = cols;
  mosaicBuffer.height = rows;
  const bufferCtx = mosaicBuffer.getContext("2d");
  if (!bufferCtx) return;
  bufferCtx.imageSmoothingEnabled = true;
  bufferCtx.drawImage(image, dx, dy, dw, dh, 0, 0, cols, rows);
  ctx.save();
  // Block sampling needs no interpolation, and the buffer is in device pixels,
  // so the annotation transform is dropped for the duration of the blit.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(mosaicBuffer, 0, 0, cols, rows, dx, dy, dw, dh);
  ctx.restore();
}

function renderAnnotations(): void {
  const ctx = context2d();
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, annotation.width, annotation.height);
  if (!shot) return;
  const scale = currentScale();
  ctx.setTransform(scale.x, 0, 0, scale.y, 0, 0);
  for (const index of visibleOps(ops)) {
    const op = ops[index];
    if (op.tool === "mosaic") {
      paintMosaic(ctx, op.data as MosaicData, scale);
      continue;
    }
    getTool(op.tool)?.render?.(ctx, op, scale);
  }
  if (draft) {
    if (draft.tool === "mosaic") paintMosaic(ctx, draft.data as MosaicData, scale);
    else getTool(draft.tool)?.render?.(ctx, draft, scale);
  }
}

function undo(): void {
  if (!editor.history.undo()) return;
  ops.pop();
  renderAnnotations();
  renderToolbar();
}

function redo(): void {
  const op = editor.history.redo();
  if (!op) return;
  ops.push(op);
  renderAnnotations();
  renderToolbar();
}

function toolContext(): ToolContext | null {
  const ctx = context2d();
  if (!ctx) return null;
  return {
    canvas: annotation,
    ctx,
    scale: currentScale(),
    selection: { ...rect },
    commit,
    setDraft,
    draft,
  };
}

// --- Toolbar -------------------------------------------------------------

const FALLBACK_LABELS: Record<ToolId, string> = {
  select: "capture.tool.select",
  rect: "capture.tool.rect",
  ellipse: "capture.tool.ellipse",
  pen: "capture.tool.pen",
  arrow: "capture.tool.arrow",
  text: "capture.tool.text",
  number: "capture.tool.number",
  mosaic: "capture.tool.mosaic",
  eraser: "capture.tool.eraser",
};
const TOOL_SHORTCUTS: Partial<Record<ToolId, string>> = {
  select: "V",
  rect: "R",
  ellipse: "O",
  pen: "P",
  arrow: "A",
  text: "T",
  number: "N",
  mosaic: "M",
  eraser: "E",
};

function renderToolbar(): void {
  const toolButtons = TOOL_ORDER.map((id) => {
    const descriptor = getTool(id);
    const active = editor.tool === id;
    const label = t(descriptor?.label ?? FALLBACK_LABELS[id]);
    const icon = toolIcon(id);
    const key = TOOL_SHORTCUTS[id];
    const title = key ? `${label} (${key})` : label;
    return (
      `<button type="button" class="tool${active ? " active" : ""}" data-tool="${id}"` +
      `${descriptor ? "" : " disabled"} title="${title}" aria-label="${label}">${icon}</button>`
    );
  }).join("");
  toolbar.innerHTML =
    `<span class="toolbar-grip" role="button" aria-label="${t("capture.dragToolbar")}" title="${t("capture.dragToolbar")}"></span>` +
    `<div class="tool-group">${toolButtons}</div>` +
    '<div class="tool-group">' +
    `<button type="button" class="tool" data-act="undo" title="${t("capture.undo")} (Ctrl+Z)" aria-label="${t("capture.undo")}"${editor.history.canUndo ? "" : " disabled"}>${toolIcon("undo")}</button>` +
    `<button type="button" class="tool" data-act="redo" title="${t("capture.redo")} (Ctrl+Shift+Z)" aria-label="${t("capture.redo")}"${editor.history.canRedo ? "" : " disabled"}>${toolIcon("redo")}</button>` +
    "</div>" +
    '<div class="properties" data-properties></div>' +
    `<button type="button" data-act="cancel" title="${t("capture.cancel")} (Esc)">${t("capture.cancel")}</button>` +
    `<button type="button" data-act="save" title="${t("capture.saveAs")} (Ctrl+S)">${t("capture.saveAs")}</button>` +
    `<button type="button" class="primary" data-act="confirm" title="${t("capture.confirmHint")} (Enter)">${t("capture.confirm")}</button>`;

  const props = toolbar.querySelector<HTMLElement>("[data-properties]");
  if (props) activeTool()?.properties?.(props);

  // Re-render changes the toolbar size, so re-clamp it into the viewport.
  placeToolbar(toolbar.offsetLeft, toolbar.offsetTop);
}

function setTool(id: ToolId): void {
  if (!getTool(id)) return;
  // Switching tools abandons a half-finished stroke and any armed eyedropper.
  toolDown = false;
  if (isPickingColour()) cancelColourPick();
  editor.tool = id;
  // Keep the bright hole while annotating — only the handles and the size label
  // get out of the way so they do not block drawing at the edges.
  const annotating = id !== "select";
  selection.classList.toggle("annotating", annotating);
  windowHover.classList.remove("visible");
  hoverWin = null;
  // Dropping the hover hole can leave the scrim hidden with nothing bright to
  // show for it, so re-evaluate which of the two layers owns the brightness.
  updateScrim();
  renderToolbar();
}

// --- Selection painting --------------------------------------------------

/// The dim layer is hidden while a hole exists: both the hole's box-shadow and
/// the scrim are semi-transparent black, so showing them together would dim the
/// outside of the selection twice.
function updateScrim(): void {
  const hole = selection.classList.contains("visible") || windowHover.classList.contains("visible");
  scrim.classList.toggle("has-hole", hole);
}

/// Shows the hover outline only while no selection exists: both layers punch the
/// same kind of hole, so showing them together would fight over the bright area.
function paintHover(): void {
  if (!hoverWin || rect.w >= 1 || editor.tool !== "select") {
    windowHover.classList.remove("visible");
    updateScrim();
    return;
  }
  windowHover.classList.add("visible");
  windowHover.style.left = `${hoverWin.x}px`;
  windowHover.style.top = `${hoverWin.y}px`;
  windowHover.style.width = `${hoverWin.w}px`;
  windowHover.style.height = `${hoverWin.h}px`;
  if (hoverTitle) {
    const title = hoverWinTitle;
    const size = physicalSize(hoverWin, currentScale());
    hoverTitle.textContent = title ? `${title} · ${size}` : size;
  }
  updateScrim();
}

function paint(): void {
  if (rect.w < 1 || rect.h < 1) {
    selection.classList.remove("visible");
    paintHover();
    return;
  }
  selection.classList.add("visible");
  selection.style.left = `${rect.x}px`;
  selection.style.top = `${rect.y}px`;
  selection.style.width = `${rect.w}px`;
  selection.style.height = `${rect.h}px`;
  if (sizeLabel && shot) sizeLabel.textContent = physicalSize(rect, currentScale());
  paintHover();
}

/// Tracks which application window sits under the cursor. Called on idle pointer
/// moves; the window list is fetched once per capture from the backend.
function updateHover(event: PointerEvent): void {
  if (!shot || mode !== "idle" || editor.tool !== "select") return;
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
  hoverWinTitle = win.title;
  paintHover();
}

// --- Pointer routing -----------------------------------------------------

function hit(event: PointerEvent): { type: Mode; dir: string } {
  const target = event.target as HTMLElement;
  const dir = target.dataset?.dir;
  if (dir) return { type: "resize", dir };
  if (target.closest(".selection")) return { type: "move", dir: "" };
  return { type: "draw", dir: "" };
}

function onPointerDown(event: PointerEvent): void {
  const target = event.target as HTMLElement;
  if (target.closest(".toolbar")) return;
  // Clicking inside the inline text box is caret placement, not a new annotation.
  if (target.closest(".text-tool-input")) return;
  if (event.button !== 0) return;
  // The eyedropper owns the next click so it cannot start a stroke as well.
  if (sampleColour(event.clientX, event.clientY)) return;
  if (editor.tool !== "select") {
    const context = toolContext();
    if (!context) return;
    toolDown = true;
    activeTool()?.onDown?.(event, context);
    (event.target as Element).setPointerCapture?.(event.pointerId);
    return;
  }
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
  if (editor.tool !== "select") {
    // Hovering must never paint: only a held button continues a stroke.
    if (!toolDown) return;
    const context = toolContext();
    if (context) activeTool()?.onMove?.(event, context);
    return;
  }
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
  if (editor.tool !== "select") {
    if (!toolDown) return;
    toolDown = false;
    const context = toolContext();
    if (context) activeTool()?.onUp?.(event, context);
    return;
  }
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

// --- Export --------------------------------------------------------------

/// Renders the selected region with annotations baked in, in annotation stack
/// order: a mosaic redacts everything drawn before it, exactly as it looked on
/// screen. Returns PNG bytes, or null when there is nothing to export.
async function exportPng(): Promise<number[] | null> {
  if (!shot || rect.w < 1 || rect.h < 1) return null;
  const scale = currentScale();
  const src = rectToPhysical(rect, scale);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(src.w));
  canvas.height = Math.max(1, Math.round(src.h));
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(image, src.x, src.y, src.w, src.h, 0, 0, canvas.width, canvas.height);

  for (const index of visibleOps(ops)) {
    const op = ops[index];
    if (op.tool === "mosaic") {
      const data = op.data as MosaicData;
      // Pixelation works in device pixels on the flattened crop, so the source
      // text is genuinely unrecoverable from the exported file.
      context.setTransform(1, 0, 0, 1, 0, 0);
      pixelateRegion(
        canvas,
        context,
        {
          x: (data.x - rect.x) * scale.x,
          y: (data.y - rect.y) * scale.y,
          w: Math.max(1, data.w * scale.x),
          h: Math.max(1, data.h * scale.y),
          block: Math.max(2, data.block * scale.x),
        },
        1,
      );
      continue;
    }
    // Map CSS coordinates onto the crop: translate by the selection origin, then
    // scale by the physical ratio so stroke widths match the preview.
    context.setTransform(scale.x, 0, 0, scale.y, -rect.x * scale.x, -rect.y * scale.y);
    getTool(op.tool)?.render?.(context, op, scale);
  }
  context.setTransform(1, 0, 0, 1, 0, 0);

  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) return null;
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

/// Closes the overlay. The backend removes the capture from the overlay and
/// re-shows the main window; closing the capture window from inside its own IPC
/// handler can race the reply, so the invoke is raced against a timeout and the
/// window is closed directly as a fallback. Either way the overlay goes away —
/// this is the #98 guarantee that Esc, Cancel and Confirm always close it.
async function endCapture(path: string | null): Promise<void> {
  const closeDirectly = async (): Promise<void> => {
    try {
      await getCurrentWindow().close();
    } catch {
      /* nothing else to try */
    }
  };
  try {
    await Promise.race([
      invoke("v1_end_capture", { path }),
      new Promise((_resolve, reject) => {
        window.setTimeout(() => reject(new Error("capture close timed out")), 1500);
      }),
    ]);
  } catch {
    // The reply never arrived. Ask the backend to restore the main window one
    // more time (the handler is idempotent) and then close this overlay
    // ourselves, so the screen cannot stay covered.
    void invoke("v1_end_capture", { path: null }).catch(() => undefined);
    await new Promise((resolve) => window.setTimeout(resolve, 150));
    await closeDirectly();
  }
}

let finishing = false;
let saving = false;

async function finish(confirm: boolean): Promise<void> {
  if (finishing) return;
  finishing = true;
  // Safety net for #98: if the export or the backend close throws after
  // `finishing` was set, the overlay would stay on screen with Esc dead. This
  // re-arms the controls while the window is still alive.
  window.setTimeout(() => {
    finishing = false;
  }, 6000);
  try {
    if (!confirm) {
      await endCapture(null);
      return;
    }
    const bytes = await exportPng();
    if (!bytes) {
      await endCapture(null);
      return;
    }
    const path = await invoke<string>("v1_save_temp_image", { bytes, extension: "png" });
    await endCapture(path);
  } catch {
    await endCapture(null);
  }
}

function suggestedName(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `screenshot-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`;
}

async function saveAs(): Promise<void> {
  if (saving || !shot || rect.w < 1 || rect.h < 1) return;
  saving = true;
  try {
    const bytes = await exportPng();
    if (!bytes) return;
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      defaultPath: suggestedName(),
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (!path) return;
    await invoke("v1_save_capture_as", { bytes, path });
  } catch {
    // Keep the overlay open on failure so the user can retry or pick another path.
  } finally {
    saving = false;
  }
}

// --- Automatic mosaic ----------------------------------------------------

/// Detects text rows inside the selection and redacts each one. Detection runs
/// on the captured pixels (not the annotation canvas), which is why the toolbar
/// button only dispatches the request and the shell does the work.
function autoMosaic(block: number): void {
  if (!shot || rect.w < 4 || rect.h < 4) return;
  const scale = currentScale();
  const src = rectToPhysical(rect, scale);
  const probe = document.createElement("canvas");
  probe.width = Math.max(1, Math.round(src.w));
  probe.height = Math.max(1, Math.round(src.h));
  const ctx = probe.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(image, src.x, src.y, src.w, src.h, 0, 0, probe.width, probe.height);
  const pixels = ctx.getImageData(0, 0, probe.width, probe.height).data;
  const regions = detectTextRegions(pixels, probe.width, probe.height);
  if (regions.length === 0) return;
  for (const region of regions) {
    commit({
      tool: "mosaic",
      data: {
        x: rect.x + region.x / scale.x,
        y: rect.y + region.y / scale.y,
        w: region.w / scale.x,
        h: region.h / scale.y,
        block,
        automatic: true,
      } as MosaicData & { automatic: boolean },
    });
  }
}

// --- Wiring --------------------------------------------------------------

document.addEventListener("pointerdown", onPointerDown);
document.addEventListener("pointermove", onPointerMove);
document.addEventListener("pointermove", onGripMove);
document.addEventListener("pointerup", onPointerUp);
document.addEventListener("pointercancel", onPointerUp);
document.addEventListener("pointerup", onGripUp);
window.addEventListener("resize", () => placeToolbar(toolbar.offsetLeft, toolbar.offsetTop));

document.addEventListener("dblclick", (event) => {
  if (editor.tool !== "select" || mode !== "idle") return;
  if ((event.target as HTMLElement).closest(".selection")) void finish(true);
});

toolbar.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!button || button.disabled) return;
  const tool = button.dataset.tool as ToolId | undefined;
  if (tool) {
    setTool(tool);
    return;
  }
  const act = button.dataset.act;
  if (act === "confirm") void finish(true);
  else if (act === "cancel") void finish(false);
  else if (act === "save") void saveAs();
  else if (act === "undo") undo();
  else if (act === "redo") redo();
});

toolbar.addEventListener("pointerdown", (event) => {
  if ((event.target as HTMLElement).closest(".toolbar-grip")) onGripDown(event);
});

toolbar.addEventListener("mosaic-auto", (event) => {
  const detail = (event as CustomEvent<{ block: number }>).detail;
  autoMosaic(detail?.block ?? 12);
});

// Eraser strokes remove whole annotation ops under the stroke. One stroke is one
// undoable operation, and the base screenshot is never touched.
let erasePoints: { x: number; y: number }[] = [];
let eraseRadius = 18;
toolbar.addEventListener("eraser-stroke", (event) => {
  const detail = (
    event as CustomEvent<{ x: number; y: number; radius: number; phase: "start" | "move" | "end" }>
  ).detail;
  if (detail.phase === "start") {
    erasePoints = [];
    eraseRadius = detail.radius;
  }
  erasePoints.push({ x: detail.x, y: detail.y });
  if (detail.phase !== "end") return;
  const indexSet = new Set<number>();
  for (const point of erasePoints) {
    for (const index of erasedIndices(ops, point, eraseRadius)) indexSet.add(index);
  }
  if (indexSet.size) {
    commit({
      tool: "eraser",
      data: {
        x: erasePoints[0].x,
        y: erasePoints[0].y,
        radius: eraseRadius,
        indices: [...indexSet],
        points: erasePoints,
      },
    });
  }
  erasePoints = [];
});

const TOOL_KEYS: Record<string, ToolId> = {
  v: "select",
  r: "rect",
  o: "ellipse",
  p: "pen",
  a: "arrow",
  t: "text",
  n: "number",
  m: "mosaic",
  e: "eraser",
};

window.addEventListener("keydown", (event) => {
  // Never steal keystrokes while the inline text box has focus.
  if (isEditingText()) return;
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "SELECT")) return;

  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && key === "z") {
    event.preventDefault();
    if (event.shiftKey) redo();
    else undo();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && key === "y") {
    event.preventDefault();
    redo();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && key === "s") {
    event.preventDefault();
    void saveAs();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && key === "c") {
    event.preventDefault();
    void finish(true);
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === "Escape") {
    event.preventDefault();
    // Esc backs out of the eyedropper first; only a second press closes the overlay.
    if (isPickingColour()) {
      cancelColourPick();
      return;
    }
    void finish(false);
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    void finish(true);
    return;
  }
  const tool = TOOL_KEYS[key];
  if (tool && getTool(tool)) {
    event.preventDefault();
    setTool(tool);
  }
});

/// The window is created hidden by the backend; this is what puts it on screen.
/// Called only after the shot is painted, so the user never sees a black frame.
async function revealWindow(): Promise<void> {
  try {
    const win = getCurrentWindow();
    await win.show();
    await win.setFocus();
  } catch {
    // Showing is best effort; the backend also reveals the window after a delay.
  }
}

/// The overlay window is created in parallel with the desktop grab so the webview
/// boot overlaps the capture instead of following it. That means this page can be
/// ready before the shot exists: poll briefly rather than declaring it expired.
/// Only metadata travels over IPC; `loadedId` keeps a reused overlay from
/// re-applying a shot it has already displayed.
let loadedId = 0;

async function waitForShot(): Promise<ShotMeta | null> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const meta = await invoke<ShotMeta>("v1_capture_current");
      if (meta.id > loadedId) return meta;
    } catch {
      /* the grab has not produced a shot yet */
    }
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  return null;
}

function shotUrl(id: number): string {
  // The protocol handler ignores everything but the id and answers with the
  // pending shot bytes; the id keeps successive captures cache-distinct.
  return convertFileSrc(String(id), "qbird-shot");
}

/// Wipes the previous capture's editor state so the reused window starts every
/// capture the way a freshly opened one would.
function resetEditorState(): void {
  editor = createEditorState();
  ops.length = 0;
  draft = null;
  toolDown = false;
  mode = "idle";
  handleDir = "";
  rect = { x: 0, y: 0, w: 0, h: 0 };
  baseRect = { ...rect };
  hoverWin = null;
  hoverWinTitle = "";
  erasePoints = [];
  finishing = false;
  saving = false;
  if (isPickingColour()) cancelColourPick();
  resetSequence();
  selection.classList.remove("annotating");
  windowHover.classList.remove("visible");
  paint();
  updateScrim();
}

/// Loads a fresh shot into the (possibly reused) overlay: reset the editor,
/// decode the image, then reveal the window so no black or stale frame is ever
/// visible. A decode failure is reported like an expired capture.
async function applyShot(meta: ShotMeta): Promise<void> {
  if (meta.id <= loadedId) return;
  loadedId = meta.id;
  resetEditorState();
  shot = meta;
  image.src = shotUrl(meta.id);
  try {
    await image.decode();
  } catch {
    loading.textContent = t("capture.expired");
    await revealWindow();
    window.setTimeout(() => {
      void invoke("v1_end_capture", { path: null }).catch(() => undefined);
    }, 1200);
    return;
  }
  annotation.width = meta.width;
  annotation.height = meta.height;
  renderAnnotations();
  renderToolbar();
  restoreToolbarPosition();
  if (loading.isConnected) loading.remove();
  await revealWindow();
  // Layout only exists once the window is visible, so re-clamp the remembered
  // toolbar position now that offsetWidth / innerWidth are real numbers.
  restoreToolbarPosition();
  // Window list powers hover-to-highlight; refreshed per capture and a failure
  // just disables that mode, leaving free-hand selection working.
  windows = await invoke<WindowRect[]>("v1_capture_windows").catch(() => []);
}

/// Applies are serialized: a new capture event must never interleave with the
/// decode of the previous one on the reused window.
let applyChain: Promise<void> = Promise.resolve();
function queueApplyShot(meta: ShotMeta): void {
  applyChain = applyChain.then(() => applyShot(meta)).catch(() => undefined);
}

async function start(): Promise<void> {
  // The overlay is a second webview with its own storage, so its language is read
  // from the same setting the main window writes instead of guessed from the OS
  // locale. Nothing has been shown yet, so this cannot flash the wrong language.
  const saved = await invoke<string>("v1_get_language").catch(() => null);
  if (saved === "zh-CN" || saved === "zh-TW" || saved === "en") setLang(saved as Lang);
  applyStrings();
  renderToolbar();
  // Reuse path: the window is hidden with an old shot still on its page, and
  // this event is what swaps in the fresh one. Registered before the poll so a
  // capture cannot slip through between the two.
  await listen<ShotMeta>("qbird://capture-ready", (event) => {
    queueApplyShot(event.payload);
  });
  const captured = await waitForShot();
  if (!captured) {
    loading.textContent = t("capture.expired");
    await revealWindow();
    window.setTimeout(() => {
      void invoke("v1_end_capture", { path: null }).catch(() => undefined);
    }, 1200);
    return;
  }
  await applyShot(captured);
}

renderToolbar();
void start();
