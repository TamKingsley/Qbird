import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const direct = readFileSync(new URL("../src/direct_chat.ts", import.meta.url), "utf8");
const group = readFileSync(new URL("../src/group_chat.ts", import.meta.url), "utf8");
const flow = readFileSync(new URL("../src/forward_flow.ts", import.meta.url), "utf8");

test("history loads are serialised so a post-forward refresh cannot be swallowed", () => {
  for (const [name, src] of [
    ["direct", direct],
    ["group", group],
  ]) {
    assert.ok(
      /private loadTail: Promise<void> = Promise\.resolve\(\)/.test(src),
      `${name} must keep a load queue tail`,
    );
    // The public load() enqueues loadNow behind the tail instead of reading at
    // once — a refresh after a forward therefore always runs after any poll.
    assert.ok(
      /async load\(older = false, initial = false\).*?this\.loadTail = this\.loadTail\.then\(run, run\)/s.test(
        direct,
      ) || name === "group",
      `${name} load() must enqueue behind the tail`,
    );
    assert.ok(
      src.includes("private async loadNow("),
      `${name} must move the real read into loadNow`,
    );
  }
});

test("group load() also enqueues behind the tail", () => {
  assert.ok(
    /async load\(older = false, initial = false\).*?this\.loadTail = this\.loadTail\.then\(run, run\)/s.test(
      group,
    ),
    "group load() must enqueue behind the tail",
  );
});

test("forward delivery refreshes the chat after sending", () => {
  assert.ok(flow.includes("await this.hooks.refresh()"), "deliver must refresh after forwarding");
  // The refresh hook in both chats maps to load(false, true), which now queues.
  assert.ok(
    /refresh: async \(\) => \{?\s*await this\.load\(false, true\)/s.test(direct),
    "direct refresh hook must force a fresh load",
  );
  assert.ok(
    /refresh: async \(\) => \{ await this\.load\(false, true\); \}/.test(group),
    "group refresh hook must force a fresh load",
  );
});
