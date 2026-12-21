import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const window = readFileSync(new URL("../src/files_window.ts", import.meta.url), "utf8");
const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const appState = readFileSync(new URL("../src-tauri/src/app_state.rs", import.meta.url), "utf8");
const storage = readFileSync(new URL("../src-tauri/src/storage.rs", import.meta.url), "utf8");
const vite = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
const capabilities = readFileSync(
  new URL("../src-tauri/capabilities/default.json", import.meta.url),
  "utf8",
);
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");

test("each chat header exposes a files button and the sidebar has an all-files entry", () => {
  assert.match(direct, /data-action="direct-files"/);
  assert.match(group, /data-action="group-files"/);
  assert.match(main, /data-action="self-files"/);
  assert.match(main, /data-action="files-all"/);
});

test("main opens the files window per conversation and for all conversations", () => {
  assert.match(main, /function openFilesWindow/);
  assert.match(main, /v1_open_files_window[\s\S]{0,80}scope: "all"/);
  assert.match(
    main,
    /action\?\.dataset\.action === 'direct-files'[\s\S]{0,80}openFilesWindow\('direct'\)/,
  );
  assert.match(
    main,
    /action\?\.dataset\.action === 'group-files'[\s\S]{0,80}openFilesWindow\('group'\)/,
  );
  assert.match(
    main,
    /action\?\.dataset\.action === 'self-files'[\s\S]{0,80}openFilesWindow\('self'\)/,
  );
  assert.match(main, /action\?\.dataset\.action === 'files-all'[\s\S]{0,80}openFilesWindow\(\)/);
});

test("files window supports preview, reveal, save-as, show-in-chat and delete", () => {
  for (const action of ["preview", "reveal", "saveas", "chat", "delete"]) {
    assert.match(window, new RegExp(`action === "${action}"`));
  }
  assert.match(window, /v1_files_open_preview/);
  assert.match(window, /v1_files_goto_message/);
  assert.match(window, /v1_save_attachment_as/);
  assert.match(window, /v1_reveal_attachment/);
  assert.match(window, /v1_reveal_group_attachment/);
  assert.match(window, /v1_delete_messages/);
  assert.match(window, /v1_list_all_files/);
  assert.match(window, /v1_list_conversation_files/);
  assert.match(window, /v1_file_conversations/);
});

test("main reacts to files window preview events", () => {
  assert.match(main, /qbird:\/\/files-open-preview/);
  assert.match(main, /workspace\.open\(\{ kind: "group-file", groupId: id, messageId, name \}\)/);
  assert.match(main, /workspace\.open\(\{ kind: "direct-file", messageId, name \}\)/);
});

test("backend registers the files commands and storage queries", () => {
  for (const command of [
    "v1_open_files_window",
    "v1_list_conversation_files",
    "v1_list_all_files",
    "v1_file_conversations",
    "v1_save_attachment_as",
    "v1_files_goto_message",
    "v1_files_open_preview",
  ]) {
    assert.match(lib, new RegExp(`app_state::${command}`));
    assert.match(appState, new RegExp(`fn ${command}`));
  }
  assert.match(storage, /pub fn list_conversation_files/);
  assert.match(storage, /pub fn list_all_files/);
  assert.match(storage, /pub fn list_file_conversations/);
});

test("files window is bundled and permitted", () => {
  assert.match(vite, /files:\s*resolve\(__dirname,\s*"files\.html"\)/);
  assert.match(capabilities, /"files\*"/);
});

test("files window strings are localized in three languages", () => {
  for (const key of [
    "files.title",
    "files.open",
    "files.saveAs",
    "files.showInChat",
    "files.delete",
  ]) {
    assert.match(i18n, new RegExp(`'${key}':\\s*\\{\\s*zh:`));
  }
});
