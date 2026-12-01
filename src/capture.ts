// PixPin-style screenshot editor.
// The Rust side hides the main window, grabs the screen and opens this frameless
// fullscreen window. A region can be drawn, moved and resized; annotation tools
// are registered here and render into a separate canvas layered over the shot.
// The result is handed back to the chat as a staged attachment (never sent directly).
import { invoke } from "@tauri-apps/api/core";
import {
  captureScale,
  physicalSize,
  rectToPhysical,
  type Scale,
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
import "./capture_tool_text";
import "./capture_tool_mosaic";
import { pixelateRegion, type MosaicData } from "./capture_mosaic_geometry";
import { erasedIndices, visibleOps } from "./capture_erase_geometry";
import "./capture_tool_eraser";
import "./capture.css";

type Capture = { data_url: string; width: number; height: number; dpi_scale: number };
type Rect = { x: number; y: number; w: number; h: number };
type Mode = "idle" | "draw" | "move" | "resize";

const root = document.querySelector<HTMLDivElement>("#capture-root");
if (!root) throw new Error("capture root missing");

const image = document.createElement("img");
image.className = "shot";
image.alt = "Screen capture";
root.append(image);

const annotation = document.createElement("canvas");
annotation.className = "annotation-layer";
root.append(annotation);

const selection = document.createElement("div");
selection.className = "selection";
selection.innerHTML =
  '<span class="size"></span>' +
  ["nw", "n", "ne", "e", "se", "s", "sw", "w"]
    .map((dir) => `<div class="handle" data-dir="${dir}"></div>`)
    .join("");
root.append(selection);

const toolbar = document.createElement("div");
toolbar.className = "toolbar";
root.append(toolbar);

const loading = document.createElement("div");
loading.className = "loading";
loading.textContent = "Preparing screenshot…";
root.append(loading);

const sizeLabel = selection.querySelector<HTMLElement>(".size");

let shot: Capture | null = null;
let rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
let mode: Mode = "idle";
let dragStart = { x: 0, y: 0 };
let baseRect: Rect = { ...rect };
let handleDir = "";
let finishing = false;

const editor = createEditorState();
const ops: EditOp[] = [];

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

function currentScale(): Scale {
  return captureScale(
    shot ?? { width: window.innerWidth, height: window.innerHeight },
    { width: window.innerWidth, height: window.innerHeight },
    shot?.dpi_scale ?? 0,
  );
}

// --- Tool registry -------------------------------------------------------
//
// Annotation tools live in their own modules and register a descriptor here.
// `select` is built in: it owns the selection rectangle and never enters `ops`.

// Re-export so downstream modules can import from either path during migration.
export { registerTool };
export type { ToolContext, ToolDescriptor };

let draft: EditOp | null = null;

function activeTool(): ToolDescriptor | undefined {
  return getTool(editor.tool);
}

function context2d(): CanvasRenderingContext2D | null {
  return annotation.getContext("2d");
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
    if (op.tool === "mosaic") continue; // applied destructively in finish()
    getTool(op.tool)?.render?.(ctx, op, scale);
  }
  if (draft) getTool(draft.tool)?.render?.(ctx, draft, scale);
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

const FALLBACK_LABELS: Record<ToolId, string> = {
  select: "Select",
  rect: "Rectangle",
  ellipse: "Ellipse",
  pen: "Pen",
  arrow: "Arrow",
  text: "Text",
  number: "Number",
  mosaic: "Mosaic",
  eraser: "Eraser",
};
const FALLBACK_ICONS: Record<ToolId, string> = {
  select: "↖",
  rect: "□",
  ellipse: "○",
  pen: "✎",
  arrow: "↗",
  text: "T",
  number: "①",
  mosaic: "▦",
  eraser: "⌫",
};

function renderToolbar(): void {
  const toolButtons = TOOL_ORDER.map((id) => {
    const descriptor = getTool(id);
    const active = editor.tool === id;
    const label = descriptor?.label ?? FALLBACK_LABELS[id];
    const icon = descriptor?.icon ?? FALLBACK_ICONS[id];
    return `<button type="button" class="tool${active ? " active" : ""}" data-tool="${id}"` +
      `${descriptor ? "" : " disabled"} title="${label}" aria-label="${label}">` +
      `${icon}</button>`;
  }).join("");
  toolbar.innerHTML =
    `<div class="tool-group">${toolButtons}</div>` +
    '<div class="tool-group">' +
    `<button type="button" data-act="undo" title="Undo (Ctrl+Z)"${editor.history.canUndo ? "" : " disabled"}>↶</button>` +
    `<button type="button" data-act="redo" title="Redo (Ctrl+Shift+Z)"${editor.history.canRedo ? "" : " disabled"}>↷</button>` +
    "</div>" +
    '<div class="properties" data-properties></div>' +
    '<span class="hint">Drag to select · Enter to confirm · Esc to cancel</span>' +
    '<button type="button" data-act="cancel">Cancel</button>' +
    '<button type="button" class="primary" data-act="confirm">Confirm and add to composer</button>';

  const props = toolbar.querySelector<HTMLElement>("[data-properties]");
  if (props) activeTool()?.properties?.(props);
}

function setTool(id: ToolId): void {
  if (!getTool(id)) return;
  editor.tool = id;
  selection.classList.toggle("hidden-tool", id !== "select");
  renderToolbar();
}

// --- Pointer routing -----------------------------------------------------

function paint(): void {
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

function hit(event: PointerEvent): { type: Mode; dir: string } {
  const target = event.target as HTMLElement;
  const dir = target.dataset?.dir;
  if (dir) return { type: "resize", dir };
  if (target.closest(".selection")) return { type: "move", dir: "" };
  return { type: "draw", dir: "" };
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

registerTool({ id: "select", label: "Select", icon: "↖" });

function onPointerDown(event: PointerEvent): void {
  if ((event.target as HTMLElement).closest(".toolbar")) return;
  if (event.button !== 0) return;
  if (editor.tool !== "select") {
    const ctx = toolContext();
    activeTool()?.onDown?.(event, ctx as ToolContext);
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
  if (editor.tool !== "select") {
    const ctx = toolContext();
    activeTool()?.onMove?.(event, ctx as ToolContext);
    return;
  }
  if (mode === "idle") return;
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
    const ctx = toolContext();
    activeTool()?.onUp?.(event, ctx as ToolContext);
    return;
  }
  if (mode === "draw" && (rect.w < 6 || rect.h < 6)) {
    rect = { x: 0, y: 0, w: 0, h: 0 };
    paint();
  }
  mode = "idle";
  handleDir = "";
}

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
    context.drawImage(image, src.x, src.y, src.w, src.h, 0, 0, canvas.width, canvas.height);
    // Redact mosaic regions directly on the copied pixels so the original is
    // not recoverable from the exported file.
    const scale = currentScale();
    for (const index of visibleOps(ops)) {
      const op = ops[index];
      if (op.tool !== "mosaic") continue;
      const data = op.data as MosaicData;
      pixelateRegion(
        canvas,
        context,
        {
          x: (data.x - rect.x) * scale.x,
          y: (data.y - rect.y) * scale.y,
          w: data.w * scale.x,
          h: data.h * scale.y,
          block: data.block,
        },
        1,
      );
    }
    // Composite the annotation canvas on top of the crop, aligned in physical pixels.
    context.drawImage(
      annotation,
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
document.addEventListener("pointerup", onPointerUp);
document.addEventListener("dblclick", (event) => {
  if (editor.tool === "select" && mode === "idle" && (event.target as HTMLElement).closest(".selection")) {
    void finish(true);
  }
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
  else if (act === "undo") undo();
  else if (act === "redo") redo();
});
let erasePoints: { x: number; y: number }[] = [];
let eraseRadius = 18;
toolbar.addEventListener("eraser-stroke", (event) => {
  const detail = (event as CustomEvent<{
    x: number;
    y: number;
    radius: number;
    phase: "start" | "move" | "end";
  }>).detail;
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

toolbar.addEventListener("mosaic-auto", (event) => {
  const detail = (event as CustomEvent<{
    regions: { x: number; y: number; w: number; h: number }[];
    block: number;
    width: number;
    height: number;
  }>).detail;
  const scale = detail.width / Math.max(1, window.innerWidth);
  for (const region of detail.regions) {
    commit({
      tool: "mosaic",
      data: {
        x: region.x / scale,
        y: region.y / scale,
        w: region.w / scale,
        h: region.h / scale,
        block: detail.block,
        automatic: true,
      },
    });
  }
});
window.addEventListener("keydown", (event) => {
  if (event.shiftKey && event.key === "7") {
    event.preventDefault();
    if (getTool("mosaic")) setTool("mosaic");
    return;
  }
  if (event.shiftKey && event.key === "[") {
    event.preventDefault();
    const auto = toolbar.querySelector<HTMLButtonElement>("[data-mosaic-auto]");
    auto?.click();
    return;
  }
  if (event.shiftKey && event.key === "4") {
    event.preventDefault();
    if (getTool("number")) setTool("number");
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    if (event.shiftKey) redo();
    else undo();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
    event.preventDefault();
    redo();
    return;
  }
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
  annotation.width = shot.width;
  annotation.height = shot.height;
  renderAnnotations();
  renderToolbar();
  loading.remove();
}

void start();
