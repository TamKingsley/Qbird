/// Geometry helpers for the screenshot overlay.
///
/// The screenshot is captured by Rust in *physical* pixels, while pointer events
/// and CSS sizes are in *logical* (CSS) pixels. The conversion factor is the
/// system DPI scale. Keeping it in a pure module makes it unit-testable without
/// launching the WebView.

export type PixelSize = { width: number; height: number };
export type Scale = { x: number; y: number };

function isPositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/// Returns the physical-pixel-per-CSS-pixel scale for each axis.
///
/// `dpiScale` comes from the Rust capture layer and is authoritative: it is the
/// system DPI divided by 96. If it is missing or invalid (older backend, exotic
/// setup) we fall back to the ratio between the captured image size and the
/// viewport size. The fallback is what the old implementation always used.
export function captureScale(shot: PixelSize, view: PixelSize, dpiScale: number): Scale {
  if (isPositive(dpiScale)) return { x: dpiScale, y: dpiScale };
  const x = shot.width / Math.max(1, view.width);
  const y = shot.height / Math.max(1, view.height);
  return {
    x: isPositive(x) ? x : 1,
    y: isPositive(y) ? y : 1,
  };
}

/// Converts a rectangle in CSS pixels to physical pixels.
export function rectToPhysical(
  rect: { x: number; y: number; w: number; h: number },
  scale: Scale,
): { x: number; y: number; w: number; h: number } {
  return {
    x: rect.x * scale.x,
    y: rect.y * scale.y,
    w: rect.w * scale.x,
    h: rect.h * scale.y,
  };
}

/// Dimension label shown above the selection, in physical pixels.
export function physicalSize(rect: { w: number; h: number }, scale: Scale): string {
  return `${Math.round(rect.w * scale.x)} × ${Math.round(rect.h * scale.y)}`;
}
