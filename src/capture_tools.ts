/// Tool descriptors and the registry shared by the capture shell and tool modules.
/// Kept separate from `capture.ts` so tool modules can register without a cycle.

import type { Scale } from "./capture_geometry";
import type { EditOp, ToolId } from "./capture_editor";

export type ToolContext = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  scale: Scale;
  selection: { x: number; y: number; w: number; h: number };
  commit: (op: EditOp) => void;
  setDraft: (op: EditOp | null) => void;
  draft: EditOp | null;
};

export type ToolDescriptor = {
  id: ToolId;
  /// i18n key; the toolbar resolves it through t() so the overlay follows the
  /// app language instead of the webview locale.
  label: string;
  onDown?: (event: PointerEvent, context: ToolContext) => void;
  onMove?: (event: PointerEvent, context: ToolContext) => void;
  onUp?: (event: PointerEvent, context: ToolContext) => void;
  render?: (ctx: CanvasRenderingContext2D, op: EditOp, scale: Scale) => void;
  properties?: (host: HTMLElement) => void;
};

const tools = new Map<ToolId, ToolDescriptor>();

export function registerTool(tool: ToolDescriptor): void {
  tools.set(tool.id, tool);
}

export function getTool(id: ToolId): ToolDescriptor | undefined {
  return tools.get(id);
}

export function registeredTools(): ToolDescriptor[] {
  return [...tools.values()];
}

export const TOOL_ORDER: ToolId[] = [
  "select",
  "rect",
  "ellipse",
  "pen",
  "arrow",
  "text",
  "number",
  "mosaic",
  "eraser",
];
