//! PC-style voice recording with a three-stage flow:
//!   idle -> recording (live timer + level meter) -> review (preview/send/discard).
//!
//! The recorder itself only owns the MediaRecorder lifecycle and reports
//! classified failures; all UI lives in voice_panel.ts. Esc is handled here so
//! it works no matter which part of the panel currently has focus.

const MAX_MS = 60_000;

export type VoiceRecording = {
  bytes: Uint8Array;
  durationMs: number;
};

export type VoiceFailure =
  "unsupported" | "no-device" | "permission" | "busy" | "empty" | "cancelled" | "error";

export type VoiceRecorderHooks = {
  /** Elapsed milliseconds while recording, on a 100ms cadence. */
  tick: (elapsedMs: number) => void;
  /** Normalised input level (0..1) for the live meter. */
  level: (value: number) => void;
  /** Recording finished successfully. */
  ready: (clip: VoiceRecording) => void;
  /** Recording aborted; the panel decides what to show. */
  failed: (reason: VoiceFailure) => void;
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

/** Classify a getUserMedia rejection into an actionable message key. */
function classifyMediaError(error: unknown): VoiceFailure {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") return "permission";
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return "no-device";
  if (name === "NotReadableError" || name === "TrackStartError") return "busy";
  return "error";
}

/**
 * Pre-flight probe used when the mic button is first painted. It never requests
 * the stream itself; enumerateDevices only lists hardware, so a `<null>` result
 * means "looks fine, try when the user clicks". Permission state is read via
 * the Permissions API when available, which is what lets us grey the button out
 * for a known-denied state instead of failing inside the click handler.
 */
export async function probeVoiceDevice(): Promise<VoiceFailure | null> {
  if (!voiceSupported()) return "unsupported";
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    // WebView2/Chromium report an empty list before permission is granted, so
    // only treat a non-empty list with no audio input as a real "no device".
    if (devices.length > 0 && !devices.some((device) => device.kind === "audioinput")) {
      return "no-device";
    }
  } catch {
    /* Let the live getUserMedia probe classify a real failure instead. */
  }
  try {
    const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
    if (status.state === "denied") return "permission";
  } catch {
    /* Permissions API is optional; fall through to the live probe. */
  }
  return null;
}

export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private timer: number | null = null;
  private meter: number | null = null;
  private audioContext: AudioContext | null = null;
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
      this.hooks.failed("unsupported");
      return;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      this.hooks.failed(classifyMediaError(error));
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
      this.startMeter();
      this.escHandler = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        this.cancel();
      };
      window.addEventListener("keydown", this.escHandler, true);
      this.hooks.tick(0);
      this.timer = window.setInterval(() => {
        const elapsed = Date.now() - this.startedAt;
        this.hooks.tick(elapsed);
        if (elapsed >= MAX_MS) void this.stop();
      }, 100);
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
      this.hooks.failed("empty");
      return;
    }
    const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!bytes.length) {
      this.hooks.failed("empty");
      return;
    }
    this.hooks.ready({ bytes, durationMs });
  }

  /** Discard the current take and notify the panel so its UI can reset. */
  cancel(): void {
    if (!this.recorder) return;
    this.abort("cancelled");
  }

  /** Tear down without any callback (used on conversation switch). */
  dispose(): void {
    if (!this.recorder) {
      this.release();
      return;
    }
    this.abort(null);
  }

  private startMeter(): void {
    if (!this.stream) return;
    try {
      const context = new AudioContext();
      const source = context.createMediaStreamSource(this.stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      this.audioContext = context;
      const buffer = new Uint8Array(analyser.fftSize);
      const sample = () => {
        analyser.getByteTimeDomainData(buffer);
        let sum = 0;
        for (const value of buffer) {
          const centred = (value - 128) / 128;
          sum += centred * centred;
        }
        this.hooks.level(Math.min(1, Math.sqrt(sum / buffer.length) * 3));
        this.meter = window.requestAnimationFrame(sample);
      };
      this.meter = window.requestAnimationFrame(sample);
    } catch {
      /* Level metering is cosmetic; recording still works without it. */
    }
  }

  private abort(reason: VoiceFailure | null): void {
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
    if (reason) this.hooks.failed(reason);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.meter !== null) {
      window.cancelAnimationFrame(this.meter);
      this.meter = null;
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
    void this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
  }
}
