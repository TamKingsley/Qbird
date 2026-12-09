import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const shared = read("../src/file_accept_path.ts");
const direct = read("../src/direct_chat.ts");
const group = read("../src/group_chat.ts");
const main = read("../src/main.ts");
const banner = read("../src/pending_banner.ts");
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
  // No resolve call may sit before the cancel guard.
  const guardAt = shared.indexOf('typeof picked !== "string"');
  const resolveAt = shared.indexOf('await invoke("v1_resolve_file_offer"');
  assert.ok(guardAt < resolveAt, "cancel returns before resolving");
});

test("direct and group chats expose the choose-path accept action", () => {
  for (const [name, src] of [
    ["direct", direct],
    ["group", group],
  ]) {
    assert.match(src, /async acceptOfferWithPath\(id: string\)/, `${name} has the action`);
    assert.match(src, /acceptIntoChosenFolder\(id, t\(["']/, `${name} uses the shared helper`);
    assert.match(
      src,
      /acceptIntoChosenFolder \} from ["']\.\/file_accept_path["']/,
      `${name} imports helper`,
    );
    assert.match(src, /qbird:offer-resolved/, `${name} syncs the banner`);
  }
});

test("every accept entry point goes through the folder picker", () => {
  assert.match(
    main,
    /'accept-file-offer'[^}]+direct\.acceptOfferWithPath\(/,
    "direct card accept asks for a path",
  );
  assert.match(
    main,
    /'accept-group-file-offer'[^}]+groupChat\.acceptOfferWithPath\(/,
    "group card accept asks for a path",
  );
  assert.match(
    banner,
    /action === "accept"[\s\S]*?acceptIntoChosenFolder\(id, t\("选择该文件的保存位置"\)\)/,
    "banner accept asks for a path",
  );
});

test("reject and remember paths stay unchanged", () => {
  assert.match(main, /'reject-file-offer'[^}]+direct\.resolveOffer\(action\.dataset\.id, false\)/);
  assert.match(main, /'accept-file-offer-remember'[^}]+resolveOffer\([^)]*remember: true/);
  assert.match(banner, /action === "reject"[\s\S]*?accept: false, dir: null/);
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
