import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const directChat = read("../src/direct_chat.ts");
const uiIcons = read("../src/ui_icons.ts");
const main = read("../src/main.ts");
const recorder = read("../src/voice_recorder.ts");
const panel = read("../src/voice_panel.ts");
const bubble = read("../src/voice_bubble.ts");
const appState = read("../src-tauri/src/app_state.rs");
const transport = read("../src-tauri/src/chat_transport.rs");
const voiceRs = read("../src-tauri/src/voice.rs");
const i18n = read("../src/i18n.ts");
const libRs = read("../src-tauri/src/lib.rs");

test("voice button is direct-only and enabled", () => {
  assert.ok(uiIcons.includes('data-action="${sendAction}-voice"'));
  assert.ok(uiIcons.includes("voice = false"));
  // Direct view opts in; group/self views leave the default false.
  assert.ok(
    directChat.includes(
      'composerTools("direct", t("Enter 发送 · Shift+Enter 换行"), true, true, true)',
    ),
  );
  assert.ok(!uiIcons.includes("voice = true"));
});

test("recording uses real device detection and classified failures", () => {
  assert.ok(recorder.includes("async start()"));
  assert.ok(recorder.includes("async stop()"));
  assert.ok(recorder.includes('event.key !== "Escape"'));
  assert.ok(recorder.includes("getUserMedia({ audio: true })"));
  assert.ok(recorder.includes("MAX_MS = 60_000"));
  assert.ok(recorder.includes("export async function probeVoiceDevice()"));
  assert.ok(recorder.includes("enumerateDevices()"));
  assert.ok(recorder.includes('name: "microphone" as PermissionName'));
  for (const failure of ['"permission"', '"no-device"', '"busy"', '"unsupported"']) {
    assert.ok(recorder.includes(failure), `missing failure class ${failure}`);
  }
  assert.match(recorder, /pickMimeType\(\)[\s\S]*audio\/webm;codecs=opus/);
});

test("voice panel is a real three-stage flow with working cancel", () => {
  assert.ok(panel.includes('type Stage = "idle" | "recording" | "review"'));
  assert.ok(panel.includes('data-voice="cancel"'));
  assert.ok(panel.includes('data-voice="done"'));
  assert.ok(panel.includes('data-voice="preview"'));
  assert.ok(panel.includes('data-voice="redo"'));
  assert.ok(panel.includes('data-voice="send"'));
  // Cancel is wired to a real button handler, not just status text.
  assert.match(panel, /data-voice="cancel"\]'\)!\.onclick/);
  assert.ok(panel.includes("this.recorder.cancel()"));
  assert.ok(panel.includes("void this.toggle()"));
  assert.ok(panel.includes("showDeviceDialog("));
  assert.ok(panel.includes("probeVoiceDevice()"));
  // The panel follows the live composer DOM across page re-renders.
  assert.ok(panel.includes('querySelector<HTMLElement>(".chat-compose")'));
});

test("direct chat wires the panel, cancel on clear, and click binding", () => {
  assert.ok(directChat.includes("async toggleVoice()"));
  assert.ok(directChat.includes("cancelVoice()"));
  assert.ok(directChat.includes("this.voicePanel.dispose()"));
  assert.ok(directChat.includes("private async queueVoice("));
  assert.ok(directChat.includes("disposeVoicePlayers()"));
  assert.ok(!directChat.includes("this.recorder"));
  assert.ok(main.includes("action?.dataset.action === 'direct-voice'"));
});

test("voice player supports play/pause and draggable seek", () => {
  assert.ok(bubble.includes("pointerdown"));
  assert.ok(bubble.includes("pointermove"));
  assert.ok(bubble.includes("this.audio.currentTime = ratio"));
  assert.ok(bubble.includes('class="voice-play"'));
  assert.ok(bubble.includes("this.audio.pause()"));
  assert.ok(bubble.includes("URL.createObjectURL"));
  // Only one clip plays at a time.
  assert.ok(bubble.includes("current.pause()"));
});

