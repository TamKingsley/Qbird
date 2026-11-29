// Leaving and dissolving a group are the same irreversible act from the user's
// point of view: membership ends and no new messages arrive. Every surface that
// can trigger it (chat header, members panel, conversation card, group settings)
// asks the same question through this helper, so the guard never depends on
// which button was clicked and the two actions cannot drift apart again.
//
// The module stays dependency-free: callers pass the translator, which keeps the
// copy in i18n.ts and lets the dialog be covered by a plain node test.

export type GroupExit = "leave" | "dissolve";

type Translate = (key: string) => string;
type Confirm = (message: string) => boolean;

/// The one set of i18n keys behind the dialog; members and owners differ only in
/// which of the two is used.
export const GROUP_EXIT_KEYS: Record<GroupExit, string> = {
  leave: "group.leave.confirm",
  dissolve: "group.dissolve.confirm",
};

/// Owners dissolve, everyone else leaves.
export function groupExitKind(isOwner: boolean): GroupExit {
  return isOwner ? "dissolve" : "leave";
}

export function groupExitQuestion(kind: GroupExit, translate: Translate): string {
  return translate(GROUP_EXIT_KEYS[kind]);
}

/// Asks for confirmation and reports what the user agreed to, or `null` when the
/// dialog was dismissed. Callers must perform no work on `null`.
export function confirmGroupExit(
  isOwner: boolean,
  translate: Translate,
  confirm: Confirm = nativeConfirm,
): GroupExit | null {
  const kind = groupExitKind(isOwner);
  return confirm(groupExitQuestion(kind, translate)) ? kind : null;
}

/// Backend command behind each exit kind, so callers do not branch on strings.
export function groupExitCommand(kind: GroupExit): "v1_leave_group" | "v1_dissolve_group" {
  return kind === "dissolve" ? "v1_dissolve_group" : "v1_leave_group";
}

function nativeConfirm(message: string): boolean {
  if (typeof window === "undefined" || typeof window.confirm !== "function") return false;
  return window.confirm(message);
}
