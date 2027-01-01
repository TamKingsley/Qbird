import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const main = read("../src/main.ts");
const css = read("../src/style.css");

test("document pages opt into the wider top-aligned workspace", () => {
  assert.match(
    main,
    /<main class="workspace\$\{page === "settings" \|\| page === "about" \? " workspace-doc" : ""\}"\>/,
  );
});

test("workspace-doc replaces centering with a top-aligned scrolling pane", () => {
  const rule = css.match(/\.workspace-doc\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rule, /display:\s*block/);
  assert.match(rule, /overflow:\s*auto/);
  assert.match(rule, /padding:\s*28px 32px 40px/);
});

test("settings and about cards fill the pane without a second scrollbar", () => {
  const card = css.match(/\.workspace-doc > \.card\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(card, /width:\s*min\(880px, 100%\)/);
  assert.match(card, /margin:\s*0/);
  const settings = css.match(/\.workspace-doc > \.settings-card\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(settings, /max-height:\s*none/);
  assert.match(settings, /overflow:\s*visible/);
});

test("chat pages keep the centred workspace unchanged", () => {
  const docRule = main.match(/<main class="workspace([^"]*)"/)?.[1] ?? "";
  assert.ok(docRule.includes("${"), "workspace class must be page-dependent");
  assert.ok(!docRule.includes('workspace-doc"'), "workspace-doc must only apply conditionally");
});

test("rail avatar keeps a square minimum size when the rail is short", () => {
  const rule = css.match(/\.profile\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rule, /min-width:\s*42px/);
  assert.match(rule, /min-height:\s*42px/);
  assert.match(rule, /flex:\s*0 0 42px/);
  assert.match(rule, /padding:\s*0/);
  const img = css.match(/\.profile img\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(img, /display:\s*block/);
  assert.match(img, /object-fit:\s*cover/);
});

test("probe row buttons never shrink their label", () => {
  const rule = css.match(/\.probe-row \.outline\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rule, /flex:\s*0 0 auto/);
  assert.match(rule, /white-space:\s*nowrap/);
});

test("team logo can be previewed and cropped interactively like the profile avatar", () => {
  const start = main.indexOf("async function chooseTeamLogo(): Promise<void>");
  const end = main.indexOf("async function clearTeamLogo(): Promise<void>");
  assert.ok(start > 0 && end > start, "chooseTeamLogo must exist before clearTeamLogo");
  const fn = main.slice(start, end);
  assert.match(fn, /cropAvatarInteractively\(/);
  assert.ok(!fn.includes("cropSquare("), "team logo must not centre-crop silently");
  assert.match(fn, /title:\s*t\("调整团队 Logo"\)/);
  assert.match(fn, /applyLabel:\s*t\("使用此 Logo"\)/);
  assert.ok(!main.includes("cropSquare("), "the silent crop helper is dead code");
  assert.match(main, /class="team-logo-preview"/);
  assert.match(css, /\.team-logo-preview img\s*\{[^}]*object-fit:\s*cover/);
  const crop = read("../src/avatar_crop.ts");
  assert.match(crop, /applyLabel\?: string/);
  assert.match(crop, /options\.applyLabel \?\? t\("使用此头像"\)/);
  const i18n = read("../src/i18n.ts");
  assert.match(i18n, /'ws\.chooseLogo':\s*\{\s*zh:\s*'选择 Logo'/);
});
