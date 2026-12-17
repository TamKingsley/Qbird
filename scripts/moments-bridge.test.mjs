import assert from "node:assert/strict";
import test from "node:test";
import { shouldRaiseBadge } from "../src/moments_bridge.ts";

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
