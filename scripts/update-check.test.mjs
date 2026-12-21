import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  compareVersions,
  fetchReleases,
  isNewer,
  latestRelease,
  parseCachedReleases,
  parseCnbReleases,
  parseReleases,
  parseUpdateSourcePref,
  preferredSource,
  releaseSummary,
  sourceOrder,
} from "../src/update_check.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const mod = read("../src/update_check.ts");
const main = read("../src/main.ts");
const i18n = read("../src/i18n.ts");
const css = read("../src/style.css");
const conf = read("../src-tauri/tauri.conf.json");
const rust = read("../src-tauri/src/update_source.rs");
const lib = read("../src-tauri/src/lib.rs");
const workflow = read("../.github/workflows/release.yml");
const mirror = read("../scripts/mirror-cnb-release.mjs");

const cnbFixture = [
  {
    tag_name: "v0.2.5",
    name: "v0.2.5",
    body: "Adds QRoost\n\n### Added\n- Shared directories",
    prerelease: true,
    published_at: "2026-12-20T12:30:48Z",
  },
];

test("version comparison handles tags, missing segments and equal values", () => {
  assert.equal(compareVersions("v0.2.5", "0.2.4"), 1);
  assert.equal(compareVersions("0.2.4", "0.2.5"), -1);
  assert.equal(compareVersions("v1.2", "1.2.0"), 0);
  assert.equal(isNewer("v0.2.5", "0.2.4"), true);
  assert.equal(isNewer("0.2.4", "0.2.4"), false);
});

test("GitHub release parsing filters malformed entries and keeps required fields", () => {
  assert.match(mod, /function isRelease\(value: unknown\): value is ReleaseInfo/);
  assert.match(mod, /typeof item\.published_at === "string"/);
  assert.match(mod, /tag: raw\.tag_name as string/);
  const releases = parseReleases([
    {
      tag_name: "v1.0.0",
      name: "v1.0.0",
      body: "notes",
      prerelease: false,
      published_at: "2026-01-01T00:00:00Z",
      html_url: "https://github.com/TamKingsley/Qbird/releases/tag/v1.0.0",
      assets: [
        {
          name: "Qbird-1.0.0-windows-x64-setup.exe",
          browser_download_url:
            "https://github.com/TamKingsley/Qbird/releases/download/v1.0.0/Qbird-1.0.0-windows-x64-setup.exe",
          digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        { name: "broken-without-url" },
      ],
    },
    { tag_name: "missing-fields" },
  ]);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].html_url, "https://github.com/TamKingsley/Qbird/releases/tag/v1.0.0");
  assert.equal(releases[0].assets.length, 1);
  assert.equal(releases[0].assets[0].sha256, "a".repeat(64));
});

