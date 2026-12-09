import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const mod = read("../src/version_easter.ts");
const main = read("../src/main.ts");
const i18n = read("../src/i18n.ts");
const css = read("../src/style.css");

test("tap counter fires once at seven taps inside a three second window", () => {
  assert.match(mod, /TAP_TARGET = 7/);
  assert.match(mod, /TAP_WINDOW = 3000/);
  assert.match(mod, /if \(now - this\.last > TAP_WINDOW\) this\.count = 0/);
  assert.match(mod, /if \(this\.count >= TAP_TARGET\) \{[\s\S]*?return true/);
  assert.ok(mod.includes("reset(): void"));
});

test("only the About version value is tappable", () => {
  assert.match(mod, /node\.closest\("dd"\)/);
  assert.match(mod, /dd\.closest\("\.about dl > div"\)/);
  assert.ok(mod.includes("dd === row.lastElementChild"));
});

test("About page wires the tap counter and the version dialog", () => {
  assert.ok(main.includes("import { isVersionTarget, VersionTapCounter } from './version_easter'"));
  assert.ok(main.includes("const versionTaps = new VersionTapCounter()"));
  assert.ok(main.includes("function showVersionInfo(): void"));
  assert.ok(
    main.includes("if (isVersionTarget(target) && versionTaps.tap(Date.now())) showVersionInfo();"),
  );
  assert.ok(main.includes('data-action="version-info-close"'));
  assert.ok(main.includes("Tam Kingsley"));
});

test("version dialog closes via buttons, backdrop, and Escape", () => {
  // The dialog is appended to document.body (outside #app), so its handlers
  // must be bound on the backdrop/document instead of the app event delegation.
  assert.ok(
    main.includes(
      "backdrop.querySelectorAll<HTMLButtonElement>(\"[data-action='version-info-close']\")",
    ),
    "close buttons must be bound directly on the backdrop",
  );
  assert.match(main, /button\.addEventListener\("click", close\)/);
  assert.match(main, /backdrop\.addEventListener\("click",[\s\S]*?event\.target === backdrop/);
  assert.match(main, /document\.addEventListener\("keydown", onKeydown\)/);
  assert.match(main, /event\.key === "Escape"/);
  assert.match(main, /document\.removeEventListener\("keydown", onKeydown\)/);
  // The old app-delegated close branch (which never received these events) is gone.
  assert.ok(
    !main.includes("if (target.closest('[data-action=\"version-info-close\"]'))"),
    "stale app-delegated close handler must be removed",
  );
});

test("version info copy exists in all three languages", () => {
  const keys = [
    "ver.eyebrow",
    "ver.title",
    "ver.version",
    "ver.author",
    "ver.contributors",
    "ver.lingxi",
    "ver.license",
    "ver.stack",
    "ver.source",
  ];
  for (const key of keys) {
    const line = i18n.split("\n").find((row) => row.includes(`'${key}'`));
    assert.ok(line, `missing i18n key ${key}`);
    assert.match(line, /zh:/);
    assert.match(line, /tw:/);
    assert.match(line, /en:/);
  }
});

test("dialog and tap affordance have dedicated styles", () => {
  for (const selector of [
    ".ver-dialog",
    ".ver-close",
    ".ver-grid",
    ".ver-link",
    ".about dl > div:first-child dd",
  ]) {
    assert.ok(css.includes(selector), `missing style ${selector}`);
  }
});
