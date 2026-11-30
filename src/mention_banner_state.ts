export type MentionBannerState = {
  pending: string[];
  label: string;
  count: string;
};

export function mentionStorageKey(): string {
  return "qbird.group-mentions.viewed";
}

export function parseViewedMentions(raw: string | null): Set<string> {
  const viewed = new Set<string>();
  if (!raw) return viewed;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const id of parsed) if (typeof id === "string") viewed.add(id);
    }
  } catch {
    // Corrupt or outdated local state must never hide a mention.
  }
  return viewed;
}

export function serializeViewedMentions(ids: Iterable<string>): string {
  return JSON.stringify([...ids]);
}

export function pendingMentionIds(ids: string[], viewed: ReadonlySet<string>): string[] {
  return ids.filter((id) => !viewed.has(id));
}

export function mentionBannerState(ids: string[], viewed: ReadonlySet<string>): MentionBannerState {
  const pending = pendingMentionIds(ids, viewed);
  return {
    pending,
    label:
      pending.length === 0
        ? ""
        : pending.length === 1
          ? "有人 @ 你，点击查看"
          : "有人 @ 你，点击查看最早一条",
    count: pending.length > 1 ? String(pending.length) : "",
  };
}
