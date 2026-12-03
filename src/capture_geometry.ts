/// Geometry helpers for the screenshot overlay.
///
/// The Rust side captures the whole virtual desktop in *physical* pixels and
/// opens an overlay window with exactly that physical size. WebView lays out its
/// page in *logical* (CSS) pixels scaled by the monitor the window lives on.
/// Because the window's physical size equals the image's physical size, the
/// image→viewport ratio is the true CSS→physical factor — on every monitor,
/// even when displays use different DPI scales. Keeping this in a pure module
/// makes the multi-monitor math unit-testable without launching the WebView.

export type PixelSize = { width: number; height: number };
export type Scale = { x: number; y: number };
export type Rect = { x: number; y: number; w: number; h: number };

function isPositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/// Physical-pixel-per-CSS-pixel scale for each axis, derived from the captured
/// image size and the overlay viewport size.
///
/// This is preferred over a single reported DPI scale: with multiple monitors at
/// different DPI, no one system DPI describes the whole virtual desktop, but the
/// image/viewport ratio always does because both cover the same physical area.
/// `reportedDpiScale` is used only when the viewport is unknown (e.g. an early
/// layout pass before the window has been sized).
export function captureScale(
  shot: PixelSize,
  view: PixelSize,
  reportedDpiScale = 0,
): Scale {
  const fallback = isPositive(reportedDpiScale) ? reportedDpiScale : 1;
  // A zero viewport means the window has not been laid out yet; the image/viewport
  // ratio would be meaningless, so fall back to the reported DPI scale instead.
  if (!isPositive(shot.width) || !isPositive(shot.height) ||
      !isPositive(view.width) || !isPositive(view.height)) {
    return { x: fallback, y: fallback };
  }
  return { x: shot.width / view.width, y: shot.height / view.height };
}

/// Converts a CSS-pixel selection into physical pixels within the captured image.
export function rectToPhysical(rect: Rect, scale: Scale): Rect {
  return {
    x: rect.x * scale.x,
    y: rect.y * scale.y,
    w: rect.w * scale.x,
    h: rect.h * scale.y,
  };
}

/// Dimension label shown above the selection, in physical pixels.
export function physicalSize(rect: Pick<Rect, "w" | "h">, scale: Scale): string {
  return `${Math.round(rect.w * scale.x)} × ${Math.round(rect.h * scale.y)}`;
}

/// Clamps a coordinate into the overlay viewport. Kept here so selection bounds
/// are enforced identically for draw / move / resize paths.
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
