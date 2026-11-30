/// Pure helpers for the contact card, kept dependency-free for node tests.

export function profileName(remark: string | null | undefined, displayName: string): string {
  const trimmed = remark?.trim();
  return trimmed || displayName;
}

export function shortFingerprint(fingerprint: string): string {
  return fingerprint.length > 8 ? fingerprint.slice(0, 8) : fingerprint;
}
