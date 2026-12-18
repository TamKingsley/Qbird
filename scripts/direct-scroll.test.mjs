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

test("a locally deleted bubble disappears on refresh, not only after reopening", () => {
  const load = direct.slice(
    direct.indexOf("private async loadNow("),
    direct.indexOf("\n  /// Jump to a message"),
  );
  assert.match(load, /const fetched = \[\.\.\.batch, \.\.\.historical\]/);
  assert.match(load, /const stale = \(message: DirectMessage\)/);
  assert.match(load, /!fetchedIds\.has\(message\.id\) && !stale\(message\)/);
  const del = direct.slice(
    direct.indexOf("async deleteLocal("),
    direct.indexOf("\n  /// File bubbles"),
  );
  assert.match(del, /await this\.load\(\)/);
  assert.doesNotMatch(del, /this\.load\(true\)/);
  const groupLoad = group.slice(
    group.indexOf("private async loadNow("),
    group.indexOf("\n  async loadMembers"),
  );
  assert.match(groupLoad, /const stale = \(message: GroupMessage\)/);
});

test("deleting the last bubble evicts it immediately, not via the load-time sweep", () => {
  // The stale sweep is bounded by the refreshed window's newest row, so a
  // deleted *last* bubble (a merged-forward card is usually last) falls outside
  // that window and would otherwise linger until the chat is reopened. Both
  // delete paths must drop the id from the in-memory cache synchronously.
  for (const [source, marker] of [
    [direct, "async deleteLocal("],
    [direct, "private async deleteLocalMany("],
    [group, "async deleteLocal("],
    [group, "private async deleteLocalMany("],
  ]) {
    const body = source.slice(source.indexOf(marker), source.indexOf("\n  }", source.indexOf(marker)));
    assert.match(body, /this\.messages = this\.messages\.filter\(/, `${marker} must evict synchronously`);
    assert.match(body, /this\.paint\((?:'auto'|"auto")\)/, `${marker} must repaint immediately`);
  }
});

test("group thumbnails keep a bottom-following reader pinned as well", () => {
  const load = group.slice(
    group.indexOf("private async loadThumbnail"),
    group.indexOf("\n  async send"),
  );
  assert.match(load, /const atBottom = !!history/);
  assert.match(load, /if \(atBottom && history\) history\.scrollTop = history\.scrollHeight/);
});
