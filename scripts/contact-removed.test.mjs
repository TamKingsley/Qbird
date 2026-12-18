import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const protocol = read("../src-tauri/src/protocol.rs");
const transport = read("../src-tauri/src/chat_transport.rs");
const storage = read("../src-tauri/src/storage.rs");
const appState = read("../src-tauri/src/app_state.rs");
const notice = read("../src-tauri/src/notice.rs");
const direct = read("../src/direct_chat.ts");
const main = read("../src/main.ts");
const style = read("../src/style.css");

test("ContactRemoved is a validated control frame", () => {
  assert.match(protocol, /ContactRemoved \{ id: String, at: i64 \}/);
  assert.match(
    protocol,
    /Payload::ContactRemoved \{ id, at \}[\s\S]*?\*at > 0 && \*at < i64::MAX/,
    "validate must bound the removal timestamp",
  );
});

test("removal notice is exempt from the verified gate and acknowledged", () => {
  assert.match(
    transport,
    /Payload::ProfileAvatarRequest \{ \.\. \} \| Payload::ContactRemoved \{ \.\. \}/,
    "a removal frame must be accepted even from a soon-to-be-removed peer",
  );
  assert.match(transport, /Payload::ContactRemoved \{ id, at \} => \{/);
  assert.match(transport, /receive_contact_removed\(&peer, at\)/);
  assert.match(transport, /pub fn send_contact_removed\(/);
});

test("removal is directional, idempotent, and re-adding revives", () => {
  assert.match(storage, /CREATE TABLE IF NOT EXISTS peer_removed/);
  assert.match(storage, /pub fn receive_contact_removed\(/);
  assert.match(storage, /pub fn peer_removed_at\(/);
  assert.match(storage, /ON CONFLICT\(peer\) DO UPDATE SET at = MAX\(at, excluded\.at\)/);
  assert.ok(
    (storage.match(/DELETE FROM peer_removed WHERE peer = \?1/g) || []).length >= 3,
    "re-add paths (candidate, confirm, accepted request) must withdraw the marker",
  );
  assert.match(
    storage,
    /trust_state IN \('verified', 'removed'\)/,
    "removed peers may still open history for viewing",
  );
});

test("remove command notifies the peer best-effort and exposes the marker", () => {
  assert.match(appState, /pub async fn v1_remove_contact\(/);
  assert.match(appState, /send_contact_removed\(&identity, &peer, address/);
  assert.match(appState, /pub fn v1_peer_removed_at\(/);
});

test("chat page shows the removed banner and seals the composer", () => {
  assert.match(direct, /v1_peer_removed_at/);
  assert.match(direct, /paintRemovedBanner\(\)/);
  assert.match(direct, /removedByPeer !== null/);
  assert.match(direct, /对方已删除你/);
  assert.match(direct, /contentEditable = removed \? "false" : "true"/);
  assert.match(direct, /data-action="direct-readd"/);
});

test("live removal event seals an already-open chat immediately", () => {
  assert.match(notice, /pub fn contact_removed\(peer: &str, at: i64\)/);
  assert.match(notice, /qbird:\/\/contact-removed/);
  assert.match(transport, /notice::contact_removed\(&peer, at\)/);
  assert.match(direct, /applyRemovedByPeer\(at: number \| null\)/);
  assert.match(main, /listen<\{ peer: string; at: number \}>\("qbird:\/\/contact-removed"/);
  assert.match(main, /direct\.applyRemovedByPeer\(at\)/);
  // Even if the event was missed, sending re-reads the durable marker.
  assert.match(
    direct,
    /if \(this\.removedByPeer === null\)[\s\S]*?v1_peer_removed_at[\s\S]*?this\.applyRemovedByPeer\(at\)/,
  );
});

test("discovery labels nodes by fingerprint, independent of IP", () => {
  assert.match(appState, /pub removed: bool/);
  assert.match(appState, /contact_trust_state\(&fingerprint\)/);
  assert.match(main, /person\.removed\s+\? t\("已删除"\)\s+: t\("非好友"\)/);
  assert.match(main, /person\.removed \? t\("重新添加"\) : t\("添加"\)/);
});

test("removed banner follows the app theme", () => {
  assert.match(style, /\.removed-banner \{/);
  assert.match(style, /background: var\(--danger-wash\)/);
  assert.match(style, /is-removed-by-peer \.chat-compose/);
});
