import test from "node:test";
import assert from "node:assert/strict";
import { profileName, shortFingerprint } from "../src/profile_card_utils.ts";

test("profileName prefers a trimmed remark and falls back to the display name", () => {
  assert.equal(profileName("老陈", "陈默"), "老陈");
  assert.equal(profileName("   ", "陈默"), "陈默");
  assert.equal(profileName(null, "陈默"), "陈默");
  assert.equal(profileName(undefined, "陈默"), "陈默");
});

test("shortFingerprint keeps a compact stable id", () => {
  assert.equal(shortFingerprint("abcdef0123456789"), "abcdef01");
  assert.equal(shortFingerprint("abc"), "abc");
});
