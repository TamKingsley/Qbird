/// Release lookups for the About page. Two sources are supported:
/// - GitHub Releases: public and CORS-enabled; the Tauri CSP allows this host.
/// - CNB Releases: the web endpoint returns JSON for `Accept: application/json`
///   but sends no CORS headers, so the desktop app fetches it through the
///   narrow `v1_fetch_cnb_releases` Rust command. A plain `fetch` fallback keeps
///   the module usable outside Tauri (for example in a browser preview).
/// Everything here is side-effect free except the explicit load/save helpers and
/// the fetch calls, so the version and body logic can be unit tested in Node.
import { invoke, isTauri } from "@tauri-apps/api/core";

export interface ReleaseAsset {
  name: string;
  url: string;
  sha256: string | null;
}

export interface ReleaseInfo {
  tag: string;
  name: string;
  body: string;
  prerelease: boolean;
  published_at: string;
  html_url: string;
  assets: ReleaseAsset[];
}

export type UpdateSource = "cnb" | "github";
export type UpdateSourcePref = "auto" | UpdateSource;

export type UpdateState = {
  loading: boolean;
  error: string | null;
  releases: ReleaseInfo[];
  checkedAt: number | null;
  source: UpdateSource | null;
};

const GITHUB_API = "https://api.github.com/repos/TamKingsley/Qbird/releases?per_page=10";
const CNB_API = "https://cnb.cool/TamKingsley/Qbird/-/releases?page=1&page_size=10";
const CNB_RELEASE_PAGE = "https://cnb.cool/TamKingsley/Qbird/-/releases/tag";
const CACHE_KEY = "qbird.updateCache";
const CACHE_TTL = 30 * 60 * 1000;

export function initialUpdateState(): UpdateState {
  return { loading: false, error: null, releases: [], checkedAt: null, source: null };
}

export function isUpdateSource(value: unknown): value is UpdateSource {
  return value === "cnb" || value === "github";
}

export function parseUpdateSourcePref(value: unknown): UpdateSourcePref {
  return value === "cnb" || value === "github" ? value : "auto";
}

/** Simplified and Traditional Chinese prefer CNB; other languages prefer GitHub. */
export function preferredSource(lang: string): UpdateSource {
  return lang.toLowerCase().startsWith("zh") ? "cnb" : "github";
}

/** Sources to try, in order. Manual selection never falls back. */
export function sourceOrder(pref: UpdateSourcePref, lang: string): UpdateSource[] {
  if (pref !== "auto") return [pref];
  const first = preferredSource(lang);
  return [first, first === "cnb" ? "github" : "cnb"];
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

function parseAssets(value: unknown): ReleaseAsset[] {
  if (!Array.isArray(value)) return [];
  const assets: ReleaseAsset[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name : "";
    const url =
      typeof raw.browser_download_url === "string"
        ? raw.browser_download_url
        : typeof raw.brower_download_url === "string"
          ? raw.brower_download_url
          : typeof raw.url === "string"
            ? raw.url
            : "";
    if (!name || !url) continue;
    let sha256: string | null = null;
    if (typeof raw.digest === "string" && raw.digest.toLowerCase().startsWith("sha256:")) {
      const value = raw.digest.slice(7).toLowerCase();
      if (/^[0-9a-f]{64}$/.test(value)) sha256 = value;
    } else if (
      (raw.hash_algo === undefined || raw.hash_algo === "sha256") &&
      typeof raw.hash_value === "string" &&
      /^[0-9a-f]{64}$/i.test(raw.hash_value)
    ) {
      sha256 = raw.hash_value.toLowerCase();
    } else if (typeof raw.sha256 === "string" && /^[0-9a-f]{64}$/i.test(raw.sha256)) {
      sha256 = raw.sha256.toLowerCase();
    }
    assets.push({ name, url, sha256 });
  }
  return assets;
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
      assets: parseAssets(raw.assets),
    };
  });
}

function isCnbRelease(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.tag_name === "string" &&
    typeof item.name === "string" &&
    typeof item.body === "string" &&
    typeof item.published_at === "string"
  );
}

