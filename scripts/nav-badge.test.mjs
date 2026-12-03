import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("a nav badge painter exists and targets the messages nav button", () => {
  assert.match(main, /function paintNavBadge\(\): void \{/);
  const body = main.slice(
    main.indexOf("function paintNavBadge"),
    main.indexOf("function paintGroupInvitations"),
  );
  assert.match(body, /button\[data-page="messages"\]/);
  assert.match(body, /className = "nav-badge"/);
});

test("the badge counts pending invitations and clears at zero", () => {
  const body = main.slice(
    main.indexOf("function paintNavBadge"),
    main.indexOf("function paintGroupInvitations"),
  );
  assert.match(body, /groupInvites\.length/);
  assert.match(body, /99\+/);
  assert.match(body, /existing\?\.remove\(\)/);
});

test("the badge repaints on invite refresh, contact refresh and full render", () => {
  assert.match(
    main,
    /groupInvites = invites;\n      paintGroupInvitations\(\);\n      paintNavBadge\(\);/,
  );
  assert.match(main, /autoJoinGroups = groupSettings\.auto_join;\n    paintNavBadge\(\);/);
  assert.match(main, /applyEmojiUI\(\);\n  paintNavBadge\(\);/);
  assert.match(
    main,
    /paintGroupInvitations\(\);\n  paintNavBadge\(\);\n  void refreshConversations\(\);\n\}/,
  );
});

test("pending invitations refresh on every poll tick, not only on contacts", () => {
  const poll = main.slice(main.indexOf("window.setInterval(() => {"), main.indexOf("}, 4000);"));
  const contactsBranch = poll.slice(poll.indexOf('if (page === "contacts")'));
  assert.match(poll, /void refreshGroupInvites\(\);/);
  assert.doesNotMatch(contactsBranch, /refreshGroupInvites/);
});

test("the nav badge style exists on the rail buttons", () => {
  assert.match(style, /\.nav-badge \{/);
  assert.match(style, /position: relative;\n  width: 44px;/);
});
