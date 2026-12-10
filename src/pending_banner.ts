/// One banner for everything that needs the user: pending file offers, unread
/// conversations and mentions in the open conversation.
///
/// It stays collapsed to a single summary line by default and only expands when
/// the user asks. It is anchored under the chat header by measuring that header,
/// so it never covers the conversation title.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { t } from "./i18n";
import { acceptIntoChosenFolder } from "./file_accept_path";
import { mentionStorageKey, parseViewedMentions } from "./mention_banner_state";

export type PendingOffer = {
  message_id: string;
  peer: string;
  group_id: string | null;
  name: string;
  total: number;
  created_at: number;
};

type Conversation = { id: string; kind: string; last_body: string; unread: number };

type UnreadRow = { id: string; kind: string; body: string; unread: number };

// Dismissal keys: a new unread count or a new mention id makes the row pending again.
const unreadKey = (item: { id: string; kind: string; unread: number }): string =>
  `unread:${item.kind}:${item.id}:${item.unread}`;
const mentionKey = (id: string): string => `mention:${id}`;

export class PendingBanner {
  private host: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private summary: HTMLElement | null = null;
  private toggle: HTMLElement | null = null;
  private offers: PendingOffer[] = [];
  private unread: UnreadRow[] = [];
  private mentionIds: string[] = [];
  private expanded = false;
  private dismissed = new Set<string>();
  private disposed = false;

