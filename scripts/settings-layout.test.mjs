import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const main = read("../src/main.ts");
const css = read("../src/style.css");

test("document pages opt into the wider top-aligned workspace", () => {
  assert.match(
    main,
    /<main class="workspace\$\{page === "settings" \|\| page === "about" \? " workspace-doc" : ""\}"\>/,
  );
});

test("workspace-doc replaces centering with a top-aligned scrolling pane", () => {
  const rule = css.match(/\.workspace-doc\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rule, /display:\s*block/);
  assert.match(rule, /overflow:\s*auto/);
  assert.match(rule, /padding:\s*28px 32px 40px/);
});

test("settings and about cards fill the pane without a second scrollbar", () => {
  const card = css.match(/\.workspace-doc > \.card\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(card, /width:\s*min\(880px, 100%\)/);
  assert.match(card, /margin:\s*0/);
  const settings = css.match(/\.workspace-doc > \.settings-card\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(settings, /max-height:\s*none/);
  assert.match(settings, /overflow:\s*visible/);
});

test("chat pages keep the centred workspace unchanged", () => {
  const docRule = main.match(/<main class="workspace([^"]*)"/)?.[1] ?? "";
  assert.ok(docRule.includes("${"), "workspace class must be page-dependent");
  assert.ok(!docRule.includes('workspace-doc"'), "workspace-doc must only apply conditionally");
});
