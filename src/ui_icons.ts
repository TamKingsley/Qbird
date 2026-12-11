import { t } from "./i18n";
/// Shared line icons for the composer toolbar. One visual language, meaning supplied by
/// the button's aria-label/title, so the toolbar never turns into a row of text buttons.
const PATHS: Record<string, string> = {
  smile:
    '<circle cx="12" cy="12" r="8.4"/><path d="M8.6 14c.8 1.3 2 2 3.4 2s2.6-.7 3.4-2"/><path d="M9.2 9.6h.02M14.8 9.6h.02" stroke-width="2.4"/>',
  image:
    '<rect x="3.6" y="5" width="16.8" height="14" rx="2.4"/><circle cx="9" cy="10" r="1.5"/><path d="m4.6 17 4.6-4.6 3.3 3.3 2.5-2.4 4.4 4.2"/>',
  folder:
    '<path d="M3.6 7.2a2 2 0 0 1 2-2h3.6l1.8 2.2h7.4a2 2 0 0 1 2 2v8.4a2 2 0 0 1-2 2H5.6a2 2 0 0 1-2-2z"/>',
  crop: '<path d="M7 3.6v13.8h13.4M3.6 7h13.8v13.4"/>',
  mic: '<rect x="9.2" y="3.6" width="5.6" height="10.4" rx="2.8"/><path d="M5.8 11.4a6.2 6.2 0 0 0 12.4 0M12 17.6v2.8"/>',
  shake:
    '<rect x="4.4" y="4.4" width="15.2" height="13.2" rx="2"/><path d="M8.4 8.6 6.6 10l1.8 1.4M6.6 13.4l1.8 1.4"/><path d="M15.6 8.6 17.4 10l-1.8 1.4M17.4 13.4l-1.8 1.4"/><path d="M10.4 13.6h3.2"/>',
  sticker:
    '<path d="M12 3.8a8.2 8.2 0 1 0 8.2 8.2H12z"/><path d="M13.6 3.9a7 7 0 0 1 6.5 6.4h-6.5z"/>',
  note: '<path d="M5.6 4.4h9.2l3.6 3.6v11.6H5.6z"/><path d="M14.8 4.4v3.6h3.6"/><path d="M8.4 11h7.2M8.4 14.4h5.4"/>',
  // Todo: checklist card — a rounded sheet with a checked row and a plain row.
  todo: '<rect x="4.4" y="4.4" width="15.2" height="15.2" rx="2.4"/><path d="m7.6 11.4 2.1 2.1 3.9-4.1"/><path d="M7.8 16.6h8.4"/>',
  // --- Sticky window bar --------------------------------------------------
  dock: '<rect x="4.2" y="5" width="15.6" height="14" rx="2"/><path d="M15.6 5v14"/>',
  undock:
    '<path d="M14 4.4h5.6V10"/><path d="M19.6 4.4 13.6 10.4"/><path d="M10 19.6H4.4V14"/><path d="M4.4 19.6l6-6"/>',
  // Always-on-top toggle. `pin` = currently on top (filled head), `pinOff` = off.
  pin: '<path d="M9 4.2h6l-.7 5.2 3.1 3H6.6l3.1-3z"/><path d="M12 12.4v7.2"/>',
  pinOff:
    '<path d="M9 4.2h6l-.7 5.2 3.1 3H6.6l3.1-3z"/><path d="M12 12.4v7.2"/><path d="M4.4 4.4 19.6 19.6"/>',
  // --- Screenshot overlay -------------------------------------------------
  // Same 24-grid, 1.6 stroke, round joins as the composer icons so the capture
  // toolbar reads as part of Qbird instead of a second visual language.
  select: '<path d="M6.4 4.2 18.2 11.6l-5.3 1.3-2.3 5.1z"/>',
  rect: '<rect x="4.2" y="5.8" width="15.6" height="12.4" rx="2.2"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="7.8" ry="6.2"/>',
  pen: '<path d="M4.6 19.4l1-3.8 9.1-9.1 2.8 2.8-9.1 9.1z"/><path d="M13.9 7.2l2.8 2.8"/>',
  arrow: '<path d="M4.8 19.2 19 5"/><path d="M11.4 5H19v7.6"/>',
  text: '<path d="M5.4 8.2V6.2h13.2v2"/><path d="M12 6.2v11.6"/><path d="M9.4 17.8h5.2"/>',
  number:
    '<circle cx="12" cy="12" r="8.2"/><path d="M10.4 9.6 12.2 8.2v7.6"/><path d="M10 15.8h4.2"/>',
  mosaic:
    '<rect x="4" y="4" width="6.6" height="6.6" rx="1.4"/><rect x="13.4" y="4" width="6.6" height="6.6" rx="1.4"/><rect x="4" y="13.4" width="6.6" height="6.6" rx="1.4"/><rect x="13.4" y="13.4" width="6.6" height="6.6" rx="1.4"/>',
  eraser:
    '<path d="M9.2 18.6h10.2"/><path d="M6.4 15.4l6.2-6.2a2 2 0 0 1 2.8 0l2 2a2 2 0 0 1 0 2.8l-4.6 4.6H9.2z"/>',
  undo: '<path d="M4.8 9.6h9.4a4.6 4.6 0 0 1 0 9.2H8.4"/><path d="M8 5.8 4.2 9.6 8 13.4"/>',
  redo: '<path d="M19.2 9.6H9.8a4.6 4.6 0 0 0 0 9.2h5.8"/><path d="M16 5.8l3.8 3.8L16 13.4"/>',
  eyedropper:
    '<path d="M14.2 5.6a2.2 2.2 0 0 1 3.1 0l1.1 1.1a2.2 2.2 0 0 1 0 3.1l-1.6 1.6-4.2-4.2z"/><path d="M12.6 7.2 6.2 13.6l-.9 3.3 3.3-.9 6.4-6.4"/>',
  // --- Workspace header ---------------------------------------------------
  // Same 24-grid and 1.6 stroke as the composer so the tab bar reads as one
  // family; meaning comes from each button's aria-label/title.
  split: '<rect x="3.6" y="4.8" width="16.8" height="14.4" rx="2.4"/><path d="M12 4.8v14.4"/>',
  expand:
    '<path d="M14 4.8h5.2V10"/><path d="M19.2 4.8 13.4 10.6"/><path d="M10 19.2H4.8V14"/><path d="M4.8 19.2l5.8-5.8"/>',
  collapse:
    '<path d="M14.6 9.4V4.2"/><path d="M14.6 9.4h5.2"/><path d="M9.4 14.6v5.2"/><path d="M9.4 14.6H4.2"/>',
  close: '<path d="M6.2 6.2 17.8 17.8"/><path d="M17.8 6.2 6.2 17.8"/>',
  check: '<path d="M5 12.6 9.8 17.4 19 6.8"/>',
  download: '<path d="M12 4.2v9.6"/><path d="M7.6 9.8 12 14.2l4.4-4.4"/><path d="M5 19.2h14"/>',
  caret: '<path d="M7 10 12 15 17 10"/>',
};

