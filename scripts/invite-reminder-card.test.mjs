import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
const storage = readFileSync(new URL("../src-tauri/src/storage.rs", import.meta.url), "utf8");

const body = main.slice(
  main.indexOf("function paintConversationInvites"),
  main.indexOf("function paintSearchList"),
);

test("reminder cards are pinned above the conversation rows", () => {
  assert.match(main, /function paintConversationInvites\(list: HTMLElement\): void \{/);
  const refresh = main.slice(
    main.indexOf("async function refreshConversations"),
    main.indexOf("async function respondToInvite"),
  );
  const emptyCheck = refresh.indexOf("if (!conversations.length)");
  const rowLoop = refresh.indexOf("for (const conversation of conversations)");
  const cardCall = refresh.indexOf("paintConversationInvites(list)");
  assert.ok(cardCall > 0, "refreshConversations must paint invite cards");
  assert.ok(cardCall > emptyCheck, "cards paint after the empty check");
  assert.ok(rowLoop < 0 || cardCall < rowLoop, "cards paint before the conversation rows");
});

test("cards stay visible even when the conversation list is empty", () => {
  const refresh = main.slice(
    main.indexOf("async function refreshConversations"),
    main.indexOf("async function respondToInvite"),
  );
  const emptyBranch = refresh.slice(refresh.indexOf("if (!conversations.length)"));
  assert.match(
    emptyBranch,
    /paintConversationInvites\(list\);[\s\S]*?if \(!list\.children\.length\) list\.textContent = t\("暂无会话"\);/,
  );
});

test("card buttons reuse the global accept and decline invite actions", () => {
  assert.match(body, /dataset\.action = "accept-invite"/);
  assert.match(body, /dataset\.action = "decline-invite"/);
  assert.match(body, /t\(['"]群聊邀请['"]\)/);
  assert.match(body, /t\(['"]邀请你加入['"]\)/);
});

test("answering an invite repaints the conversation list", () => {
  const respond = main.slice(
    main.indexOf("async function respondToInvite"),
    main.indexOf("async function respondToInvite") + 2000,
  );
  assert.match(
    respond,
    /paintGroupInvitations\(\);\n  paintNavBadge\(\);\n  void refreshConversations\(\);/,
  );
});

test("the invitee-side consent defaults to confirmation required", () => {
  assert.match(
    storage,
    /auto_join_groups\(&self\) -> Result<bool> \{\s*\n\s*Ok\(self\.get_setting\("auto_join_groups"\)\?\.as_deref\(\) == Some\("1"\)\)/,
  );
});

test("the reminder card style exists", () => {
  assert.match(style, /\.conversation-invite \{/);
  assert.match(style, /\.conversation-invite-actions \{/);
  assert.match(style, /\.invite-accept \{/);
});

test("the new invitation labels are localized in all three languages", () => {
  assert.match(i18n, /'邀请你加入':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
  assert.match(i18n, /'位成员':\s*\{\s*zh:\s*'[^']+',\s*tw:\s*'[^']+',\s*en:\s*'[^']+'\s*\}/);
});
