import assert from "node:assert/strict";
import test from "node:test";
import { nativeThemeFor } from "../src/theme_bridge.ts";

test("follow system releases the native theme instead of pinning a scheme", () => {
  assert.equal(nativeThemeFor("system"), null);
});

test("explicit brightness still pins the native theme", () => {
  assert.equal(nativeThemeFor("light"), "light");
  assert.equal(nativeThemeFor("dark"), "dark");
});
