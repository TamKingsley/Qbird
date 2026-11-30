import test from "node:test";
import assert from "node:assert/strict";
import {
  DIRECT_INFO_PREF,
  defaultInfoPanel,
  parseInfoPanel,
  serializeInfoPanel,
  shouldAutoCollapse,
} from "../src/side_panel.ts";

test("infoPanel defaults to an open 280px panel", () => {
  assert.equal(DIRECT_INFO_PREF, "ui_direct_info");
  assert.deepEqual(defaultInfoPanel(), { open: true, width: 280 });
  assert.deepEqual(parseInfoPanel(null), defaultInfoPanel());
  assert.deepEqual(parseInfoPanel("not json"), defaultInfoPanel());
});

test("infoPanel survives a serialize/parse round-trip", () => {
  const input = { open: false, width: 360 };
  assert.deepEqual(parseInfoPanel(serializeInfoPanel(input)), input);
  // Width outside the allowed range is clamped, not trusted.
  assert.deepEqual(parseInfoPanel(serializeInfoPanel({ open: true, width: 9999 })), {
    open: true,
    width: 420,
  });
});

test("a narrow window collapses the sidebar instead of squeezing chat", () => {
  assert.equal(shouldAutoCollapse(1280), false);
  assert.equal(shouldAutoCollapse(719), true);
  assert.equal(shouldAutoCollapse(0), false);
});
