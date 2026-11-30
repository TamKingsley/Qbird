import assert from "node:assert/strict";
import test from "node:test";
import { SpeedTracker, formatSpeed, remainingSeconds } from "../src/file_speed.ts";

test("the first sample cannot invent a speed", () => {
  const tracker = new SpeedTracker();
  assert.equal(tracker.sample("m1", 0, true, 1000), 0);
  assert.equal(tracker.sample("m1", 0, true, 2400), 0);
});

test("speed comes from the byte delta over the poll interval", () => {
  const tracker = new SpeedTracker();
  tracker.sample("m1", 0, true, 1000);
  assert.equal(tracker.sample("m1", 1500, true, 2500), 1000);
});

test("repeated samples are smoothed instead of jumping", () => {
  const tracker = new SpeedTracker();
  tracker.sample("m1", 0, true, 1000);
  tracker.sample("m1", 1500, true, 2500);
  const next = tracker.sample("m1", 1620, true, 4000);
  assert.ok(next > 0 && next < 1000, `expected a smoothed value, got ${next}`);
});

test("a stalled transfer stops reporting a stale speed", () => {
  const tracker = new SpeedTracker();
  tracker.sample("m1", 0, true, 1000);
  tracker.sample("m1", 1500, true, 2500);
  assert.equal(tracker.sample("m1", 1500, true, 11000), 0);
});

test("a reset or a finished transfer drops the sample", () => {
  const tracker = new SpeedTracker();
  tracker.sample("m1", 5000, true, 1000);
  tracker.sample("m1", 6000, true, 2500);
  assert.equal(tracker.sample("m1", 200, true, 4000), 0);
  assert.equal(tracker.sample("m1", 9999, false, 5500), 0);
  assert.equal(tracker.sample("m1", 15000, true, 7000), 0);
});

test("samples are per message", () => {
  const tracker = new SpeedTracker();
  tracker.sample("a", 0, true, 1000);
  assert.equal(tracker.sample("b", 3000, true, 2500), 0);
  assert.equal(tracker.sample("a", 1500, true, 2500), 1000);
  tracker.clear("a");
  assert.equal(tracker.sample("a", 2000, true, 4000), 0);
});

test("speed and ETA use readable units", () => {
  assert.equal(formatSpeed(0), "0 KB/s");
  assert.equal(formatSpeed(512), "512 B/s");
  assert.equal(formatSpeed(2048), "2.0 KB/s");
  assert.equal(formatSpeed(3 * 1024 * 1024), "3.0 MB/s");
  assert.equal(remainingSeconds(0, 1000, 0), 0);
  assert.equal(remainingSeconds(1000, 1000, 100), 0);
  assert.equal(remainingSeconds(0, 3000, 1000), 3);
});
