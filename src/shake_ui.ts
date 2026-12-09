import { t } from "./i18n";

const CAPSULE_ID = "shake-capsule";
const DISPLAY_MS = 6000;

/// Transient capsule shown when a shake is received or sent. It never joins the
/// chat history: after a few seconds it disappears on its own. The "stop
/// receiving" shortcut calls back into the host so the setting stays in sync.
export class ShakeCapsule {
  private timer: number | null = null;
  private onDisable: () => void;

  constructor(onDisable: () => void) {
    this.onDisable = onDisable;
  }

  show(name: string, received: boolean): void {
    this.hide();
    const host = document.body;
    if (!host) return;
    const capsule = document.createElement("div");
    capsule.id = CAPSULE_ID;
    capsule.className = "shake-capsule";
    capsule.setAttribute("role", "status");

    const label = document.createElement("span");
    label.textContent = received ? `${name} ${t("chat.shakeReceived")}` : t("chat.shakeCapsule");
    capsule.append(label);

    if (received) {
      const stop = document.createElement("button");
      stop.type = "button";
      stop.className = "linkish";
      stop.textContent = t("chat.shakeDisable");
      stop.addEventListener("click", () => {
        this.onDisable();
        this.renderDisabled();
      });
      capsule.append(stop);
    }

    host.append(capsule);
    this.timer = window.setTimeout(() => this.hide(), DISPLAY_MS);
  }

  private renderDisabled(): void {
    const capsule = document.getElementById(CAPSULE_ID);
    if (!capsule) return;
    capsule.replaceChildren();
    const note = document.createElement("span");
    note.textContent = t("chat.shakeDisabled");
    capsule.append(note);
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.hide(), DISPLAY_MS);
  }

  hide(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    document.getElementById(CAPSULE_ID)?.remove();
  }
}
