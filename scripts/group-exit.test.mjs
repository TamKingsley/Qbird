import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import {
  GROUP_EXIT_KEYS,
  confirmGroupExit,
  groupExitCommand,
  groupExitKind,
  groupExitQuestion,
} from "../src/group_exit.ts";

// Stand-in for t(): echoes the key so the assertions stay language-agnostic.
const stub = (key) => key;

test("owners dissolve and members leave", () => {
  assert.equal(groupExitKind(true), "dissolve");
  assert.equal(groupExitKind(false), "leave");
});

test("each exit kind uses its own i18n key", () => {
  assert.equal(groupExitQuestion("dissolve", stub), "group.dissolve.confirm");
  assert.equal(groupExitQuestion("leave", stub), "group.leave.confirm");
  assert.deepEqual(Object.values(GROUP_EXIT_KEYS), [
    "group.leave.confirm",
    "group.dissolve.confirm",
  ]);
});

test("accepting the dialog reports the exit kind", async () => {
  const asked = [];
  const confirm = (message) => {
    asked.push(message);
    return true;
  };
  assert.equal(await confirmGroupExit(false, stub, confirm), "leave");
  assert.equal(await confirmGroupExit(true, stub, confirm), "dissolve");
  assert.deepEqual(asked, ["group.leave.confirm", "group.dissolve.confirm"]);
});

test("dismissing the dialog reports nothing so no work runs", async () => {
  assert.equal(await confirmGroupExit(false, stub, () => false), null);
  assert.equal(await confirmGroupExit(true, stub, () => false), null);
});

test("the question is translated at call time, not captured once", async () => {
  const seen = [];
  const confirm = (message) => {
    seen.push(message);
    return false;
  };
  const english = (key) => `en:${key}`;
  const traditional = (key) => `tw:${key}`;
  await confirmGroupExit(false, english, confirm);
  await confirmGroupExit(false, traditional, confirm);
  assert.deepEqual(seen, ["en:group.leave.confirm", "tw:group.leave.confirm"]);
});

test("each exit kind maps to the matching backend command", () => {
  assert.equal(groupExitCommand("leave"), "v1_leave_group");
  assert.equal(groupExitCommand("dissolve"), "v1_dissolve_group");
});

test("localized copy states that local history is preserved", () => {
  const source = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
  for (const key of Object.values(GROUP_EXIT_KEYS)) {
    assert.ok(source.includes(`'${key}':`), `${key} should be defined in i18n.ts`);
  }
  assert.ok(
    source.includes("本机的聊天记录会保留"),
    "member and owner copy must mention kept history",
  );
  assert.ok(
    source.includes("之后可在会话列表里删除"),
    "owner copy must say where history can be deleted",
  );
});

test("all windows use in-app dialogs instead of native prompt, confirm or alert", () => {
  const files = readdirSync(new URL("../src", import.meta.url), { recursive: true }).filter(
    (name) => String(name).endsWith(".ts"),
  );
  for (const name of files) {
    const source = readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /window\.(confirm|prompt|alert)/, `native dialog left in ${name}`);
  }
});
