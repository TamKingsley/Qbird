import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { installNativeMenuGuard, wantsNativeMenu } from "../src/native_menu_guard.ts";

/// A stand-in for an element: `closest` answers whether the selector matches.
const node = (matches) => ({ closest: () => (matches ? {} : null) });

test("no element means no native menu", () => {
  assert.equal(wantsNativeMenu(null), false);
  assert.equal(wantsNativeMenu({}), false);
});

test("only editing hosts keep the native menu", () => {
  assert.equal(wantsNativeMenu(node(true)), true);
  assert.equal(wantsNativeMenu(node(false)), false);
});

test("the guard suppresses the browser menu outside editing hosts", () => {
  const registered = [];
  const fakeDocument = {
    addEventListener: (type, handler, capture) => registered.push({ type, handler, capture }),
  };
  installNativeMenuGuard(fakeDocument);

  assert.equal(registered.length, 1);
  const { type, handler, capture } = registered[0];
  assert.equal(type, "contextmenu");
  assert.equal(capture, true, "must run in the capture phase to win over element handlers");

  const run = (target) => {
    const event = {
      target,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    handler(event);
    return event.defaultPrevented;
  };

  assert.equal(run(node(false)), true, "tab bar / toolbar right-click is suppressed");
  assert.equal(run(node(true)), false, "composer right-click still offers copy and paste");
});

test("the app installs the guard at startup", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /import \{ installNativeMenuGuard \} from ['"]\.\/native_menu_guard['"];/);
  assert.match(main, /^installNativeMenuGuard\(\);$/m);
});

test("every standalone window installs the guard in its own document", () => {
  for (const entry of ["boot_tasks.ts", "boot_notes.ts", "boot_records.ts", "boot_sticky.ts"]) {
    const src = readFileSync(new URL(`../src/${entry}`, import.meta.url), "utf8");
    assert.match(
      src,
      /import \{ installNativeMenuGuard \} from ['"]\.\/native_menu_guard['"];/,
      `${entry} missing import`,
    );
    assert.match(src, /^installNativeMenuGuard\(\);$/m, `${entry} missing startup call`);
  }
});
