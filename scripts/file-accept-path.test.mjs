import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const shared = read("../src/file_accept_path.ts");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");
const main = read("../src/main.ts");
const banner = read("../src/pending_banner.ts");
const css = read("../src/style.css");
const i18n = read("../src/i18n.ts");

test("the shared helper picks a folder before resolving the offer", () => {
  assert.match(shared, /import \{ open \} from "@tauri-apps\/plugin-dialog"/, "uses folder dialog");
  assert.match(shared, /open\(\{\s*directory: true/, "opens a directory picker");
  assert.match(
    shared,
    /await invoke\("v1_resolve_file_offer", \{ id, accept: true, dir: picked \}\)/,
    "resolves only after a folder was chosen",
  );
  const openAt = shared.indexOf("await open(");
  const resolveAt = shared.indexOf('await invoke("v1_resolve_file_offer"');
  assert.ok(openAt >= 0 && resolveAt > openAt, "picker runs before the offer is resolved");
});

test("cancelling the picker leaves the offer pending", () => {
  assert.match(
    shared,
    /typeof picked !== "string" \|\| !picked\.trim\(\)/,
    "guards cancel and blank",
  );
  assert.match(shared, /return \{ accepted: false, dir: null, error: null \}/, "cancel is a no-op");
  const guardAt = shared.indexOf('typeof picked !== "string"');
  const resolveAt = shared.indexOf('await invoke("v1_resolve_file_offer"');
  assert.ok(guardAt < resolveAt, "cancel returns before resolving");
});

test("chat cards and banner expose exactly three actions, no remember button", () => {
  for (const [name, src, actions] of [
    ["direct", direct, ["accept-file-offer", "saveas-file-offer", "reject-file-offer"]],
    [
      "group",
      group,
      ["accept-group-file-offer", "saveas-group-file-offer", "reject-group-file-offer"],
    ],
  ]) {
    for (const action of actions) {
      assert.match(
        src,
        new RegExp(`dataset\\.action = ["']${action}["']`),
        `${name} has ${action}`,
      );
    }
    assert.ok(!src.includes("accept-file-offer-remember"), `${name} has no remember action`);
    assert.ok(!src.includes("acceptOfferWithPath"), `${name} has no accept-with-path method`);
    assert.match(src, /actions\.append\(accept, saveAs, reject\)/, `${name} appends three buttons`);
  }
  for (const action of ["accept", "saveas", "reject"]) {
    assert.match(
      banner,
      new RegExp(`dataset\\.pendingAction = "${action}"`),
      `banner has ${action}`,
    );
  }
  assert.ok(banner.includes('action === "saveas"'), "banner handles saveas");
  assert.match(
    banner,
    /row\.append\(name, size, accept, saveAs, reject\)/,
    "banner appends three buttons",
  );
});

test("accept uses the default folder; save-as uses the folder picker", () => {
  for (const [action, receiver] of [
    ["file", "direct"],
    ["group-file", "groupChat"],
  ]) {
    assert.match(
      main,
      new RegExp(
        `'accept-${action}-offer'[^}]+${receiver}\\.resolveOffer\\(action\\.dataset\\.id, true\\)`,
      ),
      `${action} card accept uses the default folder`,
    );
    assert.match(
      main,
      new RegExp(`'saveas-${action}-offer'[^}]+${receiver}\\.saveOfferAs\\(`),
      `${action} card save-as uses the folder picker`,
    );
  }
  assert.ok(!main.includes("accept-file-offer-remember"), "no direct remember action");
  assert.ok(!main.includes("accept-group-file-offer-remember"), "no group remember action");
  assert.match(
    banner,
    /action === "accept" \|\| action === "saveas"[\s\S]*?acceptIntoChosenFolder\(id, t\("选择该文件的保存位置"\)\)/,
    "banner save-as asks for a folder",
  );
  assert.match(
    banner,
    /await invoke\("v1_resolve_file_offer", \{ id, accept: true, dir: null \}\)/,
    "banner accept uses the default folder",
  );
});

test("button labels never wrap into vertical text", () => {
  assert.match(
    css,
    /\.file-actions\s*\{[^}]*flex-wrap:\s*wrap/,
    "card actions can wrap to a new row",
  );
  assert.match(
    css,
    /\.file-actions button\s*\{[^}]*white-space:\s*nowrap/,
    "card labels stay on one line",
  );
  assert.match(
    css,
    /\.file-actions button\s*\{[^}]*flex:\s*none/,
    "card buttons are not compressed",
  );
  assert.match(
    css,
    /\.offer-card\s*\{[^}]*flex-wrap:\s*wrap/,
    "card body can wrap on narrow widths",
  );
  assert.match(
    css,
    /\.pending-item button\s*\{[^}]*white-space:\s*nowrap/,
    "banner labels stay on one line",
  );
});

test("i18n keys for the picker exist", () => {
  for (const key of [
    "选择该文件的保存位置",
    "选择该群文件的保存位置",
    "无法选择保存位置",
    "，将保存到你选择的文件夹",
  ]) {
    const at = i18n.indexOf(`'${key}'`);
    assert.ok(at >= 0, `${key} defined`);
    const line = i18n.slice(at, i18n.indexOf("\n", at));
    assert.equal((line.match(/zh:|tw:|en:/g) ?? []).length, 3, `${key} has zh/tw/en`);
  }
});
