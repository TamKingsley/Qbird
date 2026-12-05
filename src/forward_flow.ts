/// Multi-select forwarding, shared by direct and group chats.
///
/// The flow owns only UI state (which messages are selected and which conversation
/// is the target). Sending is delegated to a callback supplied by the active chat,
/// because direct and group messages use different storage and attachment paths.
/// The backend never receives a path chosen by this module: it resolves every
/// attachment from the message id, so a stale or forged path cannot be forwarded.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { t, trError } from "./i18n";

export type ForwardItem = {
  id: string;
  sender_name: string;
  created_at: number;
  body: string;
  kind: "text" | "file";
  file_name: string | null;
};
export type ForwardTarget = { id: string; kind: "direct" | "group"; name: string };
export type ForwardSend = (
  items: ForwardItem[],
  target: ForwardTarget,
  onProgress: (done: number, total: number) => void,
) => Promise<void>;
export type ForwardNotify = (message: string) => void;

type Conversation = { id: string; kind: string; name?: string; last_body?: string };

export class ForwardFlow {
  private selected = new Map<string, ForwardItem>();
  private bar: HTMLElement | null = null;
  private overlay: HTMLElement | null = null;
  private sending = false;
  private wired = false;

  constructor(
    private readonly send: ForwardSend,
    private readonly notify: ForwardNotify,
    private readonly refresh: () => Promise<void>,
  ) {}

  get active(): boolean {
    return this.selected.size > 0;
  }

  enter(item: ForwardItem): void {
    this.selected.set(item.id, item);
    this.paintBar();
  }

  toggle(item: ForwardItem): void {
    if (this.selected.has(item.id)) this.selected.delete(item.id);
    else this.selected.set(item.id, item);
    if (!this.selected.size) this.clearBar();
    else this.paintBar();
  }

  clear(): void {
    this.selected.clear();
    this.clearBar();
    this.closePicker();
  }

  private clearBar(): void {
    this.bar?.remove();
    this.bar = null;
  }

  private paintBar(): void {
    if (!this.bar) {
      this.bar = document.createElement("div");
      this.bar.className = "forward-bar";
      this.bar.setAttribute("role", "toolbar");
      document.body.append(this.bar);
    }
    this.bar.replaceChildren();
    const count = document.createElement("span");
    count.className = "forward-bar-count";
    count.textContent = `${t("已选")} ${this.selected.size} ${t("条")}`;
    const merged = document.createElement("button");
    merged.type = "button";
    merged.dataset.action = "forward-merged";
    merged.textContent = t("合并转发");
    merged.disabled = this.sending;
    const oneByOne = document.createElement("button");
    oneByOne.type = "button";
    oneByOne.dataset.action = "forward-one-by-one";
    oneByOne.textContent = t("逐条转发");
    oneByOne.disabled = this.sending;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.dataset.action = "forward-cancel";
    cancel.textContent = t("取消");
    cancel.disabled = this.sending;
    this.bar.append(count, merged, oneByOne, cancel);
    if (this.wired) return;
    this.wired = true;
    document.addEventListener(
      "click",
      (event) => {
        const action = (event.target as HTMLElement | null)?.closest<HTMLElement>(
          '[data-action^="forward-"]',
        )?.dataset.action;
        if (!action) return;
        event.stopPropagation();
        this.handleAction(action);
      },
      true,
    );
  }

  handleAction(action: string): void {
    if (action === "forward-cancel") {
      this.clear();
      return;
    }
    if (action === "forward-merged") {
      this.notify(t("合并转发将在下一版本提供"));
      return;
    }
    if (action === "forward-one-by-one") void this.openPicker();
  }

  private async openPicker(): Promise<void> {
    if (this.sending || !this.selected.size || !isTauri()) return;
    this.closePicker();
    const overlay = document.createElement("div");
    overlay.className = "close-dialog-backdrop";
    const modal = document.createElement("section");
    modal.className = "close-dialog";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", t("转发到"));
    const title = document.createElement("h2");
    title.textContent = t("转发到");
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    const list = document.createElement("div");
    list.className = "forward-target-list";
    const actions = document.createElement("div");
    actions.className = "close-dialog-actions";
    const cancel = document.createElement("button");
    cancel.className = "outline";
    cancel.textContent = t("取消");
    cancel.addEventListener("click", () => this.closePicker());
    actions.append(cancel);
    modal.append(title, status, list, actions);
    overlay.append(modal);
    document.body.append(overlay);
    this.overlay = overlay;
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) this.closePicker();
    });

    status.textContent = t("正在读取会话…");
    try {
      const conversations = await invoke<Conversation[]>("v1_list_conversations");
      list.replaceChildren();
      const usable = conversations.filter(
        (item) => item.kind === "direct" || item.kind === "group",
      );
      if (!usable.length) {
        status.textContent = t("还没有可转发的会话");
        return;
      }
      status.textContent = "";
      const items = [...this.selected.values()];
      for (const conversation of usable) {
        const button = document.createElement("button");
        button.className = "forward-target-row";
        button.type = "button";
        button.textContent =
          conversation.name || conversation.last_body || conversation.id.slice(0, 12);
        button.addEventListener("click", () => {
          void this.run(
            items,
            {
              id: conversation.id,
              kind: conversation.kind as "direct" | "group",
              name: button.textContent ?? "",
            },
            status,
          );
        });
        list.append(button);
      }
    } catch (error) {
      status.textContent = trError(error, t("无法读取会话"));
    }
  }

  private async run(
    items: ForwardItem[],
    target: ForwardTarget,
    status: HTMLElement,
  ): Promise<void> {
    this.sending = true;
    this.paintBar();
    try {
      await this.send(items, target, (done, total) => {
        status.textContent = `${t("正在转发")} ${done}/${total}`;
      });
      this.clear();
      await this.refresh();
      this.notify(t("转发完成"));
    } catch (error) {
      status.textContent = trError(error, t("转发失败"));
      this.notify(trError(error, t("转发失败")));
    } finally {
      this.sending = false;
      if (this.selected.size) this.paintBar();
      else this.clearBar();
    }
  }

  private closePicker(): void {
    this.overlay?.remove();
    this.overlay = null;
  }
}
