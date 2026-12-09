import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workspace = readFileSync(new URL("../src/workspace.ts", import.meta.url), "utf8");
const icons = readFileSync(new URL("../src/ui_icons.ts", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

test("the header offers a full-window toggle", () => {
  assert.match(workspace, /data-ws="fullscreen"/, "fullscreen button exists");
  assert.match(workspace, /private toggleFullscreen\(/, "toggle defined");
  assert.match(workspace, /classList\.toggle\("ws-fullscreen"/, "toggles the panel class");
  assert.match(
    workspace,
    /document\.body\.classList\.toggle\("ws-fullscreen"/,
    "toggles body class",
  );
});

test("Esc leaves full window but keeps the tabs", () => {
  assert.match(
    workspace,
    /event\.key === "Escape" && this\.fullscreen/,
    "Esc is scoped to fullscreen",
  );
  assert.match(workspace, /this\.toggleFullscreen\(\)/, "Esc reuses the toggle");
  // Closing all tabs must also drop the full-window state, or the panel would stay huge.
  assert.match(
    workspace,
    /closeAll\(\)[\s\S]*?this\.fullscreen = false/,
    "closeAll resets fullscreen",
  );
});

test("full window is a view state, not a system fullscreen call", () => {
  // It must not steal the whole OS screen; the chat keeps receiving messages.
  assert.doesNotMatch(workspace, /requestFullscreen|setFullscreen|set_fullscreen/);
});

test("opening a file preview leaves full window so the chat stays visible", () => {
  const open = workspace.slice(
    workspace.indexOf("  open(source: WorkspaceSource): void {"),
    workspace.indexOf("  openUrl(raw: string): void {"),
  );
  assert.match(
    open,
    /if \(this\.fullscreen && source\.kind !== "web"\) this\.toggleFullscreen\(\)/,
    "file previews drop the fill-window state on open",
  );
  assert.doesNotMatch(open, /setFullscreen\(true\)/, "open never enters full window");
});

test("head actions are icon buttons with accessible labels", () => {
  for (const ws of ["split", "fullscreen", "close-all"]) {
    assert.match(
      workspace,
      new RegExp(`class="ws-icon-btn ws-${ws}"[^>]*aria-label=`),
      `${ws} labelled`,
    );
  }
  assert.match(workspace, /private paintHeadActions\(/, "labels refresh on state change");
  assert.match(workspace, /aria-pressed/, "pressed state is exposed");
});

test("the split and fullscreen glyphs are defined", () => {
  for (const name of ["split", "expand", "collapse", "close"]) {
    assert.match(icons, new RegExp(`\\b${name}:`), `${name} icon present`);
  }
});

test("full-window copy exists in all three languages", () => {
  for (const key of ["占满窗口", "退出占满"]) {
    const at = i18n.indexOf(`'${key}'`);
    assert.ok(at >= 0, `${key} defined`);
    const line = i18n.slice(at, i18n.indexOf("\n", at));
    assert.equal((line.match(/zh:|tw:|en:/g) ?? []).length, 3, `${key} has zh/tw/en`);
  }
});

test("sidebar and chat keep a minimum width while the workspace is open", () => {
  assert.match(
    css,
    /\.shell\s*\{[^}]*grid-template-columns:\s*70px 250px minmax\(360px, 1fr\)/s,
    "chat column cannot collapse below 360px",
  );
  assert.match(
    css,
    /@media \(max-width: 850px\)\s*\{[^}]*grid-template-columns:\s*64px 190px minmax\(300px, 1fr\)/s,
    "narrow layout still reserves a chat column",
  );
  assert.match(css, /body\.ws-open \.shell\s*\{[^}]*padding-right:/s, "workspace reserves its own space");
});

test("the full-window panel and icon buttons are styled", () => {
  assert.match(css, /\.workspace-panel\.ws-fullscreen\s*\{[^}]*width:\s*100vw/s, "fills width");
  assert.match(
    css,
    /body\.ws-fullscreen \.shell\s*\{[^}]*padding-right:\s*0/s,
    "chat gives up padding",
  );
  assert.match(css, /\.ws-icon-btn\s*\{/, "icon button base style");
  assert.match(css, /\.ws-icon-btn\[aria-pressed="true"\]/, "pressed style");
});

test("the divider shows a handle and eases without lagging during resize", () => {
  assert.match(css, /\.ws-resizer::after\s*\{/, "handle line exists");
  assert.match(css, /\.ws-resizer:hover::after/, "handle highlights on hover");
  assert.match(
    css,
    /body\.ws-resizing \.workspace-panel[\s\S]*?transition:\s*none/,
    "no easing while dragging",
  );
  assert.match(workspace, /classList\.add\("ws-resizing"\)/, "resize adds the state");
  assert.match(workspace, /classList\.remove\("ws-resizing"\)/, "resize clears the state");
});
