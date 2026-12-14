import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const uiTest = readFileSync(new URL("./direct-scroll-ui-test.html", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");

test("direct chat keeps following the bottom while previews grow the history", () => {
  assert.match(direct, /private followBottom = true/);
  // Scroll does not bubble: the listener must be registered in capture phase.
  assert.match(
    direct,
    /addEventListener\(\s*"scroll",[\s\S]{0,240}"direct-history"[\s\S]{0,240}true,\s*\)/,
  );
  assert.match(direct, /if \(mode === "bottom"\) this\.followBottom = true/);
  assert.match(direct, /else if \(mode === "auto"\) this\.followBottom = atBottom/);
});

test("cached previews are restored before the scroll position is applied", () => {
  const paint = direct.slice(
    direct.indexOf("private paint("),
    direct.indexOf("\n  render(): void"),
  );
  const previews = paint.indexOf("for (const id of this.previews.keys())");
  const scroll = paint.indexOf("history.scrollTop = history.scrollHeight");
  assert.ok(previews >= 0 && scroll > previews, "preview loop must run before the bottom scroll");
  assert.match(paint, /paintPreview\(id, false\)/);
});

test("a lazily loaded image re-sticks only while the user is at the bottom", () => {
  assert.match(
    direct,
    /image\.addEventListener\("load", \(\) => \{[\s\S]{0,220}this\.followBottom[\s\S]{0,220}history\.scrollTop = history\.scrollHeight/,
  );
  assert.match(uiTest, /not at bottom \(open \$\{before\}px, send \$\{after\}px away\)/);
});

test("group thumbnails keep a bottom-following reader pinned as well", () => {
  const load = group.slice(
    group.indexOf("private async loadThumbnail"),
    group.indexOf("\n  async send"),
  );
  assert.match(load, /const atBottom = !!history/);
  assert.match(load, /if \(atBottom && history\) history\.scrollTop = history\.scrollHeight/);
});