/** CNB releases omit `html_url`; derive the release page from the tag. */
export function parseCnbReleases(payload: unknown): ReleaseInfo[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter(isCnbRelease).map((raw) => {
    const tag = raw.tag_name as string;
    return {
      tag,
      name: raw.name as string,
      body: raw.body as string,
      prerelease: raw.prerelease === true,
      published_at: raw.published_at as string,
      html_url:
        typeof raw.html_url === "string" && raw.html_url
          ? raw.html_url
          : `${CNB_RELEASE_PAGE}/${encodeURIComponent(tag)}`,
      assets: parseAssets(raw.assets),
    };
  });
}

/** Cached releases use the normalized shape written by saveCachedReleases. */
export function parseCachedReleases(payload: unknown): ReleaseInfo[] {
  if (!Array.isArray(payload)) return [];
  const releases: ReleaseInfo[] = [];
  for (const item of payload) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (
      typeof raw.tag !== "string" ||
      typeof raw.name !== "string" ||
      typeof raw.body !== "string" ||
      typeof raw.published_at !== "string" ||
      typeof raw.html_url !== "string"
    ) {
      continue;
    }
    releases.push({
      tag: raw.tag,
      name: raw.name,
      body: raw.body,
      prerelease: raw.prerelease === true,
      published_at: raw.published_at,
      html_url: raw.html_url,
      assets: parseAssets(raw.assets),
    });
  }
  return releases;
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

/**
 * Cached state, bounded by a 30 minute TTL. A manual source only reuses a
 * cache written by that same source; auto mode accepts whichever source won.
 */
export function loadCachedReleases(pref: UpdateSourcePref = "auto"): UpdateState {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return initialUpdateState();
    const parsed = JSON.parse(raw) as { at?: number; releases?: unknown; source?: unknown };
    const releases = parseCachedReleases(parsed.releases);
    if (!releases.length || typeof parsed.at !== "number") return initialUpdateState();
    if (Date.now() - parsed.at > CACHE_TTL) return initialUpdateState();
    const source = isUpdateSource(parsed.source) ? parsed.source : null;
    if (pref !== "auto" && source !== pref) return initialUpdateState();
    return { loading: false, error: null, releases, checkedAt: parsed.at, source };
  } catch {
    return initialUpdateState();
  }
}

export function saveCachedReleases(releases: ReleaseInfo[], source: UpdateSource | null): number {
  const at = Date.now();
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at, releases, source }));
  } catch {
    /* storage unavailable: cache is best-effort */
  }
  return at;
}

async function fetchGithubReleases(): Promise<ReleaseInfo[]> {
  const response = await fetch(GITHUB_API, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseReleases(await response.json());
}

async function fetchCnbReleases(): Promise<ReleaseInfo[]> {
  if (isTauri()) {
    const text = await invoke<string>("v1_fetch_cnb_releases");
    return parseCnbReleases(JSON.parse(text));
  }
  const response = await fetch(CNB_API, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseCnbReleases(await response.json());
}

async function fetchFromSource(source: UpdateSource): Promise<ReleaseInfo[]> {
  const releases = source === "cnb" ? await fetchCnbReleases() : await fetchGithubReleases();
  // An empty list is treated as a failed lookup so auto mode can try the other source.
  if (!releases.length) throw new Error("empty release list");
  return releases;
}

/**
 * Fetches releases following the preference. In auto mode the preferred source
 * is tried first and the other source is used if the first fails for any reason
 * (network error, timeout, non-2xx, malformed or empty payload). A manual
 * selection only queries that source and surfaces its error.
 */
export async function fetchReleases(
  pref: UpdateSourcePref,
  lang: string,
): Promise<{ releases: ReleaseInfo[]; source: UpdateSource }> {
  const order = sourceOrder(pref, lang);
  let lastError: unknown = null;
  for (const source of order) {
    try {
      const releases = await fetchFromSource(source);
      return { releases, source };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("no update source available");
}
