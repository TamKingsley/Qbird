/// Shared helpers to run a preview plugin inside a locked-down frame.
/// The plugin gets only the file bytes it is previewing: no origin, no network,
/// no paths and no access to the settings or chat database.
import { convertFileSrc } from "@tauri-apps/api/core";
import { PluginSession } from "./plugin_session";

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export const PLUGIN_HANDSHAKE = "qbird:preview";

/// URL of one plugin entry file.
///
/// The entry is never shipped as `srcdoc`: a `srcdoc` document inherits the app
/// policy from `tauri.conf.json` (`default-src 'self'`), which strips the plugin's
/// inline script and leaves the frame on its placeholder forever. Served from its
/// own URL the frame gets its own policy container, so `PLUGIN_CSP` in the Rust
/// handler is the only policy in force.
export function pluginUrl(pluginId: string, entry: string): string {
  return convertFileSrc(`${pluginId}/${entry}`, "qbird-plugin");
}

export type PluginFaultCopy = {
  errorTitle: string;
  timeoutTitle: string;
  /// Receives the declared wait in seconds so the sentence can stay localized.
  timeoutDetail: (seconds: number) => string;
  retry: string;
  reveal: string;
  hint: string;
};

export type PluginFrameOptions = {
  url: string;
  bytes: Uint8Array;
  name: string;
  /// How long to wait for `qbird:ready` before treating the plugin as hung.
  timeoutMs: number;
  /// Re-runs the loader for this tab; the caller owns the reload.
  onRetry: () => void;
  fault: PluginFaultCopy;
};

export type PluginFrame = { element: HTMLElement; destroy: () => void };

function randomToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/// Builds a frame plus its fault panel.
///
/// The frame is sandboxed into an opaque origin, so the host cannot observe its
/// console or DOM. Everything the host knows about it comes from two messages,
/// each checked against the per-frame token and `event.source`. A frame that
/// never reports back is not left as a blank pane: after `timeoutMs` the panel
/// offers a retry, and "仍然显示" reveals whatever did render, so a plugin that
/// simply does not speak the handshake is not locked out of view.
export function createPluginFrame(options: PluginFrameOptions): PluginFrame {
  const host = document.createElement("div");
  host.className = "plugin-host";

  const frame = document.createElement("iframe");
  frame.className = "plugin-preview";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = options.name;
  frame.src = options.url;

  const panel = document.createElement("div");
  panel.className = "plugin-fault";
  panel.hidden = true;
  host.append(frame, panel);

  const session = new PluginSession(randomToken(), options.timeoutMs);
  let timer = 0;
  let destroyed = false;

  const paintPanel = (title: string, detail: string) => {
    panel.replaceChildren();
    const heading = document.createElement("strong");
    heading.textContent = title;
    panel.append(heading);
    if (detail) {
      const body = document.createElement("p");
      body.textContent = detail;
      panel.append(body);
    }
    const hint = document.createElement("small");
    hint.textContent = options.fault.hint;
    panel.append(hint);
    const actions = document.createElement("div");
    actions.className = "plugin-fault-actions";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "outline";
    retry.textContent = options.fault.retry;
    retry.addEventListener("click", () => options.onRetry());
    const reveal = document.createElement("button");
    reveal.type = "button";
    reveal.className = "linkish";
    reveal.textContent = options.fault.reveal;
    reveal.addEventListener("click", () => {
      panel.hidden = true;
    });
    actions.append(retry, reveal);
    panel.append(actions);
    panel.hidden = false;
  };

  const showFault = () => {
    if (destroyed) return;
    if (session.phase === "error") {
      paintPanel(options.fault.errorTitle, session.detail);
    } else if (session.phase === "timeout") {
      paintPanel(
        options.fault.timeoutTitle,
        options.fault.timeoutDetail(Math.round(options.timeoutMs / 1000)),
      );
    }
  };

  const onMessage = (event: MessageEvent) => {
    if (destroyed || event.source !== frame.contentWindow) return;
    const data = (event.data ?? null) as {
      type?: unknown;
      token?: unknown;
      message?: unknown;
    } | null;
    if (!data || typeof data !== "object") return;
    if (!session.accept(data, Date.now())) return;
    window.clearTimeout(timer);
    if (session.phase === "ready") panel.hidden = true;
    showFault();
  };
  window.addEventListener("message", onMessage);

  frame.addEventListener("load", () => {
    if (destroyed) return;
    session.start(Date.now());
    // A copy keeps the caller's buffer intact; the frame only ever sees this preview.
    const copy = options.bytes.slice();
    frame.contentWindow?.postMessage(
      { type: PLUGIN_HANDSHAKE, token: session.token, name: options.name, bytes: copy.buffer },
      "*",
    );
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (session.expire(Date.now())) showFault();
    }, options.timeoutMs + 100);
  });

  const destroy = () => {
    destroyed = true;
    window.clearTimeout(timer);
    window.removeEventListener("message", onMessage);
    // Dropping the document is what actually ends the plugin's timers.
    frame.src = "about:blank";
    host.remove();
  };

  return { element: host, destroy };
}