test("voice name marker is bounded and recognized only for valid durations", () => {
  assert.ok(voiceRs.includes('const PREFIX: &str = "voice-"'));
  assert.ok(voiceRs.includes('const SUFFIX: &str = "ms.webm"'));
  assert.ok(voiceRs.includes("MAX_VOICE_MS: u64 = 60_000"));
  assert.ok(bubble.includes("/^voice-(\\d+)ms\\.webm$/i"));
});

test("backend queues voice bytes and reads them back with bounds", () => {
  assert.ok(appState.includes("pub async fn v1_queue_voice"));
  assert.ok(appState.includes("pub fn v1_voice_bytes"));
  assert.ok(appState.includes("0x1a, 0x45, 0xdf, 0xa3"));
  assert.ok(voiceRs.includes("MAX_VOICE_BYTES: u64 = 8 * 1024 * 1024"));
  assert.ok(libRs.includes("app_state::v1_queue_voice"));
  assert.ok(libRs.includes("app_state::v1_voice_bytes"));
});

test("voice files bypass the file-accept prompt in every mode", () => {
  assert.match(
    transport,
    /let is_voice = crate::voice::is_voice\(&name\) && size <= crate::voice::MAX_VOICE_BYTES/,
  );
  assert.match(transport, /let skip_prompt = is_voice \|\|/);
});

test("voice bubble never opens the file viewer", () => {
  assert.match(
    directChat,
    /message\.kind === "file" && voiceDuration\(message\.file_name\) !== null/,
  );
  assert.ok(directChat.includes("voice-bubble"));
  assert.ok(directChat.includes("mountVoicePlayer"));
  assert.ok(!/voice-bubble[\s\S]{0,900}activateFile/.test(directChat));
});

test("voice bubble has a recall-aware context menu", () => {
  assert.match(
    directChat,
    /bubble\.addEventListener\("contextmenu", \(event\) => this\.voiceMenu\(event, message\)\)/,
  );
  assert.ok(directChat.includes("private voiceMenu(event: MouseEvent, message: DirectMessage)"));
  assert.ok(directChat.includes("...recallItems(message.sender !== this.peer"));
  assert.ok(directChat.includes("void this.recall(message)"));
  // Voice menu must not offer the unrelated file-app actions.
  const menu = directChat.slice(
    directChat.indexOf("private voiceMenu("),
    directChat.indexOf("private fileMenu("),
  );
  assert.ok(!menu.includes("用默认程序打开"));
  assert.ok(!menu.includes("openWithSystem"));
});

test("review actions use a clear primary/secondary hierarchy", () => {
  assert.ok(panel.includes('class="voice-text-btn" data-voice="redo"'));
  assert.ok(panel.includes('class="voice-text-btn" data-voice="cancel"'));
  assert.ok(panel.includes('class="voice-review-send" data-voice="send"'));
  assert.ok(panel.includes('class="voice-review-actions"'));
  assert.ok(panel.includes("function formatClipTime("));
  assert.ok(!panel.includes(">${seconds}s<"));
});

test("voice copy exists in all three languages", () => {
  for (const key of [
    "tool.voice",
    "voice.micDenied",
    "voice.hint.recording",
    "voice.action.cancel",
    "voice.action.finish",
    "voice.action.retry",
    "voice.action.send",
    "voice.dialog.permissionTitle",
    "voice.dialog.noDeviceTitle",
    "voice.dialog.busyTitle",
    "voice.step.privacy",
    "voice.play",
    "voice.pause",
    "voice.seek",
  ]) {
    const line = i18n.split("\n").find((row) => row.includes(`'${key}'`));
    assert.ok(line, `missing i18n key ${key}`);
    assert.match(line, /zh:/);
    assert.match(line, /tw:/);
    assert.match(line, /en:/);
  }
});
