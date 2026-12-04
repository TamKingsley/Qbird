/// Layer-based eraser: removes annotation ops under the stroke, leaves the
/// base screenshot untouched. Each stroke is one undoable operation.

import { registerTool } from "./capture_tools";

const settings = { radius: 18 };
let drawing = false;

function emit(x: number, y: number, phase: "start" | "move" | "end"): void {
  document.querySelector(".toolbar")?.dispatchEvent(
    new CustomEvent("eraser-stroke", {
      bubbles: true,
      detail: { x, y, radius: settings.radius, phase },
    }),
  );
}

registerTool({
  id: "eraser",
  label: "capture.tool.eraser",
  onDown: (event) => {
    drawing = true;
    emit(event.clientX, event.clientY, "start");
  },
  onMove: (event) => {
    if (drawing) emit(event.clientX, event.clientY, "move");
  },
  onUp: (event) => {
    if (drawing) emit(event.clientX, event.clientY, "end");
    drawing = false;
  },
  properties: (host) => {
    host.innerHTML =
      `<label class="prop-label">Size</label>` +
      `<input type="range" data-erase-size min="6" max="60" value="${settings.radius}" title="Eraser size">`;
    host.querySelector<HTMLInputElement>("[data-erase-size]")?.addEventListener("input", (event) => {
      settings.radius = Number((event.currentTarget as HTMLInputElement).value);
    });
  },
});
