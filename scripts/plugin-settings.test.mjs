import assert from "node:assert/strict";
import test from "node:test";
import { pluginSettingsHtml } from "../src/plugin_settings.ts";

// A stub translator keeps these assertions independent of the i18n dictionary.
const tr = (key) => key;

const plugin = (over = {}) => ({
  id: "org.qbird.demo",
  name: "Demo",
  version: "1.0.0",
  api: 1,
  enabled: true,
  runtime: "sandbox-iframe",
  extensions: ["docx", "xlsx"],
  rules: [{ extensions: ["docx", "xlsx"], max_bytes: 8388608 }],
  disabled_extensions: [],
  capabilities: [],
  timeout_ms: 10000,
  ...over,
});

const model = (over = {}) => ({
  masterEnabled: true,
  plugins: [plugin()],
  notice: "",
  view: "card",
  detail: null,
  removePending: "",
  safety: "",
  ...over,
});

test("empty state invites an install and never renders a card", () => {
  const html = pluginSettingsHtml(model({ plugins: [] }), tr);
  assert.match(html, /plg-empty/);
  assert.ok(!html.includes("plg-card"), "no card in the empty state");
  assert.match(html, /data-action="install-plugin"/);
  // Zero plugins must still show a count, not a blank toolbar.
  assert.match(html, /plg.count/);
});

test("master switch off blocks every plugin without changing its own switch", () => {
  const html = pluginSettingsHtml(model({ masterEnabled: false }), tr);
  assert.match(html, /plg-banner/);
  assert.match(html, /plg-badge blocked/);
  assert.ok(!html.includes("plg-badge on"), "no plugin reads as active while the master is off");
  // The per-plugin switch keeps its own value: turning the master back on must
  // restore the previous state instead of guessing.
  assert.match(html, /data-plugin-toggle="org\.qbird\.demo" checked/);
  assert.match(html, /data-plugin-master(?![^>]*checked)/);
});

test("a plugin switched off is dimmed and badged off", () => {
  const html = pluginSettingsHtml(model({ plugins: [plugin({ enabled: false })] }), tr);
  assert.match(html, /plg-card dim/);
  assert.match(html, /plg-badge off/);
});

test("detail panel mirrors the per-format overrides", () => {
  const html = pluginSettingsHtml(
    model({ detail: "org.qbird.demo", plugins: [plugin({ disabled_extensions: ["xlsx"] })] }),
    tr,
  );
  assert.match(html, /plg-detail/);
  // docx stays on, xlsx is unchecked because the user turned it off.
  assert.match(html, /data-plugin-ext="org\.qbird\.demo" data-ext="docx"\s+checked/);
  assert.match(html, /data-plugin-ext="org\.qbird\.demo" data-ext="xlsx"\s+aria-label="xlsx"/);
  assert.match(html, /plg-facts/);
  assert.match(html, /plg.noCapabilities/);
  // 8 MiB renders as a readable budget instead of raw bytes.
  assert.match(html, /8 MiB/);
});

test("removal needs a second click and only then reads as confirmed", () => {
  const armed = pluginSettingsHtml(
    model({ detail: "org.qbird.demo", removePending: "org.qbird.demo" }),
    tr,
  );
  assert.match(armed, /plg.confirmRemove/);
  const idle = pluginSettingsHtml(model({ detail: "org.qbird.demo" }), tr);
  assert.match(idle, /plg\.remove<\/button>/);
});

test("list view renders rows and keeps details inline", () => {
  const html = pluginSettingsHtml(model({ view: "list", detail: "org.qbird.demo" }), tr);
  assert.match(html, /plg-list/);
  assert.match(html, /plg-row/);
  assert.match(html, /plg-row-detail/);
  assert.ok(!html.includes("plg-grid"), "card grid is not rendered in list mode");
});

