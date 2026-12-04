/// Pure mosaic helpers. Pixelation is destructive in the exported image:
/// the source region is downsampled then drawn back up with smoothing off.

export type MosaicData = {
  x: number;
  y: number;
  w: number;
  h: number;
  block: number;
};

/// Returns a downsampled ImageData-sized descriptor for a region.
/// Split out so the arithmetic is testable without a canvas.
export function mosaicGrid(region: MosaicData): { cols: number; rows: number } {
  const block = Math.max(2, Math.round(region.block));
  return {
    cols: Math.max(1, Math.ceil(region.w / block)),
    rows: Math.max(1, Math.ceil(region.h / block)),
  };
}

/// Pixelates a source region in-place on the destination context.
export function pixelateRegion(
  source: HTMLCanvasElement | HTMLImageElement,
  ctx: CanvasRenderingContext2D,
  region: MosaicData,
  sourceScale: number,
): void {
  const sx = region.x * sourceScale;
  const sy = region.y * sourceScale;
  const sw = Math.max(1, region.w * sourceScale);
  const sh = Math.max(1, region.h * sourceScale);
  const grid = mosaicGrid({ ...region, w: sw, h: sh });
  const buffer = document.createElement("canvas");
  buffer.width = grid.cols;
  buffer.height = grid.rows;
  const bctx = buffer.getContext("2d");
  if (!bctx) return;
  bctx.imageSmoothingEnabled = true;
  bctx.drawImage(source, sx, sy, sw, sh, 0, 0, grid.cols, grid.rows);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(buffer, 0, 0, grid.cols, grid.rows, sx, sy, sw, sh);
  ctx.restore();
}

/// Simple edge heuristic: find rows/columns with high local contrast.
/// Returns candidate rectangles in CSS pixels for automatic redaction.
export function detectTextRegions(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 48,
): { x: number; y: number; w: number; h: number }[] {
  if (width < 2 || height < 2 || pixels.length < width * height * 4) return [];
  const lum = (index: number): number => {
    const i = index * 4;
    return 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
  };
  const regions: { x: number; y: number; w: number; h: number }[] = [];
  const rowStart: number[] = [];
  for (let y = 0; y < height; y += 1) {
    let changes = 0;
    for (let x = 1; x < width; x += 1) {
      if (Math.abs(lum(y * width + x) - lum(y * width + x - 1)) > threshold) changes += 1;
    }
    if (changes > width / 12) rowStart.push(y);
  }
  if (!rowStart.length) return regions;
  let top = rowStart[0];
  let bottom = top;
  for (const y of rowStart.slice(1)) {
    if (y - bottom <= 3) bottom = y;
    else {
      regions.push({ x: 0, y: top, w: width, h: bottom - top + 1 });
      top = y;
      bottom = y;
    }
  }
  regions.push({ x: 0, y: top, w: width, h: bottom - top + 1 });
  return regions;
}
