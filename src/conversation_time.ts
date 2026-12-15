/// Pure WeChat-style stamp for the conversation list. Kept free of runtime
/// imports so plain node tests can exercise the today/yesterday/M-D rules.
export type ConversationTimeLabels = {
  yesterday: string;
  today?: (h: number, m: number) => string;
};

export function formatConversationTime(
  createdAt: number,
  labels: ConversationTimeLabels,
  now: Date = new Date(),
): string {
  if (!createdAt || createdAt <= 0) return "";
  const date = new Date(createdAt * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOfToday - startOfDay) / 86400000);
  if (days === 0)
    return labels.today
      ? labels.today(date.getHours(), date.getMinutes())
      : `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (days === 1) return labels.yesterday;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}/${date.getDate()}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
