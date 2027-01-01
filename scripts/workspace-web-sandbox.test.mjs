import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workspace = readFileSync(new URL("../src/workspace.ts", import.meta.url), "utf8");

test("web iframe sandbox never combines scripts with same-origin", () => {
  const flags = workspace.match(/const WEB_SANDBOX = "([^"]*)"/);
  assert.ok(flags, "WEB_SANDBOX constant exists");
  const tokens = flags[1].split(/\s+/).filter(Boolean);
  assert.ok(tokens.includes("allow-scripts"), "sandbox keeps scripts running");
  assert.ok(!tokens.includes("allow-same-origin"), "same-origin would let the frame escape");
  assert.match(workspace, /frame\.setAttribute\("sandbox", WEB_SANDBOX\)/);
  // No other embedded-page iframe may request same-origin either.
  assert.doesNotMatch(workspace, /setAttribute\("sandbox",\s*"[^"]*allow-same-origin/);
});

test("normalizeUrl refuses loopback and app-host URLs", () => {
  const start = workspace.indexOf("function isLoopbackHost");
  const end = workspace.indexOf("function safeHost");
  assert.ok(start > 0 && end > start, "loopback guard sits between normalizeUrl and safeHost");
  const block = workspace.slice(start, end);
  assert.match(block, /parsed\.protocol !== "http:" && parsed\.protocol !== "https:"/);
  assert.match(block, /if \(isLoopbackHost\(parsed\.hostname\)\) return "";/);
  for (const needle of [
    '"localhost"',
    '".localhost"',
    '"tauri.localhost"',
    '"0.0.0.0"',
    '"::1"',
    "127\\.",
  ]) {
    assert.ok(block.includes(needle), `loopback guard covers ${needle}`);
  }
});
