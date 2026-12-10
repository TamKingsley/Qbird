import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const banner = read("../src/pending_banner.ts");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");
const main = read("../src/main.ts");
const styles = read("../src/style.css");

test("the banner stays collapsed until the user expands it", () => {
  assert.ok(banner.includes("private expanded = false"), "default state must be collapsed");
  assert.ok(banner.includes('this.toggle.textContent = this.expanded ? t("收起") : t("展开")'));
  assert.ok(banner.includes("this.body.hidden = !this.expanded"), "body hides while collapsed");
});

test("the banner groups mentions, pending files and unread conversations", () => {
  for (const label of ['t("提及")', 't("待接收文件")', 't("未读消息")']) {
    assert.ok(banner.includes(label), `${label} group missing`);
  }
  assert.ok(banner.includes("v1_pending_file_offers"), "pending files must come from the backend");
  assert.ok(
    banner.includes("v1_list_conversations"),
    "unread counts come from the conversation list",
  );
  assert.ok(banner.includes("v1_resolve_file_offer"), "a file row must accept or reject in place");
});

test("the banner is anchored under the chat header instead of covering it", () => {
  assert.ok(
    banner.includes('querySelector<HTMLElement>(".chat-header")'),
    "header must be measured",
  );
  assert.ok(banner.includes("rect.bottom"), "banner sits below the header");
  assert.ok(styles.includes(".pending-banner{position:fixed"), "banner must not use flex flow");
});

test("a finished file offers open and reveal, and the sender sees a receipt", () => {
  for (const [name, src] of [
    ["direct", direct],
    ["group", group],
  ]) {
    assert.ok(
      src.includes("打开文件") || src.includes('t("打开文件")'),
      `${name} needs an open action`,
    );
    assert.ok(
      src.includes("打开文件夹") || src.includes("t('打开文件夹')"),
      `${name} needs a reveal action`,
    );
    assert.ok(src.includes("对方已接收文件"), `${name} must show a receipt to the sender`);
    assert.ok(src.includes("file-receipt"), `${name} must render the receipt note`);
  }
  assert.ok(styles.includes(".file-receipt"), "receipt needs styling");
});

test("open-file actions are dispatched from the shared click handler", () => {
  assert.ok(main.includes("direct-open"), "direct open action must be dispatched");
  assert.ok(main.includes("group-open-file"), "group open action must be dispatched");
  assert.ok(main.includes("new PendingBanner()"), "the banner must be started once");
});

test("closing dismisses mentions and unread rows, not only file offers", () => {
  assert.ok(
    banner.includes("for (const item of this.unread) this.dismissed.add(unreadKey(item));"),
    "unread rows must survive the 3s refresh after close",
  );
  assert.ok(
    banner.includes("for (const id of this.mentionIds) this.dismissed.add(mentionKey(id));"),
    "mentions must survive the 3s refresh after close",
  );
  assert.ok(banner.includes("this.expanded = false;"), "close collapses the banner again");
});

test("dismissed rows stay hidden while a new unread count or mention reappears", () => {
  assert.ok(
    banner.includes(".filter((item) => !this.dismissed.has(unreadKey(item)))"),
    "unread rows must be filtered on refresh",
  );
  assert.ok(banner.includes("!this.dismissed.has(mentionKey(id))"), "mentions must be filtered");
  assert.ok(
    banner.includes("`unread:${item.kind}:${item.id}:${item.unread}`"),
    "a new unread count creates a fresh key",
  );
  assert.ok(banner.includes("`mention:${id}`"), "a new mention id creates a fresh key");
});

test("mention count follows the shared viewed state so jumping clears it", () => {
  assert.ok(
    banner.includes(
      'import { mentionStorageKey, parseViewedMentions } from "./mention_banner_state"',
    ),
    "pending banner reuses the in-chat viewed state",
  );
  assert.ok(
    banner.includes("localStorage.getItem(mentionStorageKey())"),
    "viewed mention ids must be read from storage",
  );
  assert.ok(banner.includes("!viewed.has(id)"), "viewed mentions must not count as pending");
  assert.ok(
    banner.includes("action.click();\n        void this.refresh();"),
    "the row must refresh after jumping to the mention",
  );
});
