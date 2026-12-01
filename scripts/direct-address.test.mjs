import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const style = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("the peer address card is gone from the direct chat history", () => {
  assert.doesNotMatch(direct, /class="direct-address"/);
  const history = direct.slice(direct.indexOf('id="direct-history"'), direct.indexOf("</div>\n      <div class=\"chat-compose\""));
  assert.doesNotMatch(history, /direct-address/);
});

test("the address editor lives in the contact info sidebar", () => {
  assert.match(direct, /id="direct-info-address"/);
  assert.match(direct, /id="direct-info-address-status"/);
  assert.match(direct, /data-action="save-direct-address"/);
  // The sidebar card must sit in the aside, before the preferences card.
  const aside = direct.slice(direct.indexOf('id="direct-side"'), direct.indexOf("</aside>"));
  assert.match(aside, /direct-info-address/);
});

test("all address reads and statuses use the relocated controls", () => {
  assert.doesNotMatch(direct, /#direct-address/);
  assert.match(direct, /querySelector<HTMLInputElement>\("#direct-info-address"\)/);
  assert.match(direct, /saveAddress\(\)/);
  assert.match(direct, /v1_set_contact_address/);
  assert.match(direct, /v1_flush_direct/);
});

test("the input draft and save click are wired in main.ts", () => {
  assert.match(main, /target\.id === ['"]direct-info-address['"]/);
  assert.match(main, /action\?\.dataset\.action === ['"]save-direct-address['"]/);
  assert.match(main, /direct\.saveAddress\(\)/);
});

test("the group conversation never had an address card", () => {
  assert.doesNotMatch(group, /address/i);
});

test("relocated controls keep a visible compact style", () => {
  assert.match(style, /\.direct-info-address/);
});
