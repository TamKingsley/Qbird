// The handshake state machine decides whether a plugin frame is shown, retried
// or replaced by the "no response" panel, so it is tested without a DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PluginSession } from "../src/plugin_session.ts";

const source = readFileSync(new URL("../src/plugin_session.ts", import.meta.url), "utf8");

test("a matching ready message wins before the deadline", () => {
  const session = new PluginSession("abc", 1000);
  session.start(0);
  assert.equal(session.accept({ type: "qbird:ready", token: "abc" }, 200), true);
  assert.equal(session.phase, "ready");
  // The watchdog must not fire once the plugin reported in.
  assert.equal(session.expire(5000), false);
  assert.equal(session.phase, "ready");
});

test("messages from another frame or with another token are ignored", () => {
  const session = new PluginSession("abc", 1000);
  session.start(0);
  assert.equal(session.accept({ type: "qbird:ready", token: "other" }, 10), false);
  assert.equal(session.accept({ type: "qbird:ready" }, 10), false);
  assert.equal(session.accept({ type: "qbird:preview", token: "abc" }, 10), false);
  assert.equal(session.phase, "waiting");
});

test("an error report carries the plugin's own message", () => {
  const session = new PluginSession("abc", 1000);
  session.start(0);
  assert.equal(
    session.accept({ type: "qbird:error", token: "abc", message: "无法解析该文件" }, 50),
    true,
  );
  assert.equal(session.phase, "error");
  assert.equal(session.detail, "无法解析该文件");
  assert.equal(session.expire(5000), false);
});

test("a long error message is truncated so the panel stays readable", () => {
  const session = new PluginSession("abc", 1000);
  session.start(0);
  session.accept({ type: "qbird:error", token: "abc", message: "x".repeat(2000) }, 0);
  assert.equal(session.detail.length, 400);
});

test("silence past the deadline turns into a timeout, reported once", () => {
  const session = new PluginSession("abc", 1000);
  session.start(100);
  assert.equal(session.expire(1099), false);
  assert.equal(session.expire(1100), true);
  assert.equal(session.phase, "timeout");
  assert.equal(session.expire(9999), false, "must not fire twice");
});

test("a late ready cannot resurrect a timed-out frame", () => {
  const session = new PluginSession("abc", 1000);
  session.start(0);
  session.expire(1000);
  assert.equal(session.accept({ type: "qbird:ready", token: "abc" }, 1200), false);
  assert.equal(session.phase, "timeout");
});

test("the watchdog only starts once load fired", () => {
  const session = new PluginSession("abc", 1000);
  assert.equal(session.expire(99999), false, "no load event means nothing to time out");
  assert.equal(session.phase, "waiting");
});

test("the source keeps no DOM dependency", () => {
  for (const token of ["document", "window", "postMessage"]) {
    assert.equal(source.includes(token), false, `plugin_session.ts must stay DOM-free (${token})`);
  }
});
