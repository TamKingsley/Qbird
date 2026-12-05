/// Multi-select forwarding, shared by direct and group chats.
///
/// Selection mode is owned here: the chat only asks whether it is active and
/// which rows are selected, then renders a circle per row. Sending, copying and
/// deleting are delegated to callbacks, because direct and group messages use
/// different storage and attachment paths. The backend never receives a path
/// chosen by this module: it resolves every attachment from the message id, so
/// a stale or forged path cannot be forwarded.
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

export type ForwardHooks = {
  /** Resolve a message id into a forwardable item, or null when it is gone. */
  resolve: (id: string) => ForwardItem | null;
  send: ForwardSend;
  copy: (items: ForwardItem[]) => void;
  remove: (ids: string[]) => Promise<void>;
  /** Present only when merged forwarding is available; the button hides otherwise. */
  merged?: (items: ForwardItem[], target: ForwardTarget) => Promise<void>;
  /** Re-render the message list so selection circles appear or disappear. */
  repaint: () => void;
  notify: ForwardNotify;
  refresh: () => Promise<void>;
};

type Conversation = { id: string; kind: string; name?: string; last_body?: string };

export class ForwardFlow {
  private selected = new Map<string, ForwardItem>();
  private bar: HTMLElement | null = null;
  private overlay: HTMLElement | null = null;
  private sending = false;
  private wired = false;
  private mode = false;

  constructor(private readonly hooks: ForwardHooks) {}

  /** Selection mode is on: every row shows a circle and a click toggles it. */
  get active(): boolean {
    return this.mode;
  }

  get count(): number {
    return this.selected.size;
  }

  isSelected(id: string): boolean {
    return this.selected.has(id);
  }

  /** Enter selection mode with the message that opened the menu already picked. */
  begin(id: string): void {
    this.mode = true;
    this.selected.clear();
    const item = this.hooks.resolve(id);
    if (item) this.selected.set(item.id, item);
    this.paintBar();
    this.hooks.repaint();
  }

  toggle(id: string): void {
    if (!this.mode) return;
    if (this.selected.has(id)) this.selected.delete(id);
    else {
      const item = this.hooks.resolve(id);
      if (!item) return;
      this.selected.set(item.id, item);
    }
    this.paintBar();
  }

  /** Leave selection mode and drop the selection. */
  cancel(): void {
    this.mode = false;
    this.selected.clear();
    this.clearBar();
    this.closePicker();
    this.hooks.repaint();
  }

  /** Called when the conversation changes: nothing may survive the switch. */
  reset(): void {
    this.mode = false;
    this.selected.clear();
    this.clearBar();
    this.closePicker();
  }

  private clearBar(): void {
    this.bar?.remove();
    this.bar = null;
  }

  private action(label: string, action: string, danger = false): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.action = action;
    button.textContent = label;
    button.disabled = this.sending || !this.selected.size;
    if (danger) button.classList.add("danger");
    return button;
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
    this.bar.append(count, this.action(t("逐条转发"), "forward-one-by-one"));
    if (this.hooks.merged) this.bar.append(this.action(t("合并转发"), "forward-merged"));
    this.bar.append(
      this.action(t("复制"), "forward-copy"),
      this.action(t("删除"), "forward-delete", true),
      this.action(t("取消"), "forward-cancel"),
    );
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
        void this.handleAction(action);
      },
      true,
    );
  }

  private async handleAction(action: string): Promise<void> {
    if (action === "forward-cancel") {
      this.cancel();
      return;
    }
    if (!this.selected.size) return;
    const items = [...this.selected.values()];
    if (action === "forward-copy") {
      this.hooks.copy(items);
      this.cancel();
      return;
    }
    if (action === "forward-delete") {
      if (!window.confirm(t("确定删除选中的消息吗？只删除本机记录。"))) return;
      try {
        await this.hooks.remove(items.map((item) => item.id));
        this.cancel();
      } catch (error) {
        this.hooks.notify(trError(error, t("删除失败")));
      }
      return;
    }
    if (action === "forward-merged" && this.hooks.merged) {
      await this.openPicker(true);
      return;
    }
    if (action === "forward-one-by-one") await this.openPicker(false);
  }

  private async openPicker(merged = false): Promise<void> {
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
          const target = {
            id: conversation.id,
            kind: conversation.kind as "direct" | "group",
            name: button.textContent ?? "",
          };
          if (merged) void this.runMerged(items, target, status);
          else void this.run(items, target, status);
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
      await this.hooks.send(items, target, (done, total) => {
        status.textContent = `${t("正在转发")} ${done}/${total}`;
      });
      this.cancel();
      await this.hooks.refresh();
      this.hooks.notify(t("转发完成"));
    } catch (error) {
      status.textContent = trError(error, t("转发失败"));
      this.hooks.notify(trError(error, t("转发失败")));
    } finally {
      this.sending = false;
    }
  }

  private async runMerged(
    items: ForwardItem[],
    target: ForwardTarget,
    status: HTMLElement,
  ): Promise<void> {
    this.sending = true;
    this.paintBar();
    try {
      status.textContent = `${t("正在转发")} ${items.length}`;
      await this.hooks.merged?.(items, target);
      this.cancel();
      await this.hooks.refresh();
      this.hooks.notify(t("转发完成"));
    } catch (error) {
      status.textContent = trError(error, t("转发失败"));
      this.hooks.notify(trError(error, t("转发失败")));
    } finally {
      this.sending = false;
    }
  }

  private closePicker(): void {
    this.overlay?.remove();
    this.overlay = null;
  }
}