  start(): void {
    if (!isTauri() || this.host) return;
    const host = document.createElement("div");
    host.className = "pending-banner";
    host.hidden = true;
    host.innerHTML = `
      <div class="pending-banner-head">
        <span class="pending-banner-dot" aria-hidden="true"></span>
        <span class="pending-banner-text"></span>
        <button class="pending-banner-toggle" type="button" aria-expanded="false">${t("展开")}</button>
        <button class="pending-banner-close" type="button" aria-label="${t("关闭")}">×</button>
      </div>
      <div class="pending-banner-body" hidden></div>
    `;
    document.body.append(host);
    this.host = host;
    this.summary = host.querySelector(".pending-banner-text");
    this.body = host.querySelector(".pending-banner-body");
    this.toggle = host.querySelector(".pending-banner-toggle");

    this.toggle?.addEventListener("click", (event) => {
      event.stopPropagation();
      this.expanded = !this.expanded;
      this.paint();
    });
    host.querySelector(".pending-banner-close")?.addEventListener("click", (event) => {
      event.stopPropagation();
      this.dismiss();
    });
    host.addEventListener("click", (event) => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        "[data-pending-action]",
      );
      if (!target) return;
      event.stopPropagation();
      void this.act(target.dataset.pendingAction ?? "", target.dataset.pendingId ?? "");
    });
    document.addEventListener("qbird:offer-resolved", (event) => {
      const id = (event as CustomEvent<string>).detail;
      if (id) this.dismissed.add(id);
      void this.refresh();
    });
    window.addEventListener("resize", () => this.anchor());
    window.setInterval(() => {
      if (!this.disposed) void this.refresh();
    }, 3000);
    void this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    this.host?.remove();
    this.host = null;
  }

  async refresh(): Promise<void> {
    if (!isTauri() || !this.host) return;
    try {
      this.offers = (await invoke<PendingOffer[]>("v1_pending_file_offers")).filter(
        (offer) => !this.dismissed.has(offer.message_id),
      );
    } catch {
      this.offers = [];
    }
    try {
      const conversations = await invoke<Conversation[]>("v1_list_conversations");
      this.unread = conversations
        .filter((item) => item.unread > 0 && item.kind !== "self")
        .filter((item) => !this.dismissed.has(unreadKey(item)))
        .map((item) => ({
          id: item.id,
          kind: item.kind,
          body: item.last_body,
          unread: item.unread,
        }));
    } catch {
      this.unread = [];
    }
    const viewed = this.viewedMentions();
    this.mentionIds = [...document.querySelectorAll<HTMLElement>(".mention-badge:not([hidden])")]
      .map((badge) => badge.closest<HTMLElement>(".message-row")?.dataset.id)
      .filter((id): id is string => !!id && !viewed.has(id) && !this.dismissed.has(mentionKey(id)));
    this.paint();
  }

  private viewedMentions(): Set<string> {
    try {
      return parseViewedMentions(localStorage.getItem(mentionStorageKey()));
    } catch {
      return new Set<string>();
    }
  }

  private get total(): number {
    return this.offers.length + this.unread.length + (this.mentionIds.length ? 1 : 0);
  }

  private anchor(): void {
    if (!this.host) return;
    const header = document.querySelector<HTMLElement>(".chat-header");
    if (!header) {
      this.host.style.left = "";
      this.host.style.width = "";
      this.host.style.top = "";
      return;
    }
    const rect = header.getBoundingClientRect();
    this.host.style.left = `${Math.round(rect.left)}px`;
    this.host.style.width = `${Math.round(rect.width)}px`;
    this.host.style.top = `${Math.round(rect.bottom + 4)}px`;
  }

  private dismiss(): void {
    for (const offer of this.offers) this.dismissed.add(offer.message_id);
    for (const item of this.unread) this.dismissed.add(unreadKey(item));
    for (const id of this.mentionIds) this.dismissed.add(mentionKey(id));
    this.expanded = false;
    this.host!.hidden = true;
  }

  private paint(): void {
    if (!this.host || !this.summary || !this.body) return;
    const total = this.total;
    this.host.hidden = total === 0;
    if (!total) return;
    this.anchor();
    const parts = [`${total} ${t("项待处理")}`];
    if (this.mentionIds.length) parts.push(`${t("提及")} 1`);
    if (this.offers.length) parts.push(`${t("待接收文件")} ${this.offers.length}`);
    if (this.unread.length) parts.push(`${t("未读消息")} ${this.unread.length}`);
    this.summary.textContent = parts.join(" · ");
    this.summary.title = this.summary.textContent;
    if (this.toggle) {
      this.toggle.textContent = this.expanded ? t("收起") : t("展开");
      this.toggle.setAttribute("aria-expanded", String(this.expanded));
    }
    this.body.hidden = !this.expanded;
    if (this.expanded) this.paintBody();
  }

  private group(label: string): HTMLElement {
    const node = document.createElement("div");
    node.className = "pending-group-label";
    node.textContent = label;
    return node;
  }

  private paintBody(): void {
    if (!this.body) return;
    this.body.replaceChildren();
    if (this.mentionIds.length) {
      this.body.append(this.group(t("提及")));
      const row = document.createElement("button");
      row.type = "button";
      row.className = "pending-item";
      row.textContent = t("当前会话里有人提到了你");
      row.addEventListener("click", () => {
        const action = document.querySelector<HTMLElement>('[data-action="group-mention-next"]');
        if (!action) return;
        action.click();
        void this.refresh();
      });
      this.body.append(row);
    }
    if (this.offers.length) {
      this.body.append(this.group(t("待接收文件")));
      for (const offer of this.offers) {
        const row = document.createElement("div");
        row.className = "pending-item pending-item-file";
        const name = document.createElement("span");
        name.className = "pending-item-name";
        name.textContent = offer.name;
        const size = document.createElement("small");
        size.textContent = `${Math.max(1, Math.round(offer.total / 1024))} KB`;
        const accept = document.createElement("button");
        accept.type = "button";
        accept.className = "outline";
        accept.textContent = t("接收");
        accept.dataset.pendingAction = "accept";
        accept.dataset.pendingId = offer.message_id;
        const saveAs = document.createElement("button");
        saveAs.type = "button";
        saveAs.className = "outline";
        saveAs.textContent = t("另存为…");
        saveAs.dataset.pendingAction = "saveas";
        saveAs.dataset.pendingId = offer.message_id;
        const reject = document.createElement("button");
        reject.type = "button";
        reject.className = "outline";
        reject.textContent = t("拒绝");
        reject.dataset.pendingAction = "reject";
        reject.dataset.pendingId = offer.message_id;
        row.append(name, size, accept, saveAs, reject);
        this.body.append(row);
      }
    }
    if (this.unread.length) {
      this.body.append(this.group(t("未读消息")));
      for (const item of this.unread) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "pending-item";
        const text = document.createElement("span");
        text.className = "pending-item-name";
        text.textContent = item.body || item.id.slice(0, 12);
        const count = document.createElement("small");
        count.textContent = `${item.unread} ${t("条")}`;
        row.append(text, count);
        row.dataset.pendingAction = "open";
        row.dataset.pendingId = `${item.kind}:${item.id}`;
        this.body.append(row);
      }
    }
  }

  private async act(action: string, id: string): Promise<void> {
    if (action === "open") {
      const [kind, target] = id.split(":");
      document.dispatchEvent(
        new CustomEvent("qbird:open-conversation", { detail: { kind, id: target } }),
      );
      return;
    }
    if (action === "accept" || action === "saveas") {
      if (action === "saveas") {
        // Save-as asks for a folder first; plain accept uses the default folder.
        const result = await acceptIntoChosenFolder(id, t("选择该文件的保存位置"));
        if (!result.accepted && !result.error) return;
      } else {
        try {
          await invoke("v1_resolve_file_offer", { id, accept: true, dir: null });
        } catch {
          // The offer may already be gone; the next refresh reconciles the list.
        }
      }
      this.dismissed.add(id);
      await this.refresh();
      return;
    }
    if (action === "reject") {
      try {
        await invoke("v1_resolve_file_offer", { id, accept: false, dir: null });
      } catch {
        // The offer may already be gone; the next refresh reconciles the list.
      }
      this.dismissed.add(id);
      await this.refresh();
    }
  }
}
