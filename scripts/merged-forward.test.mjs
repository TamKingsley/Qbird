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

test("a merged card builds one entry per part and keeps files downloadable", () => {
  const module = read("../src/merged_forward.ts");
  assert.ok(module.includes("composeParts"), "items must expand into their bubble parts");
  assert.ok(
    module.includes("ForwardSource"),
    "attachments must be resolved from their source chat",
  );
  assert.ok(
    module.includes("v1_group_attachment_for_forward"),
    "group files must be resolved from the source group",
  );
  assert.ok(
    module.includes("v1_queue_direct_file") && module.includes("v1_queue_group_file"),
    "files must travel as real transfers alongside the card",
  );
  assert.ok(module.includes("missingFiles"), "a moved source file must be reported");
});

test("thumbnails follow the source conversation, not the forwarding target", () => {
  const module = read("../src/merged_forward.ts");
  assert.ok(
    module.includes(
      'source.kind === "direct" ? "v1_forward_thumbnail" : "v1_group_forward_thumbnail"',
    ),
    "cross-kind forwards must resolve thumbnails from the source chat",
  );
  assert.ok(
    !/target\.kind === "direct" \? "v1_forward_thumbnail"/.test(module),
    "the target kind must never pick the thumbnail command",
  );
});

test("image entries render as bubbles with a bounded preview", () => {
  const module = read("../src/merged_forward.ts");
  const css = read("../src/style.css");
  const protocol = read("../src-tauri/src/protocol.rs");
  const storage = read("../src-tauri/src/storage.rs");
  const state = read("../src-tauri/src/app_state.rs");

  assert.ok(module.includes("preview?: string | null"), "entries must accept a preview");
  assert.ok(module.includes("v1_forward_thumbnail"), "direct thumbnails must be generated");
  assert.ok(module.includes("v1_group_forward_thumbnail"), "group thumbnails must be generated");
  assert.ok(module.includes("showImage"), "image bubbles must open the normal viewer");
  assert.ok(module.includes("outgoing ?"), "bubbles must keep original left/right alignment");
  assert.ok(css.includes(".forward-detail-bubble.image img"), "thumbnail style must exist");
  assert.ok(css.includes(".forward-detail-row.outgoing"), "outgoing bubble style must exist");

  assert.ok(protocol.includes("pub preview: Option<String>"), "wire entry must carry preview");
  assert.ok(protocol.includes("MAX_FORWARD_PREVIEW_BYTES"), "preview size must be bounded");
  assert.ok(storage.includes("if version < 35"), "schema migration must add the preview column");
  assert.ok(state.includes("fn forward_thumbnail"), "sender must build a bounded thumbnail");
});

test("a mixed bubble stays one record in the card and one bubble in the detail", () => {
  const module = read("../src/merged_forward.ts");
  assert.ok(module.includes("groupForwardEntries"), "detail must regroup pieces into bubbles");
  assert.ok(module.includes("forward-detail-bubble stack"), "mixed bubbles need a stacked layout");
  assert.match(module, /items\.length/, "the title must count bubbles, not pieces");
});

test("old peers still receive the card after rejecting thumbnails", () => {
  const transport = read("../src-tauri/src/chat_transport.rs");
  assert.ok(transport.includes("without_previews"), "sender must be able to drop thumbnails");
  assert.ok(transport.includes("preview_unsupported"), "the rejecting peer must be remembered");
  assert.ok(
    transport.includes("deliver_group_text"),
    "group cards must use the same fallback path",
  );
});

test("forwarding a mixed bubble requeues it as one mixed message", () => {
  for (const [name, src] of [
    ["direct", read("../src/direct_chat.ts")],
    ["group", read("../src/group_chat.ts")],
  ]) {
    assert.ok(src.includes("v1_queue_direct_mixed"), `${name} must reuse the mixed queue`);
    assert.ok(src.includes("v1_queue_group_mixed"), `${name} must reuse the group mixed queue`);
  }
});

test("chat-log cards can be deleted and leave no orphan bundle", () => {
  const direct = read("../src/direct_chat.ts");
  const group = read("../src/group_chat.ts");
  const storage = read("../src-tauri/src/storage.rs");
  // Direct chat paints forward cards on their own body, which needs a menu;
  // group chat paints them inside the shared bubble that already owns one.
  const directBranch = direct.slice(direct.indexOf("isForwardCard(message.id)"));
  assert.match(
    directBranch,
    /body\.addEventListener\("contextmenu", \(event\) => this\.textMenu\(event, message\)\)/,
    "direct forward cards must expose the delete menu",
  );
  assert.match(
    group,
    /bubble\.addEventListener\('contextmenu', \(event\) => this\.textMenu\(event, menuMessage\)\)/,
    "group forward cards inherit the bubble delete menu",
  );
  assert.ok(
    storage.includes("DELETE FROM forward_entries WHERE message_id = ?1"),
    "deleting a message must drop its bundle",
  );
  assert.ok(
    storage.includes("DELETE FROM file_transfers WHERE message_id = ?1") &&
      storage.includes("DELETE FROM direct_messages WHERE peer = ?1 AND id = ?2"),
    "direct delete must clear FK-guarded transfer rows first",
  );
});

test("removing a contact tombstones it instead of a blocked hard delete", () => {
  const storage = read("../src-tauri/src/storage.rs");
  assert.ok(
    storage.includes("trust_state IN ('pending', 'verified', 'removed')"),
    "a removed trust state keeps history rows FK-valid",
  );
  assert.ok(
    storage.includes("SET trust_state = 'removed' WHERE fingerprint = ?1"),
    "contact removal must tombstone the row",
  );
  assert.ok(
    storage.includes("WHERE trust_state != 'removed' ORDER BY display_name"),
    "address book must hide removed contacts",
  );
});
