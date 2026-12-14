/// Small per-note UI preferences that do not need a database migration.
/// localStorage access is guarded so the pure helpers stay node-testable.
export const NOTE_FONTS = [
  { value: "", label: "跟随 Qbird" },
  { value: "sans", label: "黑体" },
  { value: "serif", label: "宋体" },
  { value: "kai", label: "楷体" },
] as const;

export const REMIND_PRESETS = [
  { value: "", label: "无提醒" },
  { value: "today", label: "今天 / 稍后" },
  { value: "tomorrow", label: "明天 9:00" },
  { value: "week", label: "下周 9:00" },
] as const;

export function fontStack(value: string): string {
  if (value === "sans") return '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
  if (value === "serif") return '"SimSun", "Songti SC", "Noto Serif SC", serif';
  if (value === "kai") return '"KaiTi", "Kaiti SC", "STKaiti", serif';
  return "var(--font-ui)";
}

export function readNoteFont(id: string): string {
  try {
    return globalThis.localStorage?.getItem(`qbird.notes.font.${id}`) ?? "";
  } catch {
    return "";
  }
}

export function writeNoteFont(id: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(`qbird.notes.font.${id}`, value);
  } catch {
    // storage disabled: keep the choice for this session only
  }
}

/** Quick reminder presets, always rounded to the hour and in the future. */
export function reminderPresetEpoch(preset: string, nowSeconds: number): number | null {
  if (!preset) return null;
  const date = new Date(nowSeconds * 1000);
  date.setMinutes(0, 0, 0);
  if (preset === "today") {
    date.setHours(9);
    if (date.getTime() <= nowSeconds * 1000) date.setHours(18);
    // Late evening: fall back to the next full hour so the reminder still fires.
    if (date.getTime() <= nowSeconds * 1000) {
      date.setTime((Math.floor(nowSeconds / 3600) + 2) * 3600 * 1000);
    }
  } else if (preset === "tomorrow") {
    date.setDate(date.getDate() + 1);
    date.setHours(9);
  } else if (preset === "week") {
    date.setDate(date.getDate() + 7);
    date.setHours(9);
  } else {
    return null;
  }
  return Math.floor(date.getTime() / 1000);
}
