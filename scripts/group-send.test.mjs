import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const icons = readFileSync(new URL("../src/ui_icons.ts", import.meta.url), "utf8");

// composerTools("group", ...) emits `${sendAction}-send|-image|-file|-screenshot`.
// Every one of those buttons must have a click handler, otherwise clicking is a no-op.
const groupComposerActions = ["group-send", "group-image", "group-file", "group-screenshot"];

test("composerTools renders the send/image/file/screenshot buttons from the action prefix", () => {
  for (const suffix of ["send", "image", "file", "screenshot"]) {
    assert.match(icons, new RegExp('data-action="\\$\\{sendAction\\}-' + suffix + '"'));
  }
});

test("every group composer button has a click dispatcher", () => {
  for (const action of groupComposerActions) {
    assert.match(
      main,
      new RegExp("dataset\\.action === ['\"]" + action + "['\"]"),
      `${action} button has no click handler`,
    );
  }
});

test("group-send dispatches to groupChat.send()", () => {
  assert.match(main, /dataset\.action === ['"]group-send['"]\)\s*\{\s*void groupChat\.send\(\); return;/);
});

test("group attachment reveal still has a click dispatcher", () => {
  assert.match(main, /dataset\.action === ['"]group-reveal-file['"]/);
});
