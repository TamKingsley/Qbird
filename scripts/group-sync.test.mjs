import test from "node:test";
import assert from "node:assert/strict";
import { syncDay, syncRangeLabel } from "../src/sync_range.ts";

test("syncDay renders a stable UTC calendar day", () => {
  assert.equal(syncDay(0), "1970-01-01");
  assert.equal(syncDay(1_700_000_000), "2023-11-14");
});

test("syncRangeLabel collapses a same-day range and keeps a cross-day one", () => {
  assert.equal(syncRangeLabel(1_700_000_000, 1_700_000_000), "2023-11-14");
  assert.equal(syncRangeLabel(1_700_000_000, 1_700_086_400), "2023-11-14 — 2023-11-15");
});
