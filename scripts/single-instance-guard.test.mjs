import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const libSource = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const cargoToml = readFileSync(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");

// A second launch used to build a full second instance: another main window,
// another tray icon and another listener sharing one SQLite file. The plugin only
// prevents that while it is registered before anything creates a window or a tray.
test("the single-instance guard is registered as the first plugin", () => {
  const guard = libSource.indexOf(".plugin(single_instance_plugin())");
  const dialog = libSource.indexOf(".plugin(tauri_plugin_dialog::init())");
  assert.notEqual(guard, -1, "run() must register the single-instance plugin");
  assert.notEqual(dialog, -1);
  assert.ok(guard < dialog, "the guard must come before every other plugin");
});

test("the guard runs before the main window, the tray and the listener start", () => {
  const guard = libSource.indexOf(".plugin(single_instance_plugin())");
  for (const later of [
    'WebviewWindowBuilder::new(app, "main"',
    "setup_tray(app.handle())",
    "app_state::start_listener_on_launch",
  ]) {
    const index = libSource.indexOf(later);
    assert.notEqual(index, -1, `${later} must still exist`);
    assert.ok(guard < index, `the guard must be registered before ${later}`);
  }
});

test("a duplicate launch restores the existing window instead of opening a new one", () => {
  const plugin = libSource.slice(
    libSource.indexOf("fn single_instance_plugin()"),
    libSource.indexOf("pub fn run()"),
  );
  assert.ok(plugin.includes("show_main_window(app)"));
  assert.equal(plugin.includes("WebviewWindowBuilder"), false);
});

test("the single-instance plugin stays pinned like every other dependency", () => {
  assert.ok(cargoToml.includes('tauri-plugin-single-instance = "=2.5.5"'));
});
