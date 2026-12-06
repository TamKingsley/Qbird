import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("merged-forward payloads are wired into validation", () => {
  const protocol = read("../src-tauri/src/protocol.rs");
  assert.ok(protocol.includes("pub struct ForwardEntry"), "bundle entries must be typed");
  assert.ok(protocol.includes("ForwardDirect {"), "direct chat-log payload must exist");
  assert.ok(protocol.includes("ForwardGroup {"), "group chat-log payload must exist");
  assert.ok(protocol.includes("fn valid_forward("), "payload must be validated");
  assert.ok(protocol.includes("MAX_FORWARD_ENTRIES"), "bundle size must be bounded");
});

test("bundle entries live in a child table and the schema version is bumped", () => {
  const storage = read("../src-tauri/src/storage.rs");
  assert.ok(
    storage.includes("CREATE TABLE IF NOT EXISTS forward_entries"),
    "child table must exist",
  );
  assert.match(
    storage,
    /SCHEMA_VERSION:\s*i64\s*=\s*(3[3-9]|[4-9]\d)/,
    "schema version must be at least 33",
  );
  assert.ok(storage.includes("if version < 33"), "a v33 migration must exist");
  assert.ok(storage.includes("fn store_forward_entries"), "sender must persist the bundle");
  assert.ok(storage.includes("fn list_forward_entries"), "detail view must read the bundle");
});

test("send and receive paths switch between text and chat-log payloads", () => {
  const transport = read("../src-tauri/src/chat_transport.rs");
  assert.ok(
    transport.includes("Payload::ForwardDirect {"),
    "sender must emit direct chat-log cards",
  );
  assert.ok(transport.includes("Payload::ForwardGroup {"), "sender must emit group chat-log cards");
  assert.ok(
    transport.includes("store_forward_entries(&id, &entries)"),
    "receiver must persist incoming bundles",
  );
  assert.ok(
    transport.includes('notice::incoming("direct", &peer, crate::notice::preview(&title))'),
    "receiver must be notified",
  );
});

test("the UI loads card ids and opens a detail dialog", () => {
  const main = read("../src/main.ts");
  const module = read("../src/merged_forward.ts");
  assert.ok(main.includes("refreshForwardCards()"), "app must learn which messages are cards");
  assert.ok(module.includes("v1_forward_entries"), "detail view must load entries");
  assert.ok(module.includes("openForwardDetail"), "detail dialog must be reachable");
  assert.ok(module.includes("sendMergedForward"), "compose path must be available");
});
