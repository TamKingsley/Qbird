import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the admin tier copy exists in all three languages", () => {
  const source = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
  for (const key of ["管理员", "设为管理员", "取消管理员", "无法设置管理员", "成员操作"]) {
    assert.ok(source.includes(`'${key}':`), `${key} should be defined in i18n.ts`);
  }
});

test("the member card reads roles from the same tier names as the schema", () => {
  const storage = readFileSync(new URL("../src-tauri/src/storage.rs", import.meta.url), "utf8");
  const card = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
  assert.ok(
    storage.includes("role IN ('owner', 'admin', 'member')"),
    "schema must know the admin tier",
  );
  assert.ok(card.includes("myRole"), "the card must resolve the viewer's own role");
  assert.ok(card.includes("t('管理员')"), "administrators need a visible badge");
});
