//! WeChat-style voice composer: a single panel that walks through three stages
//! inside the direct-chat composer:
//!
//!   idle -> recording (red pulse, timer, live level meter, Cancel / Done)
//!        -> review  (preview playback, Re-record / Cancel / Send)
//!        -> idle
//!
//! Keeping the whole flow in one place avoids the old failure mode where a
//! mic error left the toolbar showing "recording" with no way to get out.

import { t } from "./i18n";
import {
  probeVoiceDevice,
  VoiceRecorder,
  type VoiceFailure,
  type VoiceRecording,
} from "./voice_recorder";

export type VoicePanelHooks = {
  send: (clip: VoiceRecording) => Promise<void>;
  /** Non-fatal hint line under the composer. */
  status: (message: string) => void;
};

const METER_BARS = 22;

/** mm:ss for clips, so it reads like the live timer instead of a bare "4s". */
function formatClipTime(durationMs: number): string {
  const total = Math.max(1, Math.round(durationMs / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

type Stage = "idle" | "recording" | "review";

export class VoicePanel {
  private stage: Stage = "idle";
  private clip: VoiceRecording | null = null;
  private preview: HTMLAudioElement | null = null;
  private previewUrl: string | null = null;
  private previewPlaying = false;
  private escHandler: ((event: KeyboardEvent) => void) | null = null;
  private readonly panel: HTMLElement;
  private readonly recorder: VoiceRecorder;

  constructor(
    private readonly root: HTMLElement,
    private readonly hooks: VoicePanelHooks,
  ) {
    this.panel = document.createElement("div");
    this.panel.className = "voice-panel";
    this.panel.hidden = true;
    this.recorder = new VoiceRecorder({
      tick: (elapsedMs) => this.paintTimer(elapsedMs),
      level: (value) => this.paintLevel(value),
      ready: (clip) => this.enterReview(clip),
      failed: (reason) => this.handleFailure(reason),
    });
    this.escHandler = (event: KeyboardEvent) => {
      if (this.stage !== "review" || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      this.discard();
    };
    window.addEventListener("keydown", this.escHandler, true);
  }

  get busy(): boolean {
    return this.stage !== "idle";
  }

  /** Mic button entry point: only starts a take; finishing uses panel buttons. */
  async toggle(): Promise<void> {
    if (this.stage !== "idle") return;
    const probe = await probeVoiceDevice();
    if (probe) {
      this.showDeviceDialog(probe);
      return;
    }
    this.stage = "recording";
    if (!this.renderRecording()) return;
    await this.recorder.start();
  }

  cancel(): void {
    if (this.stage === "recording") this.recorder.cancel();
    else if (this.stage === "review") this.discard();
  }

  /** Conversation switch / teardown: no callbacks, no lingering audio. */
  dispose(): void {
    this.recorder.dispose();
    this.stopPreview();
    this.clip = null;
    this.stage = "idle";
    this.panel.hidden = true;
    this.panel.innerHTML = "";
  }

  private reset(): void {
    this.stopPreview();
    this.clip = null;
    this.stage = "idle";
    this.panel.hidden = true;
    this.panel.innerHTML = "";
    this.hooks.status("");
  }

  private handleFailure(reason: VoiceFailure): void {
    if (reason === "cancelled") {
      this.reset();
      return;
    }
    if (reason === "empty") {
      this.reset();
      this.hooks.status(t("voice.tooShort"));
      return;
    }
    this.reset();
    this.showDeviceDialog(reason);
  }

  // ---- stage rendering -------------------------------------------------

  /** The workspace DOM is rebuilt on navigation: always attach to the live composer. */
  private attach(): boolean {
    const compose = this.root.querySelector<HTMLElement>(".chat-compose");
    if (!compose) {
      // Navigated away mid-take: drop it instead of leaving an invisible recorder.
      this.recorder.cancel();
      this.reset();
      return false;
    }
    if (this.panel.parentElement !== compose) compose.append(this.panel);
    return true;
  }

  private renderRecording(): boolean {
    if (!this.attach()) return false;
    this.panel.hidden = false;
    this.panel.className = "voice-panel is-recording";
    this.panel.innerHTML = `
      <div class="voice-rec-row">
        <span class="voice-rec-dot" aria-hidden="true"></span>
        <span class="voice-rec-time" id="voice-rec-time">00:00</span>
        <div class="voice-meter" aria-hidden="true">${"<i></i>".repeat(METER_BARS)}</div>
        <span class="voice-rec-hint">${t("voice.hint.recording")}</span>
        <div class="voice-review-actions">
          <button type="button" class="voice-text-btn" data-voice="cancel">${t("voice.action.cancel")}</button>
          <button type="button" class="voice-rec-done" data-voice="done">${t("voice.action.finish")}</button>
        </div>
      </div>`;
    this.panel.querySelector<HTMLButtonElement>('[data-voice="cancel"]')!.onclick = () =>
      this.recorder.cancel();
    this.panel.querySelector<HTMLButtonElement>('[data-voice="done"]')!.onclick = () => {
      void this.recorder.stop();
    };
    return true;
  }

  private paintTimer(elapsedMs: number): void {
    const total = Math.floor(elapsedMs / 1000);
    const node = this.panel.querySelector<HTMLElement>("#voice-rec-time");
    if (node) {
      node.textContent = `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
    }
  }

  private paintLevel(value: number): void {
    const bars = this.panel.querySelectorAll<HTMLElement>(".voice-meter i");
    if (!bars.length) return;
    bars.forEach((bar, index) => {
      const wave = 0.55 + 0.45 * Math.sin((index / bars.length) * Math.PI * 2);
      const height = Math.max(8, Math.min(100, value * wave * 190));
      bar.style.height = `${height}%`;
    });
  }

  private enterReview(clip: VoiceRecording): void {
    this.clip = clip;
    this.stage = "review";
    if (!this.attach()) return;
    this.panel.hidden = false;
    this.panel.className = "voice-panel is-review";
    this.panel.innerHTML = `
      <div class="voice-review-row">
        <button type="button" class="voice-review-play" data-voice="preview" aria-label="${t("voice.action.play")}">▶</button>
        <div class="voice-review-wave" aria-hidden="true">${this.waveBars(clip.durationMs)}</div>
        <span class="voice-review-time">${formatClipTime(clip.durationMs)}</span>
        <div class="voice-review-actions">
          <button type="button" class="voice-text-btn" data-voice="redo">${t("voice.action.retry")}</button>
          <button type="button" class="voice-text-btn" data-voice="cancel">${t("voice.action.cancel")}</button>
          <button type="button" class="voice-review-send" data-voice="send">${t("voice.action.send")}</button>
        </div>
      </div>`;
    this.panel.querySelector<HTMLButtonElement>('[data-voice="preview"]')!.onclick = () => {
      void this.togglePreview();
    };
    this.panel.querySelector<HTMLButtonElement>('[data-voice="redo"]')!.onclick = () => {
      this.discard();
      void this.toggle();
    };
    this.panel.querySelector<HTMLButtonElement>('[data-voice="cancel"]')!.onclick = () =>
      this.discard();
    this.panel.querySelector<HTMLButtonElement>('[data-voice="send"]')!.onclick = () => {
      void this.send();
    };
  }

  private waveBars(durationMs: number): string {
    let seed = durationMs >>> 0;
    let html = "";
    for (let i = 0; i < 26; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      html += `<i style="height:${22 + (seed % 66)}%"></i>`;
    }
    return html;
  }

  private discard(): void {
    this.reset();
  }

  private async send(): Promise<void> {
    const clip = this.clip;
    if (!clip) return;
    const button = this.panel.querySelector<HTMLButtonElement>('[data-voice="send"]');
    if (button) button.disabled = true;
    try {
      await this.hooks.send(clip);
      this.reset();
    } catch {
      if (button) button.disabled = false;
      this.hooks.status(t("voice.sendFailed"));
    }
  }

  // ---- preview playback ------------------------------------------------

  private async togglePreview(): Promise<void> {
    if (this.previewPlaying) {
      this.stopPreview();
      return;
    }
    if (!this.clip) return;
    if (!this.previewUrl) {
      const bytes = this.clip.bytes;
      const buffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buffer).set(bytes);
      this.previewUrl = URL.createObjectURL(new Blob([buffer], { type: "audio/webm" }));
      this.preview = new Audio(this.previewUrl);
      this.preview.addEventListener("ended", () => this.stopPreview());
    }
    try {
      await this.preview!.play();
      this.previewPlaying = true;
      this.paintPreviewButton();
    } catch {
      this.hooks.status(t("voice.previewFailed"));
    }
  }

  private stopPreview(): void {
    this.preview?.pause();
    if (this.preview) this.preview.currentTime = 0;
    this.previewPlaying = false;
    this.paintPreviewButton();
    if (this.previewUrl) {
      URL.revokeObjectURL(this.previewUrl);
      this.previewUrl = null;
      this.preview = null;
    }
  }

  private paintPreviewButton(): void {
    const button = this.panel.querySelector<HTMLButtonElement>('[data-voice="preview"]');
    if (button) {
      button.textContent = this.previewPlaying ? "⏸" : "▶";
      button.setAttribute(
        "aria-label",
        this.previewPlaying ? t("voice.pause") : t("voice.action.play"),
      );
    }
  }

  // ---- device diagnostics ---------------------------------------------

  private showDeviceDialog(reason: VoiceFailure): void {
    const copy = this.failureCopy(reason);
    const backdrop = document.createElement("div");
    backdrop.className = "close-dialog-backdrop";
    backdrop.innerHTML = `
      <section class="close-dialog voice-mic-dialog" role="alertdialog" aria-modal="true" aria-labelledby="voice-mic-title">
        <h2 id="voice-mic-title">${copy.title}</h2>
        <p class="voice-mic-desc">${copy.body}</p>
        <ol class="voice-mic-steps">
          <li>${t("voice.step.device")}</li>
          <li>${t("voice.step.privacy")}</li>
          <li>${t("voice.step.input")}</li>
          <li>${t("voice.step.apps")}</li>
        </ol>
        <div class="close-dialog-actions">
          <button type="button" class="outline" data-voice-probe>${t("voice.action.retry")}</button>
          <button type="button" class="voice-dialog-primary" data-voice-close>${t("voice.action.gotIt")}</button>
        </div>
      </section>`;
    document.body.append(backdrop);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    const close = () => {
      document.removeEventListener("qbird:lock", onLock);
      window.removeEventListener("keydown", onKey, true);
      backdrop.remove();
    };
    const onLock = () => close();
    document.addEventListener("qbird:lock", onLock);
    window.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) close();
    });
    backdrop.querySelector<HTMLButtonElement>("[data-voice-close]")!.onclick = close;
    backdrop.querySelector<HTMLButtonElement>("[data-voice-probe]")!.onclick = () => {
      close();
      void this.toggle();
    };
  }

  private failureCopy(reason: VoiceFailure): { title: string; body: string } {
    switch (reason) {
      case "permission":
        return { title: t("voice.dialog.permissionTitle"), body: t("voice.dialog.permissionBody") };
      case "no-device":
        return { title: t("voice.dialog.noDeviceTitle"), body: t("voice.dialog.noDeviceBody") };
      case "busy":
        return { title: t("voice.dialog.busyTitle"), body: t("voice.dialog.busyBody") };
      case "unsupported":
        return {
          title: t("voice.dialog.unsupportedTitle"),
          body: t("voice.dialog.unsupportedBody"),
        };
      default:
        return { title: t("voice.dialog.errorTitle"), body: t("voice.dialog.errorBody") };
    }
  }
}
