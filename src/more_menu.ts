export interface MoreMenuEntry {
  labelKey: string;
  page: string;
  settingsTab?: string;
}

// Visible More menu entries. All data/backup/restore flows are consolidated
// into a single "Backup & Migration" entry that opens the backup settings tab
// (full backup, per-conversation chat, identity archive). Notes and tasks keep
// their in-window export buttons because they are standalone windows.
export const MORE_MENU_ENTRIES: readonly MoreMenuEntry[] = [
  { labelKey: "menu.settings", page: "settings" },
  { labelKey: "menu.backupCenter", page: "settings", settingsTab: "backup" },
  { labelKey: "menu.about", page: "about" },
];

export function moreMenuHtml(t: (key: string) => string): string {
  return MORE_MENU_ENTRIES.map((entry) => {
    const tab = entry.settingsTab ? ` data-settings-tab="${entry.settingsTab}"` : "";
    return `<button data-page="${entry.page}"${tab} role="menuitem">${t(entry.labelKey)}</button>`;
  }).join("");
}
