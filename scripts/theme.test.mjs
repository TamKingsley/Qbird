import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/theme.css", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

const SELECTOR = /:root(\[data-palette="blush"\])?(\[data-theme="dark"\])?\s*\{([^}]*)\}/g;
// group 1 = palette, group 2 = brightness, group 3 = declarations
const REQUIRED = [
  "bg",
  "surface",
  "surface-warm",
  "surface-sunken",
  "surface-hover",
  "line",
  "line-input",
  "text",
  "text-2",
  "text-3",
  "accent",
  "accent-soft",
  "accent-wash",
  "accent-tint",
  "on-accent",
  "on-accent-soft",
  "on-danger",
  "warn-bg",
  "focus-ring",
  "ok",
  "warn",
  "danger",
  "danger-wash",
  "shadow",
  "overlay",
];

function parseThemes() {
  const themes = {};
  for (const match of css.matchAll(SELECTOR)) {
    const name = `${match[2] ? "dark" : "light"}-${match[1] ? "blush" : "classic"}`;
    const bag = {};
    for (const [, key, value] of match[3].matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-f]{3,8})/gi)) {
      bag[key.slice(2)] = value;
    }
    themes[name] = bag;
  }
  return themes;
}

const srgb = (value) => {
  const v = value / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex) => {
  const h = hex.slice(1);
  const full =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const themes = parseThemes();

test("four theme token blocks exist in cascade order", () => {
  assert.deepEqual(Object.keys(themes), [
    "light-classic",
    "light-blush",
    "dark-classic",
    "dark-blush",
  ]);
  for (const bag of Object.values(themes)) {
    for (const key of REQUIRED.filter((k) => k !== "shadow" && k !== "overlay")) {
      assert.ok(bag[key], `missing token --${key}`);
    }
    assert.ok(css.includes("--shadow:"), "missing --shadow token");
    assert.ok(css.includes("--overlay:"), "missing --overlay token");
  }
  assert.ok(!/@media\s*\(prefers-color-scheme/.test(css), "theme must not follow OS media query");
});

const PAIRS = [
  ["text", "bg", 4.5],
  ["text", "surface", 4.5],
  ["text", "surface-warm", 4.5],
  ["text", "surface-hover", 4.5],
  ["text", "accent-wash", 4.5],
  ["text-2", "bg", 4.5],
  ["text-2", "surface", 4.5],
  ["text-2", "surface-hover", 4.5],
  ["text-3", "bg", 3],
  ["text-3", "surface", 3],
  ["text-3", "surface-hover", 3],
  ["on-accent", "accent", 4.5],
  ["on-accent-soft", "accent-soft", 4.5],
  ["on-danger", "danger", 4.5],
  // Semantic text on its own wash (danger menu hover, warn notice, ok badge).
  // These surfaces are tinted, so the pair is checked explicitly instead of
  // relying on text-on-surface.
  ["danger", "danger-wash", 4.5],
  ["warn", "warn-bg", 4.5],
  ["ok", "surface-sunken", 4.5],
  ["text", "surface-sunken", 4.5],
  ["focus-ring", "bg", 3],
  ["focus-ring", "surface", 3],
];

test("every theme passes WCAG contrast pairs", () => {
  for (const [name, bag] of Object.entries(themes)) {
    for (const [fg, bg, min] of PAIRS) {
      const ratio = contrast(bag[fg], bag[bg]);
      assert.ok(ratio >= min, `${name}: ${fg}/${bg} = ${ratio.toFixed(2)} < ${min}`);
    }
  }
});

test("no pure white or black surfaces and layers stay distinguishable", () => {
  for (const [name, bag] of Object.entries(themes)) {
    const surfaces = ["bg", "surface", "surface-warm", "surface-sunken", "surface-hover"].map(
      (k) => bag[k],
    );
    for (const hex of surfaces) {
      assert.ok(!/^#(fff|ffffff|000|000000)$/i.test(hex), `${name}: pure surface ${hex}`);
      const l = luminance(hex);
      if (name.startsWith("dark")) assert.ok(l >= 0.01 && l <= 0.05, `${name}: ${hex} L=${l}`);
      else assert.ok(l >= 0.75, `${name}: ${hex} L=${l}`);
    }
    const layers = ["bg", "surface", "surface-warm", "surface-hover"].map((k) => luminance(bag[k]));
    for (let i = 1; i < layers.length; i++) {
      assert.ok(Math.abs(layers[i] - layers[i - 1]) >= 0.003, `${name}: flat layer ${i}`);
    }
  }
});

test("theme boot script is wired into all four windows", () => {
  for (const file of ["index.html", "records.html", "capture.html", "notify.html"]) {
    const html = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(html, /theme-boot\.js/, `${file} missing boot script`);
  }
  assert.ok(
    !/color-scheme:\s*light/.test(
      readFileSync(new URL("../src/notify.css", import.meta.url), "utf8"),
    ),
  );
});

test("critical hardcoded light surfaces are tokenized", () => {
  const forbidden = ["#fffdfa", "#ede5da", "#faf6f0", "rgba(255, 250, 245, 0.96)"];
  for (const literal of forbidden)
    assert.ok(!style.includes(literal), `style.css still uses ${literal}`);
});

const themeSource = readFileSync(new URL("../src/theme.ts", import.meta.url), "utf8");

test("follow-system releases the WebView2 color-scheme pin", () => {
  const systemBranch = themeSource.match(/if \(nativeTheme === null\) \{[\s\S]*?\n    \}/);
  assert.ok(systemBranch, "system branch is missing from syncTitlebar");
  assert.match(systemBranch[0], /setTheme\(null\)/);
  assert.ok(
    !/setTheme\(nativeTheme\)/.test(systemBranch[0]),
    "system mode must not pin a fixed light/dark scheme",
  );
  // Explicit modes still pin the scheme on purpose: those must not depend on
  // the OS at all, including native dialogs and scrollbars.
  assert.match(themeSource, /setTheme\(nativeTheme\)/);
});
