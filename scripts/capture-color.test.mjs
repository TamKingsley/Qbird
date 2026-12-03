// Unit tests for the capture overlay's colour helpers and its i18n wiring.
//
// The overlay runs in its own webview, so a missing translation there is silent:
// it renders the raw key ("capture.tool.pen") instead of failing loudly. The
// second test walks the capture sources and asserts every key they reference has
// zh / tw / en entries.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { normaliseHex } from "../src/capture_colour_math.ts";

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, "..", "src");

test("normaliseHex keeps six-digit values and lower-cases them", () => {
  assert.equal(normaliseHex("#3B82F6"), "#3b82f6");
});

test("normaliseHex expands the three-digit form", () => {
  assert.equal(normaliseHex("#abc"), "#aabbcc");
});

test("normaliseHex falls back when the value cannot be used by input[type=color]", () => {
  assert.equal(normaliseHex("", "#ffffff"), "#ffffff");
  assert.equal(normaliseHex("red", "#ffffff"), "#ffffff");
  assert.equal(normaliseHex("#12345", "#000000"), "#000000");
});

test("capture markup never relies on an inline style attribute", () => {
  // The overlay's CSP is `style-src 'self'`, so a `style="background:#..."` parsed
  // out of markup is dropped silently — that is how every palette swatch ended up
  // blank. Colours must go through the CSSOM (see paintSwatches) or a class.
  const files = readdirSync(srcDir).filter(
    (name) => name.startsWith("capture") && name.endsWith(".ts"),
  );
  for (const name of files) {
    const text = readFileSync(join(srcDir, name), "utf8");
    assert.ok(
      !/style="/.test(text),
      `${name} builds markup with an inline style attribute, which the capture CSP discards`,
    );
  }
});

test("every capture.* key used by the overlay has zh / tw / en translations", () => {
  const dict = readFileSync(join(srcDir, "i18n.ts"), "utf8");
  const files = readdirSync(srcDir).filter(
    (name) => name.startsWith("capture") && name.endsWith(".ts"),
  );
  assert.ok(files.length > 5, "capture sources should be present");

  const used = new Set();
  for (const name of files) {
    const text = readFileSync(join(srcDir, name), "utf8");
    // Only real lookups count: t("capture.x") and label: "capture.x". A bare
    // string like "capture.html" in a comment must not be treated as a key.
    for (const match of text.matchAll(/t\(\s*["'](capture\.[a-zA-Z.]+)["']/g)) used.add(match[1]);
    for (const match of text.matchAll(/label:\s*["'](capture\.[a-zA-Z.]+)["']/g))
      used.add(match[1]);
    for (const match of text.matchAll(/FALLBACK_LABELS[\s\S]*?\};/g)) {
      for (const keyMatch of match[0].matchAll(/["'](capture\.[a-zA-Z.]+)["']/g)) {
        used.add(keyMatch[1]);
      }
    }
  }
  assert.ok(used.size >= 10, `expected capture keys, found ${used.size}`);

  for (const key of used) {
    const line = dict.split("\n").find((entry) => entry.includes(`'${key}':`));
    assert.ok(line, `missing i18n entry for ${key}`);
    for (const field of ["zh:", "tw:", "en:"]) {
      assert.ok(line.includes(field), `${key} is missing the ${field} translation`);
    }
  }
});
