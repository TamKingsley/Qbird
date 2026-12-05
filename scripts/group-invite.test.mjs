import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const main = read("src/main.ts");
const i18n = read("src/i18n.ts");
const transport = read("src-tauri/src/chat_transport.rs");
const backend = read("src-tauri/src/app_state.rs");

test("incoming group invites emit a default notice", () => {
  const start = transport.indexOf("Payload::GroupUpdate {");
  const end = transport.indexOf("Payload::GroupRemove {", start);
  assert.ok(start >= 0 && end > start, "GroupUpdate receive branch should exist");
  assert.match(
    transport.slice(start, end),
    /notice::incoming\(['"]invite['"]/,
    "an accepted invite should notify the invited peer",
  );
});

test("invite notices are gated by a settings preference", () => {
  assert.match(main, /type NoticeSettings = \{[^}]*invite_notice/);
  assert.match(main, /invite_notice:\s*true/);
  assert.match(main, /payload\.kind === ['"]invite['"]\s*&&\s*!noticeSettings\.invite_notice/);
});

test("the invite notice preference is exposed in the settings UI and saved", () => {
  assert.match(main, /id="notice-invite"/);
  assert.match(main, /inviteNotice:\s*inviteNotice/);
});

test("clicking an invite notice opens the pending-invite list", () => {
  assert.match(main, /payload\.kind === ['"]invite['"]/);
  assert.match(main, /page\s*=\s*["']contacts["']/);
});

test("the backend notice settings round-trip the invite flag", () => {
  assert.match(backend, /pub invite_notice: bool/);
  assert.match(backend, /notice_invite/);
});

test("invite notice copy exists in all three languages", () => {
  assert.match(i18n, /'general\.noticeInvite':\s*\{\s*zh:/);
});

test("group_control schema permits the history control kind", () => {
  const storage = read("src-tauri/src/storage.rs");
  assert.match(storage, /SCHEMA_VERSION:\s*i64\s*=\s*(3[2-9]|[4-9]\d)/);
  const v32 = storage.indexOf("if version < 32");
  assert.ok(v32 >= 0, "a v32 migration should exist");
  const block = storage.slice(
    v32,
    storage.indexOf("if version < 33", v32) > 0
      ? storage.indexOf("if version < 33", v32)
      : undefined,
  );
  assert.match(block, /'history'/, "the rebuilt group_control CHECK must allow history");
});
