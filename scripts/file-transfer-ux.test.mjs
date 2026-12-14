import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");
const style = read("../src/style.css");
const transport = read("../src-tauri/src/chat_transport.rs");
const speed = read("../src/file_speed.ts");

test("file bubbles show a real progress bar while transferring", () => {
  assert.match(direct, /progress\.className = "file-progress"/);
  assert.match(direct, /progress\.setAttribute\("role", "progressbar"\)/);
  assert.match(direct, /fill\.style\.width = `\$\{percent\}%`/);
  assert.match(style, /\.file-progress i \{[^}]*background: var\(--accent\)/);
});

test("preparing and queueing files show an immediate busy indicator", () => {
  assert.match(direct, /target\.classList\.toggle\("busy", busy\)/);
  assert.match(direct, /t\("正在计算校验值…"\), true\)/);
  assert.match(group, /target\.classList\.toggle\("busy", busy\)/);
  assert.match(group, /t\("正在计算校验值…"\), true\)/);
  assert.match(style, /\.chat-compose p\.busy::after/);
  assert.match(style, /qbird-transfer-pulse/);
});

test("progress is sampled finely enough to move on small files", () => {
  assert.match(transport, /PROGRESS_STEP: u64 = 64 \* 1024/);
  assert.match(speed, /reports the absolute byte count every 64 KB/);
  assert.match(direct, /const POLL_INTERVAL = 700/);
});
