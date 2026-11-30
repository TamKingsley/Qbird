/** Stable ISO day so the range reads the same on every machine and is testable. */
export function syncDay(stamp: number): string {
  return new Date(stamp * 1000).toISOString().slice(0, 10);
}

export function syncRangeLabel(first: number, last: number): string {
  const from = syncDay(first);
  const to = syncDay(last);
  return from === to ? from : `${from} — ${to}`;
}
