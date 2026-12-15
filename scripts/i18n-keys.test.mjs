import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = new URL("..", import.meta.url);
const i18nPath = new URL("../src/i18n.ts", import.meta.url);
const source = readFileSync(i18nPath, "utf8");

const unescape = (value) => value.replace(/\\'/g, "'").replace(/\\\\/g, "\\");

// Dictionary entries are either one line or a short multi-line form:
//   'key': { zh: '...', tw: '...', en: '...' },
//   'key': { zh: '...',
//            tw: '...',
//            en: '...', },
// Whitespace (including newlines) and a trailing comma after `en` must not hide a key.
const ENTRY =
  /'((?:\\.|[^'])*)':\s*\{\s*zh:\s*'((?:\\.|[^'])*)',\s*tw:\s*'((?:\\.|[^'])*)',\s*en:\s*'((?:\\.|[^'])*)'\s*,?\s*\}/g;

const entries = new Map();
for (const match of source.matchAll(ENTRY)) {
  entries.set(unescape(match[1]), {
    zh: unescape(match[2]),
    tw: unescape(match[3]),
    en: unescape(match[4]),
  });
}

const placeholders = (text) => new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]));

const sourceFiles = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (["node_modules", "dist", "target", ".git"].includes(name)) continue;
      walk(path);
    } else if (name.endsWith(".ts") && !name.endsWith(".test.mjs")) {
      sourceFiles.push(path);
    }
  }
};
walk(new URL("../src", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

// t(...) with no nested call: pull every string literal out of the argument list.
// Dynamic calls such as t(state.label) contribute no literal and are skipped;
// ternaries such as t(kind ? 'A' : 'B') contribute both branches.
const CALL = /\bt\(([^()]*)\)/g;
const LITERAL = /(['"])((?:(?!\1).)+)\1/g;

test("every literal key passed to t() exists in the dictionary", () => {
  const missing = [];
  for (const file of sourceFiles) {
    if (file.endsWith("i18n.ts")) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (line.trimStart().startsWith("//")) return;
      for (const call of line.matchAll(CALL)) {
        // Drop string literals used as comparison operands (`kind === 'dissolve'`):
        // they select between two keys, they are not keys themselves.
        const args = call[1].replace(/[!=]==?\s*(['"])(?:(?!\1).)*\1/g, "");
        for (const literal of args.matchAll(LITERAL)) {
          const key = literal[2];
          if (entries.has(key)) continue;
          // Skip string values that are clearly arguments, not keys (e.g. vars).
          if (/\{[^}]*:/.test(args)) continue;
          missing.push(`${file.split(/[\\/]src[\\/]/).pop()}:${index + 1} -> ${key}`);
        }
      }
    });
  }
  assert.deepEqual(missing, [], `t() calls without a dictionary entry:\n  ${missing.join("\n  ")}`);
});

test("every entry has three non-empty languages", () => {
  for (const [key, entry] of entries) {
    for (const lang of ["zh", "tw", "en"]) {
      assert.ok(entry[lang].trim().length > 0, `${key}.${lang} is empty`);
    }
  }
});

test("english strings are actually translated", () => {
  const cjk = /[\u4e00-\u9fff]/;
  // The language picker shows both names on purpose; anything else with Chinese
  // in the English column is a missed translation.
  const bilingual = new Set(["settings.language"]);
  const untranslated = [];
  for (const [key, entry] of entries) {
    if (bilingual.has(key)) continue;
    if (cjk.test(entry.en)) untranslated.push(`${key} -> ${entry.en}`);
  }
  assert.deepEqual(untranslated, [], `english still contains CJK:\n  ${untranslated.join("\n  ")}`);
});

test("placeholders match across the three languages", () => {
  for (const [key, entry] of entries) {
    const zh = placeholders(entry.zh);
    for (const lang of ["tw", "en"]) {
      const other = placeholders(entry[lang]);
      assert.deepEqual(
        [...other].sort(),
        [...zh].sort(),
        `${key}.${lang} placeholders ${[...other]} differ from zh ${[...zh]}`,
      );
    }
  }
});

test("dictionary does not shrink", () => {
  // Ratchet: raise this when entries are added, never lower it. Guards against
  // a refactor silently dropping translations.
  assert.ok(entries.size >= 1300, `expected at least 1300 entries, found ${entries.size}`);
});
