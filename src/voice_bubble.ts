//! Inline voice-message player. One clip plays at a time; starting a new one
//! pauses the previous. The waveform is a seek bar: drag or click to jump, so
//! listeners can replay a section without starting over.
//!
//! Audio bytes come from `v1_voice_bytes` as a number[] and are turned into an
//! in-memory object URL. URLs are revoked when the player is replaced.

import { invoke, isTauri } from "@tauri-apps/api/core";
import { t } from "./i18n";

/** Parse the duration a sender encoded in the reserved file name. */
export function voiceDuration(fileName: string | null): number | null {
  if (!fileName) return null;
  const match = /^voice-(\d+)ms\.webm$/i.exec(fileName);
  if (!match) return null;
  const ms = Number(match[1]);
  return ms > 0 && ms <= 60_000 ? ms : null;
}

export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

let current: VoicePlayer | null = null;

class VoicePlayer {
  private audio: HTMLAudioElement;
  private url: string | null = null;
  private playing = false;
  private dragging = false;

  constructor(
    private root: HTMLElement,
    private messageId: string,
    durationMs: number,
  ) {
    this.audio = new Audio();
    this.audio.preload = "metadata";
    this.root.innerHTML = `
      <button type="button" class="voice-play" aria-label="${t("voice.play")}">▶</button>
      <div class="voice-track" role="slider" tabindex="0" aria-label="${t("voice.seek")}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div class="voice-wave">${this.bars()}</div>
        <div class="voice-progress"></div>
        <div class="voice-knob"></div>
      </div>
      <span class="voice-time">${formatDuration(durationMs)}</span>`;
    this.audio.addEventListener("timeupdate", () => this.paint());
    this.audio.addEventListener("ended", () => this.setPlaying(false));
    this.audio.addEventListener("error", () => {
      this.root.classList.add("voice-unavailable");
      this.setPlaying(false);
    });
    this.root
      .querySelector<HTMLButtonElement>(".voice-play")!
      .addEventListener("click", (event) => {
        event.stopPropagation();
        void this.toggle();
      });
    this.bindSeek(this.root.querySelector<HTMLElement>(".voice-track")!);
  }

  /** Deterministic pseudo-waveform from the message id: stable across redraws. */
  private bars(): string {
    let seed = 0;
    for (const ch of this.messageId) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    let html = "";
    for (let i = 0; i < 32; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const height = 24 + (seed % 68);
      html += `<i style="height:${height}%"></i>`;
    }
    return html;
  }

  private bindSeek(track: HTMLElement): void {
    const seek = (clientX: number) => {
      const rect = track.getBoundingClientRect();
      if (!rect.width || !Number.isFinite(this.audio.duration)) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      this.audio.currentTime = ratio * this.audio.duration;
      this.paint();
    };
    track.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      this.dragging = true;
      track.setPointerCapture(event.pointerId);
      seek(event.clientX);
    });
    track.addEventListener("pointermove", (event) => {
      if (this.dragging) seek(event.clientX);
    });
    const end = () => {
      this.dragging = false;
    };
    track.addEventListener("pointerup", end);
    track.addEventListener("pointercancel", end);
    track.addEventListener("keydown", (event) => {
      if (!Number.isFinite(this.audio.duration)) return;
      if (event.key === "ArrowRight")
        this.audio.currentTime = Math.min(this.audio.duration, this.audio.currentTime + 3);
      else if (event.key === "ArrowLeft")
        this.audio.currentTime = Math.max(0, this.audio.currentTime - 3);
      else return;
      event.preventDefault();
      this.paint();
    });
  }

  private paint(): void {
    const duration = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
    const ratio = duration > 0 ? this.audio.currentTime / duration : 0;
    this.root.style.setProperty("--voice-ratio", String(ratio));
    const track = this.root.querySelector<HTMLElement>(".voice-track");
    track?.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    const time = this.root.querySelector<HTMLElement>(".voice-time");
    if (time) time.textContent = formatDuration(this.audio.currentTime * 1000 || 0);
  }

  private setPlaying(playing: boolean): void {
    this.playing = playing;
    const button = this.root.querySelector<HTMLButtonElement>(".voice-play");
    if (button) {
      button.textContent = playing ? "⏸" : "▶";
      button.setAttribute("aria-label", playing ? t("voice.pause") : t("voice.play"));
    }
    this.root.classList.toggle("is-playing", playing);
  }

  private async ensureUrl(): Promise<boolean> {
    if (this.url) return true;
    if (!isTauri()) return false;
    try {
      const bytes = await invoke<number[]>("v1_voice_bytes", { messageId: this.messageId });
      if (!bytes?.length) return false;
      this.url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "audio/webm" }));
      this.audio.src = this.url;
      return true;
    } catch {
      return false;
    }
  }

  async toggle(): Promise<void> {
    if (this.playing) {
      this.audio.pause();
      this.setPlaying(false);
      return;
    }
    if (current && current !== this) current.pause();
    current = this;
    if (!(await this.ensureUrl())) {
      this.root.classList.add("voice-unavailable");
      return;
    }
    try {
      await this.audio.play();
      this.setPlaying(true);
    } catch {
      this.setPlaying(false);
    }
  }

  pause(): void {
    if (!this.playing) return;
    this.audio.pause();
    this.setPlaying(false);
  }

  /** Called on conversation switch / redraw so object URLs do not leak. */
  dispose(): void {
    if (current === this) current = null;
    this.pause();
    if (this.url) {
      URL.revokeObjectURL(this.url);
      this.url = null;
    }
  }
}

const players = new WeakMap<HTMLElement, VoicePlayer>();

/** Mount a player into a prepared voice bubble host. Safe to call repeatedly. */
export function mountVoicePlayer(host: HTMLElement, messageId: string, durationMs: number): void {
  players.get(host)?.dispose();
  const player = new VoicePlayer(host, messageId, durationMs);
  players.set(host, player);
}

export function disposeVoicePlayers(): void {
  current?.dispose();
  current = null;
}
