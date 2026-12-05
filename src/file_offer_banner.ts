import { t } from "./i18n";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type PendingOffer = {
  message_id: string;
  peer: string;
  name: string;
  total: number;
  created_at: number;
  status: string;
  group_id: string | null;
};

/// Global, always-visible banner for file offers that are waiting on a local
/// yes/no. Lives outside #app so render() never destroys it; the sender's
/// retries must never make this banner flicker or multiply.
export class FileOfferBanner {
  private host: HTMLElement;
  private offers: PendingOffer[] = [];
  private dismissed = new Set<string>();

  constructor() {
    this.host = document.createElement("div");
    this.host.id = "file-offer-banner";
    this.host.className = "file-offer-banner";
    this.host.hidden = true;
    this.host.innerHTML = `
      <span class="file-offer-banner-dot" aria-hidden="true"></span>
      <button class="file-offer-banner-text" data-action="file-offer-review"></button>
      <button class="file-offer-banner-open" data-action="file-offer-first">${t("逐个处理")}</button>
      <button class="file-offer-banner-close" data-action="file-offer-dismiss" aria-label="${t("关闭")}">×</button>
    `;
    document.body.append(this.host);
    this.host.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        "button[data-action]",
      );
      if (!button) return;
      if (button.dataset.action === "file-offer-dismiss") {
        this.dismiss();
        return;
      }
      const offer = this.first();
      if (!offer) return;
      document.dispatchEvent(
        new CustomEvent<PendingOffer>("qbird:open-file-offer", { detail: offer }),
      );
    });
  }

  start(): void {
    if (!isTauri()) return;
    void this.refresh();
    void listen("qbird://notice", () => void this.refresh()).catch(() => undefined);
    // Sender retries reuse the same offer row; polling keeps the banner honest
    // when an offer is accepted from a different window.
    window.setInterval(() => void this.refresh(), 3000);
  }

  async refresh(): Promise<void> {
    if (!isTauri()) return;
    try {
      this.offers = (await invoke<PendingOffer[]>("v1_pending_file_offers")).filter(
        (offer) => !this.dismissed.has(offer.message_id),
      );
    } catch {
      return;
    }
    this.paint();
  }

  private paint(): void {
    const count = this.offers.length;
    this.host.hidden = count === 0;
    if (!count) return;
    const label = this.host.querySelector<HTMLElement>(".file-offer-banner-text");
    if (label) {
      label.textContent = `${count} ${t("个文件待接收")} · ${this.offers[0].name}`;
      label.title = this.offers.map((offer) => offer.name).join("\n");
    }
  }

  /// Returns the first offer so the caller can open the right conversation.
  first(): PendingOffer | null {
    return this.offers[0] ?? null;
  }

  remove(id: string): void {
    this.offers = this.offers.filter((offer) => offer.message_id !== id);
    this.paint();
  }

  dismiss(): void {
    for (const offer of this.offers) this.dismissed.add(offer.message_id);
    this.offers = [];
    this.paint();
  }
}
