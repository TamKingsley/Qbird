import test from "node:test";
import assert from "node:assert/strict";
import {
  SHOW_GROUP_NAMES_PREF,
  parseShowGroupNames,
  aliasKey,
  remarkKey,
} from "../src/group_prefs.ts";

test("showGroupNames defaults on and only an explicit zero turns it off", () => {
  assert.equal(parseShowGroupNames(null), true);
  assert.equal(parseShowGroupNames("1"), true);
  assert.equal(parseShowGroupNames("0"), false);
  assert.equal(SHOW_GROUP_NAMES_PREF, "ui_show_group_names");
});

test("alias and remark keys stay inside the backend settings key limit", () => {
  const groupId = "a".repeat(32);
  assert.equal(aliasKey(groupId), "ui_group_alias:" + groupId);
  assert.equal(remarkKey(groupId), "ui_group_remark:" + groupId);
  assert.ok(aliasKey(groupId).length <= 64);
  assert.ok(remarkKey(groupId).length <= 64);
  assert.notEqual(aliasKey(groupId), remarkKey(groupId));
});
