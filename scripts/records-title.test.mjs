import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveRecordsPeerName } from "../src/records_window_state.ts";

const contact = (overrides = {}) => ({
  fingerprint: "AABBCCDDEEFF0011",
  display_name: "林小满",
  remark: null,
  ...overrides,
});

test("direct title prefers the local remark, then the contact display name", () => {
  assert.equal(
    resolveRecordsPeerName("direct", "AABBCCDDEEFF0011", [contact()], []),
    "林小满",
  );
  assert.equal(
    resolveRecordsPeerName("direct", "AABBCCDDEEFF0011", [contact({ remark: "小满" })], []),
    "小满",
  );
});

test("direct title falls back to a truncated id when the contact name is missing", () => {
  const legacy = { fingerprint: "AABBCCDDEEFF0011", nickname: "林小满" };
  assert.equal(
    resolveRecordsPeerName("direct", "AABBCCDDEEFF0011", [legacy], []),
    "AABBCCDD",
  );
});

test("a literal undefined id never leaks into the title", () => {
  assert.equal(resolveRecordsPeerName("direct", "undefined", [], []), "");
  assert.equal(resolveRecordsPeerName("group", "undefined", [], []), "");
});

test("group title uses the group name with a truncated-id fallback", () => {
  assert.equal(
    resolveRecordsPeerName("group", "group-1", [], [{ id: "group-1", name: "周末徒步" }]),
    "周末徒步",
  );
  assert.equal(
    resolveRecordsPeerName("group", "group-1", [], [{ id: "group-1", name: "" }]),
    "group-1",
  );
});

test("records window no longer reads the nonexistent contact.nickname field", () => {
  const source = readFileSync(new URL("../src/records_window.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /hit\.nickname/);
  assert.match(source, /resolveRecordsPeerName/);
  assert.match(source, /display_name/);
});

test("every opener forwards the conversation id to the records window", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /openRecordsWindow\(conversation\.kind[\s\S]{0,80}conversation\.id\)/);
  assert.match(main, /conversationId \?\?/);
});