test("plugin names and ids are escaped", () => {
  const html = pluginSettingsHtml(
    model({ plugins: [plugin({ name: '<img src=x onerror="alert(1)">' })] }),
    tr,
  );
  assert.ok(!html.includes("<img src=x"), "markup in the name must not reach the DOM");
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});

test("view toggle marks exactly one layout as current", () => {
  const card = pluginSettingsHtml(model(), tr);
  assert.match(card, /data-view="card" class="selected" aria-pressed="true"/);
  assert.match(card, /data-view="list" class="" aria-pressed="false"/);
  const list = pluginSettingsHtml(model({ view: "list" }), tr);
  assert.match(list, /data-view="list" class="selected" aria-pressed="true"/);
});

test("installing asks for a source check before opening the picker", () => {
  const idle = pluginSettingsHtml(model(), tr);
  assert.match(idle, /data-action="install-plugin"/);
  assert.ok(!idle.includes("plg-safety"), "no warning until an install is requested");

  const armed = pluginSettingsHtml(model({ safety: "folder" }), tr);
  assert.match(armed, /class="plg-safety"/);
  assert.match(armed, /plg\.safetyTitle/);
  assert.match(armed, /plg\.safetyReads/);
  assert.match(armed, /data-action="install-safety-continue"/);
  assert.match(armed, /data-action="install-safety-cancel"/);
  // A bare <button> falls back to the user agent's chrome: square corners, a
  // system-coloured border and the OS font, none of which follow the palette.
  assert.match(armed, /<button class="primary" data-action="install-safety-continue">/);
  assert.ok(
    !armed.includes('data-action="install-plugin"'),
    "the install button must not stay clickable while the warning is up",
  );
});

test("the warning names what the sandbox does not stop", () => {
  const html = pluginSettingsHtml(model({ safety: "zip" }), tr);
  // "read-only" must not read as "harmless": the CPU/memory limit is absent and
  // saying so is the point of the notice.
  assert.match(html, /plg\.safetyCost/);
  assert.match(html, /plg\.safetyBlocked/);
  assert.match(html, /plg\.safetySource/);
});

const cardOf = (html, name) =>
  html.split("<article").find((part) => part.includes(`<strong>${name}</strong>`)) ?? "";

test("when two plugins claim one format, the loser says who won", () => {
  const dict = (key) => (key === "plg.shadowLine" ? "{formats} is handled by {plugin}" : key);
  const alpha = plugin({ id: "org.qbird.alpha", name: "Alpha" });
  const beta = plugin({ id: "org.qbird.beta", name: "Beta" });
  // List order must not matter: the host scans plugins/<id> in ascending order
  // and takes the first claim, so Alpha always wins here.
  const html = pluginSettingsHtml(model({ plugins: [beta, alpha] }), dict);
  assert.match(cardOf(html, "Beta"), /docx \/ xlsx is handled by Alpha/);
  assert.ok(!cardOf(html, "Alpha").includes("plg-shadow"), "the winner has nothing to warn about");
});

test("a format is released when the winner is off or the format is off", () => {
  const alpha = plugin({ id: "org.qbird.alpha", name: "Alpha", enabled: false });
  const beta = plugin({ id: "org.qbird.beta", name: "Beta" });
  const off = pluginSettingsHtml(model({ plugins: [alpha, beta] }), tr);
  assert.ok(!off.includes("plg-shadow"), "a disabled plugin does not hold a format");

  // The per-format switch is part of the same gate, so it hands over per format
  // rather than for the whole plugin.
  const dict = (key) => (key === "plg.shadowLine" ? "{formats} is handled by {plugin}" : key);
  const mixed = pluginSettingsHtml(
    model({
      plugins: [
        plugin({ id: "org.qbird.alpha", name: "Alpha", disabled_extensions: ["docx"] }),
        beta,
      ],
    }),
    dict,
  );
  assert.match(cardOf(mixed, "Beta"), /xlsx is handled by Alpha/);
  assert.ok(!/docx is handled/.test(cardOf(mixed, "Beta")), "docx is free, so Beta keeps it");
});
