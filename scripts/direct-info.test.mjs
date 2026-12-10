import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DIRECT_INFO_PREF,
  defaultInfoPanel,
  parseInfoPanel,
  serializeInfoPanel,
} from "../src/side_panel.ts";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const sidePanel = readFileSync(new URL("../src/side_panel.ts", import.meta.url), "utf8");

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

test("a narrow window no longer collapses the drawer behind the user's back", () => {
  // The drawer now floats over the chat instead of being force-closed (which
  // also rewrote the stored preference to open:false on every small launch).
  assert.doesNotMatch(direct, /shouldAutoCollapse/);
  assert.doesNotMatch(sidePanel, /SIDE_PANEL_MIN_VIEWPORT/);
});
