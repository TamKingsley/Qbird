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
