//! PC-style voice recording: one click starts, the next click stops and sends.
//! No press-and-hold gesture — that is a phone convention and does not work well
//! with a mouse. Esc or an explicit cancel button discards the take.
//!
//! The blob is kept in memory until send; nothing is written to disk here. The
//! Rust side persists it under a reserved file name and reuses the file channel.

const MAX_MS = 60_000;

export type VoiceRecording = {
  bytes: Uint8Array;
  durationMs: number;
};

export type VoiceRecorderHooks = {
  /** Fired on each second while recording, with elapsed whole seconds. */
  tick: (seconds: number) => void;
  /** Fired when the clip is ready to queue. */
  ready: (clip: VoiceRecording) => void;
  /** Fired when recording stops without a clip (cancel / empty / error). */
  cancelled: (reason: "cancel" | "empty" | "error") => void;
};

function pickMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return null;
}

export function voiceSupported(): boolean {
  return (
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    pickMimeType() !== null
  );
}

export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private timer: number | null = null;
  private stopping = false;
  private escHandler: ((event: KeyboardEvent) => void) | null = null;

  constructor(private hooks: VoiceRecorderHooks) {}

  get active(): boolean {
    return this.recorder !== null && this.recorder.state === "recording";
  }

  async start(): Promise<void> {
    if (this.active || this.stopping) return;
    const mime = pickMimeType();
    if (!mime) {
      this.hooks.cancelled("error");
      return;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      this.hooks.cancelled("error");
      return;
    }
    try {
      this.recorder = new MediaRecorder(this.stream, { mimeType: mime });
      this.chunks = [];
      this.stopping = false;
      this.recorder.ondataavailable = (event) => {
        if (event.data.size > 0) this.chunks.push(event.data);
      };
      this.recorder.onerror = () => this.abort("error");
      this.startedAt = Date.now();
      this.recorder.start(250);
      this.escHandler = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        this.cancel();
      };
      window.addEventListener("keydown", this.escHandler, true);
      this.hooks.tick(0);
      this.timer = window.setInterval(() => {
        const elapsed = Date.now() - this.startedAt;
        this.hooks.tick(Math.floor(elapsed / 1000));
        if (elapsed >= MAX_MS) void this.stop();
      }, 250);
    } catch {
      this.abort("error");
    }
  }

  /** Stop and hand the clip to the caller. Safe to call twice. */
  async stop(): Promise<void> {
    if (!this.recorder || this.stopping) return;
    this.stopping = true;
    this.clearTimer();
    const recorder = this.recorder;
    const durationMs = Math.min(MAX_MS, Math.max(1, Date.now() - this.startedAt));
    await new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      if (recorder.state === "recording") recorder.stop();
      else resolve();
    });
    const chunks = this.chunks;
    this.release();
    if (!chunks.length) {
      this.hooks.cancelled("empty");
      return;
    }
    const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!bytes.length) {
      this.hooks.cancelled("empty");
      return;
    }
    this.hooks.ready({ bytes, durationMs });
  }

  /** Discard the current take. */
  cancel(): void {
    if (!this.recorder) return;
    this.abort("cancel");
  }

  private abort(reason: "cancel" | "error"): void {
    this.stopping = true;
    this.clearTimer();
    const recorder = this.recorder;
    if (recorder) {
      recorder.onstop = null;
      if (recorder.state === "recording") {
        try {
          recorder.stop();
        } catch {
          /* ignore */
        }
      }
    }
    this.release();
    this.hooks.cancelled(reason);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private release(): void {
    this.clearTimer();
    if (this.escHandler) {
      window.removeEventListener("keydown", this.escHandler, true);
      this.escHandler = null;
    }
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
  }
}
