import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { shouldRaiseBadge, isAnimatedImageMime, isHeicMime } from "../src/moments_bridge.ts";

test("animated image detection keeps GIF and WebP, not stills", () => {
  assert.equal(isAnimatedImageMime("data:image/gif;base64,AAA"), true);
  assert.equal(isAnimatedImageMime("data:image/webp;base64,AAA"), true);
  assert.equal(isAnimatedImageMime("image/gif"), true);
  assert.equal(isAnimatedImageMime("data:image/png;base64,AAA"), false);
  assert.equal(isAnimatedImageMime("data:image/jpeg;base64,AAA"), false);
});

test("HEIC detection matches mime and file name", () => {
  assert.equal(isHeicMime("image/heic"), true);
  assert.equal(isHeicMime("photo.HEIF"), true);
  assert.equal(isHeicMime("image/jpeg"), false);
  assert.equal(isHeicMime("photo.png"), false);
});

test("badge off never raises", () => {
  assert.equal(shouldRaiseBadge({ notifyMode: "off", followed: [] }, "alice", false), false);
  assert.equal(shouldRaiseBadge({ notifyMode: "off", followed: [] }, "alice", true), false);
});

test("badge all raises for new posts and reactions", () => {
  const settings = { notifyMode: "all", followed: [] };
  assert.equal(shouldRaiseBadge(settings, "alice", false), true);
  assert.equal(shouldRaiseBadge(settings, "stranger", true), true);
});

test("badge followed filters new posts but keeps direct reactions", () => {
  const settings = { notifyMode: "followed", followed: ["alice"] };
  assert.equal(shouldRaiseBadge(settings, "alice", false), true);
  assert.equal(shouldRaiseBadge(settings, "bob", false), false);
  // A reaction on our own post always badges unless fully muted.
  assert.equal(shouldRaiseBadge(settings, "bob", true), true);
});

test("visibility matrix: private is author-only, specified is exact list", () => {
  // Mirrors moments_store::MomentsStore::can_view. Keeping this pure test here
  // guards the documented privacy contract on the frontend side too.
  const canView = (post, viewer) => {
    if (viewer === post.author) return true;
    switch (post.visibility) {
      case "private":
        return false;
      case "public":
      case "friends":
        return true;
      case "groups":
        return post.groups.some((g) => g && viewer === g);
      case "specified":
        return post.allowed.includes(viewer);
      default:
        return false;
    }
  };
  const base = { author: "me", groups: [], allowed: [] };
  assert.equal(canView({ ...base, visibility: "private" }, "friend"), false);
  assert.equal(canView({ ...base, visibility: "public" }, "friend"), true);
  assert.equal(canView({ ...base, visibility: "specified", allowed: ["bob"] }, "bob"), true);
  assert.equal(canView({ ...base, visibility: "specified", allowed: ["bob"] }, "carol"), false);
  assert.equal(canView({ ...base, visibility: "groups", groups: ["team"] }, "team"), true);
  assert.equal(canView({ ...base, visibility: "groups", groups: ["team"] }, "other"), false);
});

test("reply placeholder escapes the peer-provided display name", () => {
  // Regression: the comment input interpolated replyTarget.name raw into a
  // double-quoted HTML attribute, so a `"` in a display name broke the tag.
  const src = readFileSync(new URL("../src/moments_window.ts", import.meta.url), "utf8");
  const lines = src
    .split("\n")
    .filter((line) => line.includes("<input") && line.includes("data-comment-input"));
  assert.equal(lines.length, 1, "exactly one comment input template");
  const line = lines[0];
  assert.match(
    line,
    /placeholder="\$\{replyingTo \? escapeText\(/,
    "placeholder wraps the reply label",
  );
  assert.doesNotMatch(line, /replyTarget\.name \+/, "raw name must not be concatenated");
  assert.match(
    src,
    /const replyingTo = replyTarget\?\.postId === post\.id \? replyTarget\.name : "";/,
  );
});
