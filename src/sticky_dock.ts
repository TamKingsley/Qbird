/** Dock geometry for frameless sticky notes (pure, no DOM/Tauri dependency). */
export type Edge = "left" | "right" | "top" | "bottom";
export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * Expand a docked note in place: slide it fully on-screen at the SAME edge it
 * is docked to, keeping most of its body under the cursor. Jumping back to the
 * old pre-dock position moves the window out from under the pointer, firing
 * mouseleave -> re-dock -> mouseenter, which loops forever (visible blinking).
 */
export function revealPosition(
  edge: Edge,
  current: Point,
  size: { width: number; height: number },
  workArea: Rect,
): Point {
  const { x: left, y: top, width: aw, height: ah } = workArea;
  const right = left + aw;
  const bottom = top + ah;
  if (edge === "left" || edge === "right") {
    return {
      x: edge === "left" ? left : right - size.width,
      y: clamp(current.y, top, bottom - size.height),
    };
  }
  return {
    x: clamp(current.x, left, right - size.width),
    y: edge === "top" ? top : bottom - size.height,
  };
}