export function toolIcon(name: string): string {
  return `<svg class="tool-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${PATHS[name] ?? ""}</svg>`;
}

/// The composer toolbar shared by direct, group and self chat.
export function composerTools(
  sendAction: string,
  hint: string,
  media = true,
  shake = false,
  voice = false,
): string {
  return `<div class="compose-toolbar">
    <div class="tool-left">
      <button type="button" class="tool-btn" data-action="toggle-emoji" aria-label="${t("表情")}" title="${t("表情")}" aria-expanded="false">${toolIcon("smile")}</button>
      ${
        media
          ? `<button type="button" class="tool-btn" data-action="${sendAction}-image" aria-label="${t("图片")}" title="${t("图片")}">${toolIcon("image")}</button>
      <button type="button" class="tool-btn" data-action="${sendAction}-file" aria-label="${t("文件")}" title="${t("文件")}">${toolIcon("folder")}</button>
      <div class="tool-btn-split">
        <button type="button" class="tool-btn" data-action="${sendAction}-screenshot" aria-label="${t("截图")}" title="${t("截图")}">${toolIcon("crop")}</button>
        <button type="button" class="tool-btn split-caret" data-action="toggle-screenshot-menu" aria-haspopup="true" aria-expanded="false" aria-label="${t("screenshot.more")}" title="${t("screenshot.more")}">${toolIcon("caret")}</button>
        <div class="split-menu" data-screenshot-menu hidden role="menu">
          <button type="button" data-action="screenshot-hide" role="menuitem">${t("screenshot.hideWindow")}</button>
          <button type="button" data-action="screenshot-show" role="menuitem">${t("screenshot.showWindow")}</button>
          <button type="button" data-action="screenshot-settings" role="menuitem">${t("screenshot.settings")}</button>
        </div>
      </div>`
          : ""
      }
      ${
        voice
          ? `<button type="button" class="tool-btn voice-btn" data-action="${sendAction}-voice" aria-label="${t("tool.voice")}" title="${t("tool.voice")}">${toolIcon("mic")}</button>`
          : ""
      }
      ${
        shake
          ? `<button type="button" class="tool-btn" data-action="${sendAction}-shake" aria-label="${t("tool.shake")}" title="${t("tool.shake")}">${toolIcon("shake")}</button>`
          : ""
      }
    </div>
    <div class="tool-right">
      <span class="compose-hint">${hint}</span>
      <button type="button" class="send-btn" data-action="${sendAction}-send">${t("发送")}</button>
    </div>
  </div>`;
}
