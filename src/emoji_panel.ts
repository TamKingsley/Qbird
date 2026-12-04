// Pure helper for the composer sticker picker. Kept dependency-free so the
// focus-collapse rule can be covered by a plain node test, the same way
// side_panel.ts and group_exit.ts are.

/// The composer inputs that own an emoji panel: two contenteditable editors
/// (direct/group) and one textarea (self chat).
const COMPOSER_INPUT_IDS = ["direct-input", "group-input", "self-input"];

/// Only a real pointer press on a composer input collapses its sticker panel.
/// A programmatic focus() after picking an emoji must NOT collapse it, so that
/// several stickers can be inserted in a row.
export function isComposerInput(id: string | undefined): boolean {
  return !!id && COMPOSER_INPUT_IDS.includes(id);
}