test("CNB response is normalised and gets a release page URL", () => {
  assert.match(mod, /export function parseCnbReleases\(payload: unknown\): ReleaseInfo\[\]/);
  const [release] = parseCnbReleases(cnbFixture);
  assert.equal(release.tag, "v0.2.5");
  assert.equal(release.name, "v0.2.5");
  assert.equal(release.prerelease, true);
  assert.equal(release.published_at, "2026-12-20T12:30:48Z");
  assert.equal(release.html_url, "https://cnb.cool/TamKingsley/Qbird/-/releases/tag/v0.2.5");
  const [withAssets] = parseCnbReleases([
    {
      ...cnbFixture[0],
      assets: [
        {
          name: "Qbird-0.2.5-windows-x64-setup.exe",
          browser_download_url:
            "https://cnb.cool/TamKingsley/Qbird/-/releases/download/v0.2.5/Qbird-0.2.5-windows-x64-setup.exe",
          hash_algo: "sha256",
          hash_value: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
      ],
    },
  ]);
  assert.equal(withAssets.assets[0].sha256, "b".repeat(64));
  assert.deepEqual(parseCnbReleases({ not: "an array" }), []);
  assert.deepEqual(parseCnbReleases([{ tag_name: "v1" }]), []);
});

test("cached releases use the normalized shape and keep assets", () => {
  const cached = parseCachedReleases([
    {
      tag: "v0.2.5",
      name: "v0.2.5",
      body: "notes",
      prerelease: true,
      published_at: "2026-12-20T12:30:48Z",
      html_url: "https://github.com/TamKingsley/Qbird/releases/tag/v0.2.5",
      assets: [
        { name: "Qbird.exe", url: "https://example.invalid/Qbird.exe", sha256: "c".repeat(64) },
      ],
    },
  ]);
  assert.equal(cached.length, 1);
  assert.equal(cached[0].tag, "v0.2.5");
  assert.equal(cached[0].assets[0].sha256, "c".repeat(64));
  assert.match(mod, /parseCachedReleases\(parsed\.releases\)/);
});

test("release workflow publishes and mirrors SHA256SUMS", () => {
  const sumsIndex = workflow.indexOf("name: Generate SHA256SUMS");
  const publishIndex = workflow.indexOf("name: Publish GitHub Release");
  assert.ok(
    sumsIndex > 0 && publishIndex > sumsIndex,
    "checksums must be generated before publishing",
  );
  assert.ok(workflow.includes("release-assets/SHA256SUMS"));
  assert.ok(mirror.includes("name === checksumsFile"), "CNB mirror must upload SHA256SUMS too");
});

test("update dialog lists downloadable assets with SHA-256", () => {
  assert.ok(main.includes("about.updateFiles"));
  assert.ok(main.includes("asset.sha256"));
  assert.ok(main.includes('data-action="update-copy-hash"'));
  assert.ok(main.includes("about.updateNoFiles"));
  for (const selector of [".upd-files", ".upd-file-name", ".upd-copy", ".upd-hash"]) {
    assert.ok(css.includes(selector), `missing style ${selector}`);
  }
});

test("latest release is chosen by publish date, not API order", () => {
  const releases = parseCnbReleases([
    { ...cnbFixture[0], tag_name: "v0.2.4", published_at: "2026-12-18T00:00:00Z" },
    cnbFixture[0],
  ]);
  assert.equal(latestRelease(releases)?.tag, "v0.2.5");
  assert.equal(latestRelease([]), null);
});

test("summary strips markdown and caps the line count", () => {
  const summary = releaseSummary("# Title\n\n- one\n- two\n- three\n- four", 3);
  assert.equal(summary, "Title · one · two");
  assert.match(mod, /slice\(0, maxLines\)/);
});

test("auto prefers CNB for Chinese and GitHub for other languages", () => {
  assert.equal(preferredSource("zh-CN"), "cnb");
  assert.equal(preferredSource("zh-TW"), "cnb");
  assert.equal(preferredSource("en"), "github");
  assert.deepEqual(sourceOrder("auto", "zh-CN"), ["cnb", "github"]);
  assert.deepEqual(sourceOrder("auto", "en"), ["github", "cnb"]);
  assert.deepEqual(sourceOrder("github", "zh-CN"), ["github"]);
  assert.deepEqual(sourceOrder("cnb", "en"), ["cnb"]);
});

test("stored update source prefers auto for unknown values", () => {
  assert.equal(parseUpdateSourcePref("cnb"), "cnb");
  assert.equal(parseUpdateSourcePref("github"), "github");
  assert.equal(parseUpdateSourcePref("auto"), "auto");
  assert.equal(parseUpdateSourcePref("bogus"), "auto");
  assert.equal(parseUpdateSourcePref(null), "auto");
});

test("auto mode falls back to the other source when the first fails", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("cnb.cool")) throw new Error("blocked");
    return {
      ok: true,
      json: async () => [
        {
          tag_name: "v0.2.5",
          name: "v0.2.5",
          body: "notes",
          prerelease: true,
          published_at: "2026-12-20T12:30:48Z",
          html_url: "https://github.com/TamKingsley/Qbird/releases/tag/v0.2.5",
        },
      ],
    };
  };
  try {
    const result = await fetchReleases("auto", "zh-CN");
    assert.equal(result.source, "github");
    assert.equal(result.releases[0].tag, "v0.2.5");
    assert.equal(calls.length, 2);
    assert.match(calls[0], /cnb\.cool/);
    assert.match(calls[1], /api\.github\.com/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("empty release list counts as a failure so auto mode continues", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => (String(url).includes("api.github.com") ? [] : cnbFixture),
  });
  try {
    const result = await fetchReleases("auto", "en");
    assert.equal(result.source, "cnb");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manual mode queries only the chosen source and does not fall back", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    throw new Error("network down");
  };
  try {
    await assert.rejects(fetchReleases("github", "zh-CN"), /network down/);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /api\.github\.com/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cache is bounded by a 30 minute TTL and remembers the source", () => {
  assert.match(mod, /CACHE_TTL = 30 \* 60 \* 1000/);
  assert.match(mod, /Date\.now\(\) - parsed\.at > CACHE_TTL/);
  assert.match(mod, /JSON\.stringify\(\{ at, releases, source \}\)/);
  assert.match(mod, /if \(pref !== "auto" && source !== pref\) return initialUpdateState\(\)/);
  assert.match(mod, /try \{[\s\S]*?catch \{/);
});

test("GitHub fetch stays timeout-bounded; CNB goes through the Rust command", () => {
  assert.match(mod, /api\.github\.com\/repos\/TamKingsley\/Qbird\/releases/);
  assert.match(mod, /AbortSignal\.timeout\(8000\)/);
  assert.match(mod, /invoke<string>\("v1_fetch_cnb_releases"\)/);
  assert.match(rust, /https:\/\/cnb\.cool\/TamKingsley\/Qbird\/-\/releases\?page=1&page_size=10/);
  assert.match(rust, /pub async fn v1_fetch_cnb_releases\(\)/);
  assert.match(lib, /update_source::v1_fetch_cnb_releases/);
});

test("about page wires the update panel, source switch, dialog and refresh", () => {
  assert.ok(main.includes("let updateState: UpdateState = loadCachedReleases()"));
  assert.ok(main.includes("function aboutView(): string"));
  assert.ok(main.includes('data-action="update-check"'));
  assert.ok(main.includes('data-action="update-detail"'));
  assert.ok(main.includes('data-action="update-close"'));
  assert.ok(main.includes('id="update-source"'));
  assert.ok(main.includes("ui_update_source"));
  assert.ok(main.includes("fetchReleases(updateSourcePref, getLang())"));
  assert.ok(main.includes('page === "about" ? aboutView()'));
  assert.ok(!main.includes('page === "about" ? `<section class="card about">'));
  assert.ok(
    !main.includes('if (page === "about") void refreshUpdates();'),
    "must not check on page load",
  );
  assert.match(main, /async function refreshUpdates\(\): Promise<void>/);
  assert.match(main, /Only called from the explicit "check" button; never on page load/);
});

test("version dialog lists both CNB and GitHub source links", () => {
  assert.ok(main.includes('href="https://cnb.cool/TamKingsley/Qbird"'));
  assert.ok(main.includes('href="https://github.com/TamKingsley/Qbird"'));
});

test("CSP allows only the GitHub API host; CNB is fetched from Rust", () => {
  assert.ok(conf.includes("connect-src ipc: http://ipc.localhost https://api.github.com;"));
  assert.ok(!conf.includes("https://api.cnb.cool"));
  assert.ok(!conf.includes("connect-src *"));
});

test("update copy exists in all three languages", () => {
  const keys = [
    "about.update",
    "about.updateChecking",
    "about.updateLatest",
    "about.updateFound",
    "about.updateFailed",
    "about.updateIdle",
    "about.updateRetry",
    "about.updateView",
    "about.updateOpen",
    "about.updateDetail",
    "about.updateCurrent",
    "about.updatePublished",
    "about.updateNotes",
    "about.updateNone",
    "about.updateSource",
    "about.updateSourceAuto",
    "about.updateFrom",
    "about.updateHint",
    "about.updateFiles",
    "about.updateFilesHint",
    "about.updateCopy",
    "about.updateCopied",
    "about.updateNoFiles",
    "about.thirdParty",
    "about.thirdPartyHint",
    "thirdParty.eyebrow",
    "thirdParty.title",
    "thirdParty.intro",
    "thirdParty.frontend",
    "thirdParty.rust",
    "thirdParty.more",
  ];
  for (const key of keys) {
    const line = i18n.split("\n").find((row) => row.includes(`'${key}'`));
    assert.ok(line, `missing i18n key ${key}`);
    assert.match(line, /zh:/);
    assert.match(line, /tw:/);
    assert.match(line, /en:/);
  }
});

test("update panel, source selector and dialog have dedicated styles", () => {
  for (const selector of [
    ".upd-panel",
    ".upd-badge.current",
    ".upd-badge.found",
    ".upd-latest",
    ".upd-source-row",
    ".upd-source-link",
    ".upd-dialog",
    ".upd-notes",
    ".upd-link",
    ".ver-link",
    ".ver-links",
    ".ver-link-btn",
    ".about-link",
    ".tp-dialog",
    ".tp-body",
    ".tp-group",
    ".tp-note",
  ]) {
    assert.ok(css.includes(selector), `missing style ${selector}`);
  }
});

test("third-party notices are reachable from About and the version dialog", () => {
  assert.ok(main.includes('data-action="third-party-open"'));
  assert.ok(main.includes("data-ver-third-party"));
  assert.ok(main.includes("function showThirdPartyNotices(): void"));
  assert.ok(main.includes("THIRD_PARTY_GROUPS"));
  const data = read("../src/third_party_notices.ts");
  assert.ok(data.includes("@tauri-apps/api"));
  assert.ok(!data.includes("heic2any"), "heic2any was replaced by the pure-Rust heifer decoder");
  const pkg = JSON.parse(read("../package.json"));
  assert.equal(pkg.dependencies.heic2any, undefined);
});
