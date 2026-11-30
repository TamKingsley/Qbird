/// Live transfer speed from successive progress samples.
///
/// The backend only reports the absolute byte count every 1 MB (and the UI polls
/// every 1.5 s), so speed is derived here instead of adding a wire field. Keeping
/// it in a separate module lets both direct and group chats share the same rules.

type Sample = { bytes: number; at: number; speed: number };

const MIN_INTERVAL_MS = 200;
const MAX_INTERVAL_MS = 6000;
const SMOOTHING = 0.35;

export class SpeedTracker {
  private samples = new Map<string, Sample>();

  /// Returns bytes per second, or 0 when there is not enough data yet.
  sample(id: string, bytes: number, active: boolean, now = Date.now()): number {
    if (!active) {
      this.samples.delete(id);
      return 0;
    }
    const previous = this.samples.get(id);
    if (!previous || bytes < previous.bytes || now - previous.at > MAX_INTERVAL_MS) {
      this.samples.set(id, { bytes, at: now, speed: 0 });
      return 0;
    }
    const elapsed = now - previous.at;
    if (elapsed < MIN_INTERVAL_MS) return previous.speed;
    const instant = ((bytes - previous.bytes) * 1000) / elapsed;
    const speed =
      previous.speed > 0 ? previous.speed * (1 - SMOOTHING) + instant * SMOOTHING : instant;
    this.samples.set(id, { bytes, at: now, speed });
    return speed;
  }

  /// Last computed speed without advancing the sample.
  speedOf(id: string): number {
    return this.samples.get(id)?.speed ?? 0;
  }

  clear(id: string): void {
    this.samples.delete(id);
  }

  clearAll(): void {
    this.samples.clear();
  }
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "0 KB/s";
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`;
}

/// Remaining seconds; 0 means unknown or already finished.
export function remainingSeconds(bytes: number, total: number, speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0 || total <= bytes) return 0;
  return (total - bytes) / speed;
}
