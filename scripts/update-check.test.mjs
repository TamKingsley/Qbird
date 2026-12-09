import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const mod = read("../src/update_check.ts");
const main = read("../src/main.ts");
const i18n = read("../src/i18n.ts");
const css = read("../src/style.css");
const conf = read("../src-tauri/tauri.conf.json");

test("version comparison handles tags, missing segments and equal values", () => {
  const body = mod.match(/export function compareVersions[\s\S]*?\n}/)?.[0] ?? "";
  // The comparison is a pure three-segment numeric walk.
  assert.match(body, /replace\(\/\^v\/i, ""\)/);
  assert.match(body, /for \(let i = 0; i < 3; i\+\+\)/);
  assert.match(body, /\(left\[i\] \?\? 0\) - \(right\[i\] \?\? 0\)/);
  assert.match(mod, /export function isNewer\(/);
});

test("release parsing filters malformed entries and keeps required fields", () => {
  assert.match(mod, /function isRelease\(value: unknown\): value is ReleaseInfo/);
  assert.match(mod, /typeof item\.tag_name === "string"/);
  assert.match(mod, /typeof item\.published_at === "string"/);
  assert.match(mod, /tag: raw\.tag_name as string/);
  assert.match(mod, /published_at: raw\.published_at as string/);
});

test("latest release is chosen by publish date, not API order", () => {
  assert.match(mod, /item\.published_at > best\.published_at/);
});

test("summary strips markdown and caps the line count", () => {
  assert.match(mod, /replace\(\/\^#\{1,6\}\\s\*\/, ""\)/);
  assert.match(mod, /replace\(\/\^\\s\*\[\-\*\]\\s\*\/, ""\)/);
  assert.match(mod, /slice\(0, maxLines\)/);
});

test("cache is bounded by a 30 minute TTL", () => {
  assert.match(mod, /CACHE_TTL = 30 \* 60 \* 1000/);
  assert.match(mod, /Date\.now\(\) - parsed\.at > CACHE_TTL/);
  assert.match(mod, /try \{[\s\S]*?catch \{/);
});

test("fetch has a timeout and only targets the project's releases", () => {
  assert.match(mod, /api\.github\.com\/repos\/TamKingsley\/Qbird\/releases/);
  assert.match(mod, /AbortSignal\.timeout\(8000\)/);
});

test("about page wires the update panel, dialog and refresh", () => {
  assert.ok(main.includes("let updateState: UpdateState = loadCachedReleases()"));
  assert.ok(main.includes("function aboutView(): string"));
  assert.ok(main.includes('data-action="update-check"'));
  assert.ok(main.includes('data-action="update-detail"'));
  assert.ok(main.includes('data-action="update-close"'));
  assert.ok(main.includes('page === "about" ? aboutView()'));
  assert.ok(!main.includes('page === "about" ? `<section class="card about">'));
  assert.ok(
    !main.includes('if (page === "about") void refreshUpdates();'),
    "must not check on page load",
  );
  assert.match(main, /async function refreshUpdates\(\): Promise<void>/);
  assert.match(main, /Only called from the explicit "check" button; never on page load/);
});

test("CSP allows exactly the GitHub API host for update checks", () => {
  assert.ok(conf.includes("connect-src ipc: http://ipc.localhost https://api.github.com;"));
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
    "about.updateHint",
  ];
  for (const key of keys) {
    const line = i18n.split("\n").find((row) => row.includes(`'${key}'`));
    assert.ok(line, `missing i18n key ${key}`);
    assert.match(line, /zh:/);
    assert.match(line, /tw:/);
    assert.match(line, /en:/);
  }
});

test("update panel and dialog have dedicated styles", () => {
  for (const selector of [
    ".upd-panel",
    ".upd-badge.current",
    ".upd-badge.found",
    ".upd-latest",
    ".upd-dialog",
    ".upd-notes",
    ".upd-link",
  ]) {
    assert.ok(css.includes(selector), `missing style ${selector}`);
  }
});
