import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

// Every key the templates actually call must exist in the dictionary.
const used = [...new Set([...main.matchAll(/t\('(ua\.[^']+)'/g)].map((m) => m[1]))].sort();
test("onboarding and backup/restore reference ua.* keys", () => {
  assert.ok(used.length >= 30, `expected the full ua.* surface, found ${used.length}`);
});

const unescape = (value) => value.replace(/\\'/g, "'");
const defined = new Map(
  [...i18n.matchAll(/^\s*'(ua\.[^']+)':\s*\{\s*zh:\s*'((?:\\.|[^'])*)',\s*tw:\s*'((?:\\.|[^'])*)',\s*en:\s*'((?:\\.|[^'])*)'\s*\}/gm)]
    .map((m) => [m[1], { zh: unescape(m[2]), tw: unescape(m[3]), en: unescape(m[4]) }]),
);

const interpolated = {
  "ua.messages": ["n"],
  "ua.confirm": ["name", "id"],
  "ua.exported": ["id", "n"],
};

test("all ua.* keys referenced by the UI are defined in all three languages", () => {
  for (const key of used) {
    const entry = defined.get(key);
    assert.ok(entry, `${key} is referenced but missing from i18n.ts`);
    for (const lang of ["zh", "tw", "en"]) {
      assert.ok(entry[lang].trim().length > 0, `${key}.${lang} must not be empty`);
      assert.notEqual(entry[lang], key, `${key}.${lang} must not fall back to the raw key`);
      if (!interpolated[key]) {
        assert.ok(!entry[lang].includes("{"), `${key}.${lang} has an unexpected placeholder`);
      }
    }
  }
});

test("interpolated ua.* keys declare every variable the call sites pass", () => {
  const expected = interpolated;
  for (const [key, vars] of Object.entries(expected)) {
    const entry = defined.get(key);
    assert.ok(entry, `${key} must be defined`);
    for (const lang of ["zh", "tw", "en"]) {
      for (const name of vars) {
        assert.ok(entry[lang].includes(`{${name}}`), `${key}.${lang} must contain {${name}}`);
      }
    }
  }
});

test("no raw ua.* fallback can reach the onboarding entry button", () => {
  assert.ok(defined.has("ua.entry"), "the onboarding import button needs ua.entry");
  assert.ok(
    defined.get("ua.entry").zh !== "ua.entry",
    "ua.entry must resolve to Chinese text, not the raw key",
  );
});
