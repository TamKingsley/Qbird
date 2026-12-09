import test from "node:test";
import assert from "node:assert/strict";
import { validateVersions } from "./check-version.mjs";

test("accepts 0.x.y versions including the 0.2 milestone and prereleases", () => {
  for (const version of ["0.1.0", "0.1.123", "0.2.0", "0.2.3", "0.2.0-beta"]) {
    assert.doesNotThrow(() => validateVersions(version, [version, version, version]));
  }
});

test("rejects a major bump, invalid numbers, and inconsistent files", () => {
  for (const version of ["1.0.0", "0.1.01", "0.1.-1", "", null]) {
    assert.throws(() => validateVersions(version, [version]));
  }
  assert.throws(() => validateVersions("0.1.1", ["0.1.1", "0.1.0", "0.1.1"]));
  assert.throws(() => validateVersions("0.1.1", ["0.1.1", undefined, "0.1.1"]));
});
