import assert from "node:assert/strict";
import test from "node:test";
import {
  canOperateFile,
  fileBadge,
  fileCategory,
  fileStatusKey,
  filesListState,
  formatFileSize,
  formatFileTime,
  isImageFileName,
  parseFilesScope,
  resolveConversationLabel,
} from "../src/files_window_state.ts";

test("parseFilesScope accepts the all-conversations mode", () => {
  assert.deepEqual(parseFilesScope("?scope=all"), { mode: "all" });
  assert.deepEqual(parseFilesScope(""), { mode: "all" });
});

test("parseFilesScope accepts self, direct and group conversation handles", () => {
  assert.deepEqual(parseFilesScope("?scope=conversation&kind=self&id=self"), {
    mode: "conversation",
    kind: "self",
    target: "self",
  });
  assert.deepEqual(parseFilesScope("?scope=conversation&kind=direct&id=peer-1"), {
    mode: "conversation",
    kind: "direct",
    target: "peer-1",
  });
  assert.deepEqual(parseFilesScope("?scope=conversation&kind=group&id=group-1"), {
    mode: "conversation",
    kind: "group",
    target: "group-1",
  });
});

test("parseFilesScope rejects unknown kinds, missing ids and literal undefined", () => {
  assert.deepEqual(parseFilesScope("?scope=conversation&kind=direct&id="), { mode: null });
  assert.deepEqual(parseFilesScope("?scope=conversation&kind=direct&id=undefined"), {
    mode: null,
  });
  assert.deepEqual(parseFilesScope("?scope=conversation&kind=channel&id=x"), { mode: null });
  assert.deepEqual(parseFilesScope("?scope=weird"), { mode: null });
});

test("filesListState prioritises loading, then errors, then empty/rows", () => {
  assert.equal(filesListState(true, "", 0), "loading");
  assert.equal(filesListState(false, "boom", 0), "error");
  assert.equal(filesListState(false, "", 0), "empty");
  assert.equal(filesListState(false, "", 2), "rows");
});

test("formatFileSize renders bytes, kilobytes and megabytes", () => {
  assert.equal(formatFileSize(0), "0 B");
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(1024), "1 KB");
  assert.equal(formatFileSize(1536), "1.5 KB");
  assert.equal(formatFileSize(10 * 1024), "10 KB");
  assert.equal(formatFileSize(2.5 * 1024 * 1024), "2.5 MB");
  assert.equal(formatFileSize(1024 * 1024 * 1024), "1 GB");
});

test("formatFileTime formats local date and optional seconds", () => {
  const stamp = new Date(2026, 11, 20, 9, 5, 7).getTime() / 1000;
  assert.equal(formatFileTime(stamp), "2026-12-20 09:05");
  assert.equal(formatFileTime(stamp, true), "2026-12-20 09:05:07");
});

test("image and document classification follows the shared extension list", () => {
  assert.equal(isImageFileName("photo.PNG"), true);
  assert.equal(isImageFileName("clip.heic"), true);
  assert.equal(isImageFileName("notes.pdf"), false);
  assert.equal(fileCategory("shot.webp"), "image");
  assert.equal(fileCategory("plan.docx"), "document");
  assert.equal(fileBadge("archive.zip"), "archive");
  assert.equal(fileBadge("photo.jpg"), "image");
  assert.equal(fileBadge("readme"), "file");
});

test("status keys map transfer states and recalled messages", () => {
  assert.equal(fileStatusKey({ status: "completed", recalled_at: null }), "files.statusCompleted");
  assert.equal(
    fileStatusKey({ status: "transferring", recalled_at: null }),
    "files.statusTransferring",
  );
  assert.equal(fileStatusKey({ status: "paused", recalled_at: null }), "files.statusPaused");
  assert.equal(fileStatusKey({ status: "failed", recalled_at: null }), "files.statusFailed");
  assert.equal(fileStatusKey({ status: "pending", recalled_at: null }), "files.statusPending");
  assert.equal(fileStatusKey({ status: null, recalled_at: null }), "files.statusMissing");
  assert.equal(fileStatusKey({ status: "completed", recalled_at: 123 }), "files.recalled");
});

test("only completed non-recalled files allow open/reveal/save operations", () => {
  assert.equal(canOperateFile({ status: "completed", recalled_at: null }), true);
  assert.equal(canOperateFile({ status: "completed", recalled_at: 99 }), false);
  assert.equal(canOperateFile({ status: "transferring", recalled_at: null }), false);
  assert.equal(canOperateFile({ status: null, recalled_at: null }), false);
});

test("conversation labels prefer remark, then display name, then id prefix", () => {
  const contacts = [
    { fingerprint: "peer-1", display_name: "林小满", remark: null },
    { fingerprint: "peer-2", display_name: "林小满", remark: "小满" },
  ];
  assert.equal(resolveConversationLabel("direct", "peer-1", contacts, [], "自己"), "林小满");
  assert.equal(resolveConversationLabel("direct", "peer-2", contacts, [], "自己"), "小满");
  assert.equal(resolveConversationLabel("direct", "peer-3", contacts, [], "自己"), "peer-3");
  assert.equal(
    resolveConversationLabel("group", "g1", [], [{ id: "g1", name: "项目组" }], "自己"),
    "项目组",
  );
  assert.equal(resolveConversationLabel("group", "g2", [], [], "自己"), "g2");
  assert.equal(resolveConversationLabel("self", "self", [], [], "自己"), "自己");
});
