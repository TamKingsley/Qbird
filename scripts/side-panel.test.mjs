import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFAULT_SIDE_PANEL,
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_MAX_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  clampSideWidth,
  parseSidePanel,
  serializeSidePanel,
} from "../src/side_panel.ts";

test("a fresh install opens the sidebar at the default width", () => {
  assert.deepEqual(parseSidePanel(null), {
    open: true,
    width: SIDE_PANEL_DEFAULT_WIDTH,
  });
  assert.deepEqual(DEFAULT_SIDE_PANEL, {
    open: true,
    width: SIDE_PANEL_DEFAULT_WIDTH,
  });
});

test("a corrupt blob falls back to the defaults instead of throwing", () => {
  for (const raw of ["", "not json", "{", "[]", "null", '"text"', "42"]) {
    assert.deepEqual(parseSidePanel(raw), { ...DEFAULT_SIDE_PANEL }, `raw=${raw}`);
  }
});

test("every field falls back on its own, so one bad value keeps the rest", () => {
  assert.deepEqual(parseSidePanel('{"open":false}'), {
    open: false,
    width: SIDE_PANEL_DEFAULT_WIDTH,
  });
  assert.deepEqual(parseSidePanel('{"width":330}'), { open: true, width: 330 });
  assert.deepEqual(parseSidePanel('{"open":"yes","width":"wide"}'), { ...DEFAULT_SIDE_PANEL });
});

test("widths are clamped to the usable range and rounded", () => {
  assert.equal(clampSideWidth(SIDE_PANEL_MIN_WIDTH - 100), SIDE_PANEL_MIN_WIDTH);
  assert.equal(clampSideWidth(SIDE_PANEL_MAX_WIDTH + 100), SIDE_PANEL_MAX_WIDTH);
  assert.equal(clampSideWidth(300.6), 301);
  assert.equal(clampSideWidth(Number.NaN), SIDE_PANEL_DEFAULT_WIDTH);
  // Non-finite values are treated as junk, not as "infinitely wide".
  assert.equal(clampSideWidth(Number.POSITIVE_INFINITY), SIDE_PANEL_DEFAULT_WIDTH);
});

test("a stored width outside the range is clamped on read", () => {
  assert.equal(parseSidePanel('{"width":9000}').width, SIDE_PANEL_MAX_WIDTH);
  assert.equal(parseSidePanel('{"width":10}').width, SIDE_PANEL_MIN_WIDTH);
});

test("serialize and parse round-trip the layout", () => {
  for (const prefs of [
    { open: true, width: SIDE_PANEL_DEFAULT_WIDTH },
    { open: false, width: SIDE_PANEL_MIN_WIDTH },
    { open: false, width: 355 },
  ]) {
    assert.deepEqual(parseSidePanel(serializeSidePanel(prefs)), prefs);
  }
});

test("serializing clamps, so a bad width never reaches the database", () => {
  assert.equal(
    JSON.parse(serializeSidePanel({ open: true, width: 5000 })).width,
    SIDE_PANEL_MAX_WIDTH,
  );
  assert.equal(
    JSON.parse(serializeSidePanel({ open: true, width: 1 })).width,
    SIDE_PANEL_MIN_WIDTH,
  );
});

test("the sidebar copy exists in all three languages", () => {
  const source = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
  for (const key of [
    "群信息",
    "显示群信息",
    "隐藏群信息",
    "收起群信息",
    "展开群信息",
    "群成员",
    "搜索成员",
    "没有匹配的成员",
    "暂无成员",
    "展开",
    "收起",
  ]) {
    assert.ok(source.includes(`'${key}':`), `${key} should be defined in i18n.ts`);
  }
});
