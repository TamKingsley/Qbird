/// The host side of one plugin handshake, kept free of DOM so it can be tested.
///
/// A plugin frame is only trusted once it echoes back the token it was handed
/// along with its bytes. Until then the frame is "waiting"; if the deadline
/// passes without a `qbird:ready` the workspace shows a "no response" panel
/// instead of leaving an empty pane, which is what a hung plugin looks like.
export type PluginPhase = "waiting" | "ready" | "error" | "timeout";

export type PluginSignal = {
  type?: unknown;
  token?: unknown;
  message?: unknown;
};

export const READY = "qbird:ready";
export const ERROR = "qbird:error";

export class PluginSession {
  readonly token: string;
  readonly timeoutMs: number;
  phase: PluginPhase = "waiting";
  detail = "";
  private deadline: number | null = null;

  // Written out rather than using a parameter property: node's strip-only
  // TypeScript mode cannot erase that syntax, and the tests import this module
  // straight from source.
  constructor(token: string, timeoutMs: number) {
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  /// Starts the watchdog. Called from the frame's `load` event, because before
  /// that there is nothing to wait for.
  start(now: number): void {
    if (this.phase !== "waiting") return;
    this.deadline = now + this.timeoutMs;
  }

  /// Folds one message. Returns true only on a real transition, so the caller
  /// re-renders once per state change rather than once per message.
  ///
  /// The token is the only thing that distinguishes this frame's report from any
  /// other frame's, and the type is checked against a fixed set: anything else
  /// is ignored without touching the state.
  accept(signal: PluginSignal, now: number): boolean {
    if (typeof signal.type !== "string" || signal.token !== this.token) return false;
    if (this.phase === "timeout") return false;
    if (signal.type === READY) {
      if (this.phase === "ready") return false;
      this.phase = "ready";
      this.deadline = null;
      return true;
    }
    if (signal.type === ERROR) {
      if (this.phase === "error") return false;
      this.phase = "error";
      this.detail = typeof signal.message === "string" ? signal.message.slice(0, 400) : "";
      this.deadline = null;
      return true;
    }
    return false;
  }

  /// Flips to `timeout` once the deadline has passed. Safe to call repeatedly.
  expire(now: number): boolean {
    if (this.phase !== "waiting" || this.deadline === null || now < this.deadline) return false;
    this.phase = "timeout";
    this.deadline = null;
    return true;
  }
}
