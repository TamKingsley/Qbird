/// Colour helpers with no DOM or i18n dependencies, so plain Node can test them.

/// `<input type="color">` only accepts the long form; the palettes use six-digit
/// values already, but a picked colour may arrive in any shape the OS returns.
export function normaliseHex(value: string, fallback = "#000000"): string {
  const raw = (value || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`.toLowerCase();
  }
  return fallback;
}
