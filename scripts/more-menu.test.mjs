import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { MORE_MENU_ENTRIES, moreMenuHtml } from "../src/more_menu.ts";

const stub = (key) => key;
const labels = (html) => [...html.matchAll(/role="menuitem">([^<]+)</g)].map((match) => match[1]);

test("more menu hides unfinished identity backup and restore placeholders", () => {
  const html = moreMenuHtml(stub);
  assert.equal(html.includes("menu.userBackupTodo"), false);
  assert.equal(html.includes("menu.userRestoreTodo"), false);
  assert.equal(labels(html).length, 3);
});

test("more menu keeps a single consolidated backup entry in order", () => {
  assert.deepEqual(labels(moreMenuHtml(stub)), [
    "menu.settings",
    "menu.backupCenter",
    "menu.about",
  ]);
});

test("the backup entry opens the backup settings tab and replaces the two old chat entries", () => {
  const html = moreMenuHtml(stub);
  assert.ok(
    html.includes('data-settings-tab="backup" role="menuitem">menu.backupCenter'),
    "backup entry should target the backup tab where all controls live",
  );
  assert.equal(html.includes("menu.chatBackup"), false, "old chat backup entry is consolidated");
  assert.equal(html.includes("menu.chatRestore"), false, "old chat restore entry is consolidated");
});

test("menu definition carries no unfinished placeholder entries", () => {
  for (const entry of MORE_MENU_ENTRIES) {
    assert.equal(/todo$/i.test(entry.labelKey), false, entry.labelKey);
  }
});

test("localized copy no longer defines the unfinished placeholders", () => {
  const source = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
  assert.equal(source.includes("menu.userBackupTodo"), false);
  assert.equal(source.includes("menu.userRestoreTodo"), false);
});
