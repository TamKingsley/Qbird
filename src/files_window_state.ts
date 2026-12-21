/// Pure helpers for the standalone files window (files.html). Kept free of DOM
/// and Tauri imports so the selection/filter/state rules stay easy to test.

export type FilesScope =
  | { mode: "all" }
  | { mode: "conversation"; kind: "self" | "direct" | "group"; target: string }
  | { mode: null };

export type FilesCategory = "all" | "image" | "document";
export type FilesDirection = "all" | "incoming" | "outgoing";

/// Raw row returned by `v1_list_conversation_files` / `v1_list_all_files`.
export type ConversationFile = {
  id: string;
  conversation_kind: string;
  conversation_id: string;
  conversation_name: string;
  sender: string;
  sender_name: string;
  file_name: string | null;
  file_size: number | null;
  direction: string;
  status: string | null;
  created_at: number;
  logical: number;
  recalled_at: number | null;
};

export type FileConversation = {
  kind: string;
  id: string;
  name: string;
  file_count: number;
};

export type FilesListState = "loading" | "error" | "empty" | "rows";

export function parseFilesScope(search: string): FilesScope {
  const params = new URLSearchParams(search);
  const scope = params.get("scope") ?? "all";
  if (scope === "all") return { mode: "all" };
  if (scope !== "conversation") return { mode: null };
  const kind = params.get("kind");
  const id = params.get("id") ?? "";
  if (kind === "self") return { mode: "conversation", kind, target: "self" };
  if (kind !== "direct" && kind !== "group") return { mode: null };
  if (!id || id === "undefined") return { mode: null };
  return { mode: "conversation", kind, target: id };
}

export function filesListState(
  loading: boolean,
  error: string,
  visibleRows: number,
): FilesListState {
  if (loading) return "loading";
  if (error) return "error";
  return visibleRows === 0 ? "empty" : "rows";
}

export function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = value >= 10 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "");
  return `${rounded} ${units[unit]}`;
}

export function formatFileTime(seconds: number, showSeconds = false): string {
  const date = new Date(seconds * 1000);
  const pad = (n: number) => `${n}`.padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = showSeconds
    ? `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    : `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return `${day} ${time}`;
}

const IMAGE_EXTENSIONS = /\.(avif|bmp|gif|heic|heif|jpe?g|png|tiff?|webp)$/i;

export function isImageFileName(name: string): boolean {
  return IMAGE_EXTENSIONS.test(name);
}

/// Groups the list into the two filter tabs; every non-image file counts as a document.
export function fileCategory(name: string): "image" | "document" {
  return isImageFileName(name) ? "image" : "document";
}

export type FileStatusKey =
  | "files.recalled"
  | "files.statusCompleted"
  | "files.statusTransferring"
  | "files.statusPaused"
  | "files.statusFailed"
  | "files.statusPending"
  | "files.statusMissing";

export function fileStatusKey(row: {
  status: string | null;
  recalled_at: number | null;
}): FileStatusKey {
  if (row.recalled_at !== null) return "files.recalled";
  switch (row.status) {
    case "completed":
      return "files.statusCompleted";
    case "transferring":
      return "files.statusTransferring";
    case "paused":
      return "files.statusPaused";
    case "failed":
      return "files.statusFailed";
    case "pending":
      return "files.statusPending";
    default:
      return "files.statusMissing";
  }
}

/// Only a completed, non-recalled attachment can be previewed, revealed or copied.
export function canOperateFile(row: {
  status: string | null;
  recalled_at: number | null;
}): boolean {
  return row.status === "completed" && row.recalled_at === null;
}

/// Format badge used in the file row icon; "image" rows use the picture icon,
/// everything else shares the document icon.
export function fileBadge(name: string): string {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (!ext) return "file";
  if (isImageFileName(name)) return "image";
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "archive";
  return "file";
}

export function resolveConversationLabel(
  kind: "self" | "direct" | "group",
  target: string,
  contacts: Array<{ fingerprint: string; display_name?: string; remark?: string | null }>,
  groups: Array<{ id: string; name?: string }>,
  selfLabel: string,
): string {
  if (kind === "self") return selfLabel;
  if (kind === "direct") {
    const hit = contacts.find((contact) => contact.fingerprint === target);
    return hit?.remark?.trim() || hit?.display_name?.trim() || target.slice(0, 8);
  }
  const hit = groups.find((group) => group.id === target);
  return hit?.name?.trim() || target.slice(0, 8);
}
