/// Local-only group preferences. Kept dependency-free so the key shape and
/// default-on decoding can be covered by a plain node test.

export const SHOW_GROUP_NAMES_PREF = "ui_show_group_names";

/** Absent means on: the app has always shown sender names until now. */
export function parseShowGroupNames(raw: string | null): boolean {
  return raw !== "0";
}

export function aliasKey(groupId: string): string {
  return `ui_group_alias:${groupId}`;
}

export function remarkKey(groupId: string): string {
  return `ui_group_remark:${groupId}`;
}
