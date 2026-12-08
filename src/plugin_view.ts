/// Shared helpers to run a preview plugin inside a locked-down frame.
/// The plugin gets only the file bytes it is previewing: no origin, no network,
/// no paths and no access to the settings or chat database.
import { convertFileSrc } from "@tauri-apps/api/core";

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

export function createPluginFrame(url: string, bytes: Uint8Array, name: string): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.className = "plugin-preview";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.src = url;
  // A copy keeps the caller's buffer intact; the frame only ever sees this preview.
  const copy = bytes.slice();
  frame.addEventListener("load", () => {
    frame.contentWindow?.postMessage({ type: PLUGIN_HANDSHAKE, name, bytes: copy.buffer }, "*");
  });
  return frame;
}
