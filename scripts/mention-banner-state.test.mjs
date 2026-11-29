import assert from "node:assert/strict";
import test from "node:test";
import {
  mentionBannerState,
  parseViewedMentions,
  pendingMentionIds,
  serializeViewedMentions,
} from "../src/mention_banner_state.ts";

test("banner targets the earliest unviewed mention and counts the rest", () => {
  const state = mentionBannerState(["m1", "m2", "m3"], new Set());
  assert.deepEqual(state.pending, ["m1", "m2", "m3"]);
  assert.equal(state.label, "有人 @ 你，点击查看最早一条");
  assert.equal(state.count, "3");
});

test("each activation advances to the next unviewed mention and clears at the end", () => {
  const viewed = new Set();
  const ids = ["m1", "m2", "m3"];
  assert.equal(pendingMentionIds(ids, viewed)[0], "m1");
  viewed.add("m1");
  assert.equal(pendingMentionIds(ids, viewed)[0], "m2");
  viewed.add("m2");
  assert.equal(pendingMentionIds(ids, viewed)[0], "m3");
  viewed.add("m3");
  assert.deepEqual(pendingMentionIds(ids, viewed), []);
  assert.equal(mentionBannerState(ids, viewed).pending.length, 0);
});

test("viewed mentions survive a storage round trip", () => {
  const raw = serializeViewedMentions(["m1", "m2"]);
  assert.deepEqual([...parseViewedMentions(raw)], ["m1", "m2"]);
});

test("corrupt or malformed stored state never hides a mention", () => {
  assert.deepEqual([...parseViewedMentions(null)], []);
  assert.deepEqual([...parseViewedMentions("{not json")], []);
  assert.deepEqual([...parseViewedMentions('["m1", 7, null, "m2"]')], ["m1", "m2"]);
});

test("a single unviewed mention needs no count badge", () => {
  const state = mentionBannerState(["m1"], new Set());
  assert.equal(state.label, "有人 @ 你，点击查看");
  assert.equal(state.count, "");
  assert.deepEqual(state.pending, ["m1"]);
});
