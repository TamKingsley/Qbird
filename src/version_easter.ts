/// Easter egg for the About page: tap the current-version value seven times to
/// reveal build and authorship details. Kept in its own module so the tap
/// counter is testable and the About page renderer stays untouched.

export const TAP_TARGET = 7;
const TAP_WINDOW = 3000;

export class VersionTapCounter {
  private count = 0;
  private last = 0;

  /** Returns true exactly once when the seventh tap lands inside the window. */
  tap(now: number): boolean {
    if (now - this.last > TAP_WINDOW) this.count = 0;
    this.last = now;
    this.count += 1;
    if (this.count >= TAP_TARGET) {
      this.count = 0;
      return true;
    }
    return false;
  }

  reset(): void {
    this.count = 0;
    this.last = 0;
  }
}

/** Only the version value in the About card's first detail row is tappable. */
export function isVersionTarget(node: EventTarget | null): boolean {
  if (!(node instanceof Element)) return false;
  const dd = node.closest("dd");
  if (!dd) return false;
  const row = dd.closest(".about dl > div");
  return row?.firstElementChild?.tagName === "DT" && dd === row.lastElementChild;
}
