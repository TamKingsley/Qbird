// The theme payload is the only way a sandboxed plugin can match the window it
// sits in, so the mapping from `theme.css` variables to the message is checked
// here instead of by eye on four palette/brightness combinations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PLUGIN_THEME_TOKENS, pluginThemeFrom } from "../src/plugin_theme.ts";

const css = readFileSync(new URL("../src/theme.css", import.meta.url), "utf8");

test("every advertised token is a variable theme.css actually declares", () => {
  for (const [key, name] of Object.entries(PLUGIN_THEME_TOKENS)) {
    assert.ok(name.startsWith("--"), `${key} must name a custom property`);
    assert.ok(css.includes(`${name}:`), `${name} is not declared in theme.css`);
  }
});

test("resolved values are sent, trimmed, without the leading dashes", () => {
  const values = { "--bg": " #fff8fb ", "--accent": "#b8567b" };
  const theme = pluginThemeFrom((name) => values[name] ?? "", "blush", "light");
  assert.equal(theme.palette, "blush");
  assert.equal(theme.mode, "light");
  assert.equal(theme.tokens.bg, "#fff8fb");
  assert.equal(theme.tokens.accent, "#b8567b");
  // A variable the document does not define is omitted, never sent as "".
  assert.equal("line" in theme.tokens, false);
});

test("an unknown palette or brightness falls back to the default pair", () => {
  const theme = pluginThemeFrom(() => "", undefined, "sepia");
  assert.equal(theme.palette, "classic");
  assert.equal(theme.mode, "light");
  assert.deepEqual(theme.tokens, {});
});
