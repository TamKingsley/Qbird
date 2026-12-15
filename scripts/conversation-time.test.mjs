import assert from "node:assert/strict";
import test from "node:test";
import { formatConversationTime } from "../src/conversation_time.ts";

const labels = { yesterday: "昨天" };
// Fixed "now": 2026-06-15 12:00 local time.
const now = new Date(2026, 5, 15, 12, 0, 0);
const at = (y, m, d, h = 0, min = 0) =>
  Math.floor(new Date(y, m - 1, d, h, min, 0).getTime() / 1000);

test("today shows HH:mm with zero padding", () => {
  assert.equal(formatConversationTime(at(2026, 6, 15, 9, 5), labels, now), "09:05");
  assert.equal(formatConversationTime(at(2026, 6, 15, 23, 59), labels, now), "23:59");
});

test("yesterday shows the yesterday label", () => {
  assert.equal(formatConversationTime(at(2026, 6, 14, 18, 30), labels, now), "昨天");
});

test("older this year shows M/D", () => {
  assert.equal(formatConversationTime(at(2026, 6, 1, 8, 0), labels, now), "6/1");
  assert.equal(formatConversationTime(at(2026, 1, 9, 8, 0), labels, now), "1/9");
});

test("older year shows YYYY/M/D", () => {
  assert.equal(formatConversationTime(at(2025, 12, 31, 8, 0), labels, now), "2025/12/31");
});

test("empty or invalid timestamps render nothing", () => {
  assert.equal(formatConversationTime(0, labels, now), "");
  assert.equal(formatConversationTime(-1, labels, now), "");
  assert.equal(formatConversationTime(Number.NaN, labels, now), "");
});

test("custom today formatter is honoured (future i18n)", () => {
  const custom = { yesterday: "Yesterday", today: (h, m) => `${h}:${m}` };
  assert.equal(formatConversationTime(at(2026, 6, 15, 7, 3), custom, now), "7:3");
});
