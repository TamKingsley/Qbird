import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");
const style = read("../src/style.css");
const transport = read("../src-tauri/src/chat_transport.rs");
const speed = read("../src/file_speed.ts");
const i18n = read("../src/i18n.ts");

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

test("accepted offers stay visible until the real transfer bubble appears", () => {
  for (const source of [direct, group]) {
    assert.match(source, /confirmedOffers = new Map<string, FileOffer>/);
    assert.match(source, /offer-card confirmed/);
    assert.match(source, /pruneConfirmedOffers/);
    assert.match(source, /if \(accept && accepted\) this\.confirmedOffers\.set/);
  }
  assert.match(direct, /t\("已确认 · 等待对方开始传输"\)/);
  assert.match(group, /t\('已确认 · 等待对方开始传输'\)/);
  assert.match(style, /\.offer-card\.confirmed/);
});

test("sender states distinguish queued, invited, transferring and delivered", () => {
  assert.match(direct, /t\("排队中 · 等待连接"\)/);
  assert.match(direct, /t\("邀请已送达 · 等待对方确认"\)/);
  assert.match(direct, /t\("对方已接收文件"\)/);
  assert.match(group, /t\('排队中 · 等待连接'\)/);
  assert.match(group, /t\('邀请已送达 · 等待对方确认'\)/);
  for (const key of [
    "排队中 · 等待连接",
    "邀请已送达 · 等待对方确认",
    "已确认 · 等待对方开始传输",
  ]) {
    assert.match(i18n, new RegExp(`'${key}': \\{`));
  }
});

test("deferred sends show invited state instead of a generic queued label", () => {
  assert.match(
    direct,
    /case "pending":[\s\S]{0,240}等待对方确认接收[\s\S]{0,240}邀请已送达 · 等待对方确认/,
  );
  assert.match(
    group,
    /file_status === 'pending'[\s\S]{0,240}等待对方确认接收[\s\S]{0,240}邀请已送达 · 等待对方确认/,
  );
});

test("direct chat derives live speed and ETA for file transfers", () => {
  assert.match(direct, /new SpeedTracker\(\)/);
  assert.match(direct, /this\.speeds\.sample\(/);
  assert.match(direct, /fileMeta\(message, incoming, this\.speeds\.speedOf\(message\.id\)\)/);
});

test("new file offers scroll into view instead of staying half-hidden", () => {
  assert.match(direct, /if \(added\) this\.stickBottom\(\)/);
  assert.match(direct, /private stickBottom\(\): void/);
  assert.match(direct, /history\.scrollTop = history\.scrollHeight/);
  assert.match(group, /if \(added\) \{/);
  assert.match(group, /box\?\.scrollIntoView\(\{ block: "nearest" \}\)/);
});

test("a deferred offer keeps its confirmation state after a transport error", () => {
  assert.match(transport, /deferred = transfer\.error\.as_deref\(\) == Some\("等待对方确认接收"\)/);
  // Both the direct and group Err branches must guard before overwriting.
  assert.equal((transport.match(/let deferred = transfer\.error\.as_deref/g) || []).length, 2);
});
