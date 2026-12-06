import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const groupChat = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");

test("mention-everyone copy exists in the shared dictionary", () => {
  assert.ok(i18n.includes("'@所有人':"), "i18n must define the @everyone label");
});

test("mention-everyone is a local-only sentinel expanded to member fingerprints", () => {
  assert.ok(groupChat.includes("const MENTION_ALL = '@all'"), "sentinel must exist");
  assert.ok(groupChat.includes("member === MENTION_ALL"), "selectMention must handle the sentinel");
  assert.ok(
    groupChat.includes("this.mentioned.set(target.member, target.display_name)"),
    "the sentinel must expand into per-member mentions",
  );
});

test("only owners and admins can see or use the mention-everyone action", () => {
  assert.ok(
    groupChat.includes("const canMentionAll = this.canManage"),
    "the picker must gate the action behind canManage",
  );
  assert.ok(
    groupChat.includes("if (!this.canManage) return;"),
    "selectMention must reject the sentinel for ordinary members",
  );
});

test("mention-everyone excludes the sender and only touches active members", () => {
  assert.ok(
    groupChat.includes("item.active && item.member !== this.self"),
    "expansion must use active members other than the sender",
  );
});

test("no protocol change is needed: mentions remain a list of member fingerprints", () => {
  const protocol = readFileSync(new URL("../src-tauri/src/protocol.rs", import.meta.url), "utf8");
  assert.ok(
    protocol.includes("mentions: Vec<String>"),
    "the wire payload must still carry plain fingerprints",
  );
  assert.ok(!protocol.includes("mention_all"), "no new wire field should be introduced");
});

const mixed = readFileSync(new URL("../src/mixed_content.ts", import.meta.url), "utf8");
const styles = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("mentions are atomic nodes so backspace removes them as one unit", () => {
  assert.ok(
    mixed.includes('MENTION_NODE_ATTR = "data-mention-name"'),
    "mention nodes need a marker attribute",
  );
  assert.ok(
    mixed.includes('node.setAttribute("contenteditable", "false")'),
    "mention nodes must be non-editable",
  );
  assert.ok(mixed.includes("export function createMentionNode"), "mention node factory must exist");
});

test("mention snapshots survive a full composer re-render", () => {
  assert.ok(
    mixed.includes("function parseSnapshotParts"),
    "snapshot parser must restore mention nodes",
  );
  assert.ok(mixed.includes('part.kind === "mention"'), "snapshot must carry mention parts");
  assert.ok(
    groupChat.includes(
      "if (this.editorSnapshot)\n        setEditorFromSnapshot(input, this.editorSnapshot, this.imageRefs())",
    ),
    "composer restore must not depend on staged images",
  );
});

test("mention chips have a distinct visual style", () => {
  assert.ok(styles.includes(".mention-chip"), "mention chips need styling");
});
