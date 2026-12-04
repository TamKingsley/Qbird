import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const mixedContent = read("../src/mixed_content.ts");
const directChat = read("../src/direct_chat.ts");
const groupChat = read("../src/group_chat.ts");
const style = read("../src/style.css");

test("composer image chip carries no filename caption, remove button or sort arrows", () => {
  // A dragged-in image is reordered by dragging; a caption plus a × plus two
  // arrows turned a 72px thumbnail into a wide block.
  assert.ok(!mixedContent.includes("inline-image-remove"));
  assert.ok(!mixedContent.includes("inline-image-order"));
  assert.ok(!mixedContent.includes("composer-move-image"));
  assert.ok(!mixedContent.includes("composer-remove-image"));
});

test("the composer image keeps its filename as a tooltip", () => {
  assert.match(mixedContent, /image\.title = name;/);
});

test("a completed image renders no size or status caption in direct chat", () => {
  assert.match(directChat, /if \(item\.file_status !== "completed"\) \{/);
  assert.match(directChat, /if \(!\(this\.isImageMessage\(message\) && message\.file_status === "completed"\)\)/);
});

test("a completed image renders no size or status caption in group chat", () => {
  const completedGuards = groupChat.match(/if \(item\.file_status !== "completed"\) \{/g) ?? [];
  assert.equal(completedGuards.length, 2);
  assert.match(groupChat, /if \(!\(this\.isImageMessage\(message\) && message\.file_status === 'completed'\)\)/);
});

test("group chat puts the nickname and timestamp on one line", () => {
  assert.match(groupChat, /meta\.className = "message-meta";/);
  assert.match(groupChat, /meta\.append\(time, who\)/);
  assert.ok(!groupChat.includes("column.append(time, who)"));
});

test("the message meta row hugs the avatar and flips for incoming messages", () => {
  assert.match(style, /\.message-meta \{ display: flex;/);
  assert.match(style, /\.message-row\.incoming \.message-meta \{ flex-direction: row-reverse; \}/);
});

test("images alone do not announce a queued attachment in either chat", () => {
  // The "queued" hint only makes sense for plain files, which wait on the peer;
  // images are delivered immediately.
  assert.match(directChat, /files\.length\s*\n?\s*\? images\.length/);
  assert.match(groupChat, /files\.length\s*\n?\s*\? images\.length/);
});

test("the retired composer chip styles are gone", () => {
  assert.ok(!style.includes(".inline-image-remove"));
  assert.ok(!style.includes(".inline-image-order"));
});
