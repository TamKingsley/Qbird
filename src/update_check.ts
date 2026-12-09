/// GitHub Releases are public and CORS-enabled; the Tauri CSP allows this one
/// host. Everything here is side-effect free except the explicit load/save
/// helpers, so the version and body logic can be unit tested in Node.

export interface ReleaseInfo {
  tag: string;
  name: string;
  body: string;
  prerelease: boolean;
  published_at: string;
  html_url: string;
}

export type UpdateState = {
  loading: boolean;
  error: string | null;
  releases: ReleaseInfo[];
  checkedAt: number | null;
};

const API = "https://api.github.com/repos/TamKingsley/Qbird/releases?per_page=10";
const CACHE_KEY = "qbird.updateCache";
const CACHE_TTL = 30 * 60 * 1000;

export function initialUpdateState(): UpdateState {
  return { loading: false, error: null, releases: [], checkedAt: null };
}

function isRelease(value: unknown): value is ReleaseInfo {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.tag_name === "string" &&
    typeof item.name === "string" &&
    typeof item.body === "string" &&
    typeof item.published_at === "string" &&
    typeof item.html_url === "string"
  );
}

export function parseReleases(payload: unknown): ReleaseInfo[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter(isRelease).map((item) => {
    const raw = item as unknown as Record<string, unknown>;
    return {
      tag: raw.tag_name as string,
      name: raw.name as string,
      body: raw.body as string,
      prerelease: raw.prerelease === true,
      published_at: raw.published_at as string,
      html_url: raw.html_url as string,
    };
  });
}

/** Compare dot-separated numeric versions; missing segments count as zero. */
export function compareVersions(a: string, b: string): number {
  const left = a
    .replace(/^v/i, "")
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  const right = b
    .replace(/^v/i, "")
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function isNewer(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0;
}

/** Latest release by published date, independent of the API's own ordering. */
export function latestRelease(releases: ReleaseInfo[]): ReleaseInfo | null {
  if (!releases.length) return null;
  return releases.reduce((best, item) => (item.published_at > best.published_at ? item : best));
}

/** Plain-text summary of a changelog body: headings and bullets, no markdown. */
export function releaseSummary(body: string, maxLines = 3): string {
  const lines = body
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#{1,6}\s*/, "")
        .replace(/^\s*[-*]\s*/, "")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^\[.*\]\s*$/.test(line));
  return lines.slice(0, maxLines).join(" · ");
}

export function formatReleaseDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(0, 10);
  return date.toISOString().slice(0, 10);
}

export function loadCachedReleases(): UpdateState {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return initialUpdateState();
    const parsed = JSON.parse(raw) as { at?: number; releases?: unknown };
    const releases = parseReleases(parsed.releases);
    if (!releases.length || typeof parsed.at !== "number") return initialUpdateState();
    if (Date.now() - parsed.at > CACHE_TTL) return initialUpdateState();
    return { loading: false, error: null, releases, checkedAt: parsed.at };
  } catch {
    return initialUpdateState();
  }
}

export function saveCachedReleases(releases: ReleaseInfo[]): number {
  const at = Date.now();
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at, releases }));
  } catch {
    /* storage unavailable: cache is best-effort */
  }
  return at;
}

export async function fetchReleases(): Promise<ReleaseInfo[]> {
  const response = await fetch(API, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseReleases(await response.json());
}
