export type RecordsListState = "loading" | "error" | "empty" | "rows";

export function recordsListState(
  loading: boolean,
  error: string,
  visibleRows: number,
): RecordsListState {
  if (loading) return "loading";
  if (error) return "error";
  return visibleRows === 0 ? "empty" : "rows";
}

export type HistoryDateRange = { since: number | null; until: number | null; invalid: boolean };

function localDayBoundary(value: string, nextDay: boolean): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  if (year < 1 || year > 9999) return null;
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
    return null;
  if (nextDay) date.setDate(date.getDate() + 1);
  return Math.floor(date.getTime() / 1000) - (nextDay ? 1 : 0);
}

export function historyDateRange(from: string, to: string): HistoryDateRange {
  const since = from ? localDayBoundary(from, false) : null;
  const until = to ? localDayBoundary(to, true) : null;
  const invalid =
    (!!from && since === null) ||
    (!!to && until === null) ||
    (since !== null && until !== null && since > until);
  return { since: invalid ? null : since, until: invalid ? null : until, invalid };
}

/// Formats a local calendar day the way an `<input type="date">` expects it.
/// The records window opens on today, so this also seeds the default filter.
export function todayValue(now: Date = new Date()): string {
  const pad = (n: number) => `${n}`.padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export type ConversationHandle =
  { kind: "self" | "direct" | "group"; target: string } | { kind: null; target: "" };

/// Normalises the conversation handle from the window URL. The storage layer
/// keys the self conversation off the literal "self" target and rejects an
/// empty id, so self must never carry the `id` parameter. Invalid kinds are
/// reported as null so the caller can fail instead of firing a broken IPC.
export function normalizeConversation(kind: string | null, id: string | null): ConversationHandle {
  if (kind !== "self" && kind !== "direct" && kind !== "group") return { kind: null, target: "" };
  return { kind, target: kind === "self" ? "self" : (id ?? "") };
}

/// Resolves the name shown in a records-window title. The contacts endpoint
/// returns `display_name`/`remark`; reading a nonexistent `nickname` would
/// stringify to the literal "undefined" in a template string. Never emit that
/// word: fall back to the truncated id instead.
export function resolveRecordsPeerName(
  kind: "direct" | "group",
  peerId: string,
  contacts: Array<{ fingerprint: string; display_name?: string; remark?: string | null }>,
  groups: Array<{ id: string; name?: string }>,
): string {
  if (!peerId || peerId === "undefined") return "";
  const fallback = peerId.slice(0, 8);
  if (kind === "direct") {
    const hit = contacts.find((contact) => contact.fingerprint === peerId);
    return hit?.remark?.trim() || hit?.display_name?.trim() || fallback;
  }
  const hit = groups.find((group) => group.id === peerId);
  return hit?.name?.trim() || fallback;
}
