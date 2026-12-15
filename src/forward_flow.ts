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
import { showConfirm } from "./notes_dialog";
import { notesExperimentEnabled, openNotesWindow, type NoteForwardPayload } from "./notes_bridge";
import { openTaskWindow } from "./task_bridge";
import { partsCopyText, type ForwardPart } from "./forward_parts";

export type ForwardItem = {
  id: string;
  sender_name: string;
  created_at: number;
  body: string;
  kind: "text" | "file";
  file_name: string | null;
  /// Every piece of the visible bubble in display order. A mixed image+text
  /// bubble is one selectable item, so forwarding must carry all parts; older
  /// single-message items fall back to `body`/`file_name`.
  parts?: ForwardPart[];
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
  /** Queue the optional note that travels with the forward. */
  caption: (target: ForwardTarget, text: string) => Promise<void>;
  /** Present only when merged forwarding is available; the button hides otherwise. */
  merged?: (
    items: ForwardItem[],
    target: ForwardTarget,
  ) => Promise<{ missingFiles: number } | void>;
  /** Experimental: save the selection as a local note/reminder. Absent = no entry. */
  sendToNotes?: (payload: NoteForwardPayload) => Promise<{ id?: string; missingFiles?: number } | void>;
  /** Experimental: save the selection as a task linked to the source messages. */
  sendToTask?: (payload: NoteForwardPayload) => Promise<{ id?: string } | void>;
  /** Re-render the message list so selection circles appear or disappear. */
  repaint: () => void;
  notify: ForwardNotify;
  refresh: () => Promise<void>;
};

type Conversation = { id: string; kind: string; last_body: string; unread: number };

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
      if (!(await showConfirm(t("确定删除选中的消息吗？只删除本机记录。")))) return;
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

  /// Two-pane target picker: searchable conversation list on the left, preview
  /// and an optional caption on the right, so the user sees where the messages
  /// are going before sending.
  private async openPicker(merged = false): Promise<void> {
    if (this.sending || !this.selected.size || !isTauri()) return;
    this.closePicker();
    const overlay = document.createElement("div");
    overlay.className = "forward-backdrop";
    const panel = document.createElement("section");
    panel.className = "forward-picker";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", t("转发到"));

    const left = document.createElement("div");
    left.className = "forward-picker-left";
    const search = document.createElement("input");
    search.className = "forward-search";
    search.type = "search";
    search.placeholder = t("搜索");
    left.append(search);

    // Experimental notes target: a fixed row above the conversation lists so
    // "forward to note" needs no second dialog.
    let notesRow: HTMLButtonElement | null = null;
    if (this.hooks.sendToNotes && notesExperimentEnabled()) {
      notesRow = document.createElement("button");
      notesRow.type = "button";
      notesRow.className = "forward-notes-row";
      notesRow.textContent = t("转到便签/提醒/任务");
      left.append(notesRow);
    }

    const recentLabel = document.createElement("div");
    recentLabel.className = "forward-picker-label";
    recentLabel.textContent = t("最近转发");
    const recentRow = document.createElement("div");
    recentRow.className = "forward-recent";
    left.append(recentLabel, recentRow);

    const chatLabel = document.createElement("div");
    chatLabel.className = "forward-picker-label";
    chatLabel.textContent = t("最近聊天");
    const list = document.createElement("div");
    list.className = "forward-list";
    left.append(chatLabel, list);

    const right = document.createElement("div");
    right.className = "forward-picker-right";
    const heading = document.createElement("h2");
    heading.className = "forward-picker-heading";
    heading.textContent = t("发送给");
    const preview = document.createElement("div");
    preview.className = "forward-preview";
    const caption = document.createElement("input");
    caption.className = "forward-caption";
    caption.type = "text";
    caption.maxLength = 200;
    caption.placeholder = t("给朋友留言");
    // Notes-only form: title + note/todo toggle, hidden until the notes row is
    // selected. The caption doubles as the note's optional comment.
    const notesForm = document.createElement("div");
    notesForm.className = "forward-notes-form";
    notesForm.hidden = true;
    const notesTitle = document.createElement("input");
    notesTitle.className = "forward-caption";
    notesTitle.type = "text";
    notesTitle.maxLength = 60;
    notesTitle.placeholder = t("便签标题（留空自动生成）");
    const notesKind = document.createElement("div");
    notesKind.className = "forward-notes-kind";
    type SaveKind = "note" | "todo" | "task";
    let notesKindValue: SaveKind = "note";
    const kindOptions: [SaveKind, string][] = [
      ["note", t("便签")],
      ["todo", t("提醒")],
    ];
    if (this.hooks.sendToTask) kindOptions.push(["task", t("任务")]);
    for (const [value, label] of kindOptions) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `forward-notes-kind-chip${value === notesKindValue ? " selected" : ""}`;
      chip.dataset.kind = value;
      chip.textContent = label;
      chip.addEventListener("click", () => {
        notesKindValue = value;
        for (const node of notesKind.querySelectorAll<HTMLElement>(".forward-notes-kind-chip")) {
          node.classList.toggle("selected", node.dataset.kind === value);
        }
      });
      notesKind.append(chip);
    }
    notesForm.append(notesTitle, notesKind);
    const status = document.createElement("p");
    status.className = "forward-picker-status";
    status.setAttribute("role", "status");
    const actions = document.createElement("div");
    actions.className = "forward-picker-actions";
    const send = document.createElement("button");
    send.className = "outline forward-send";
    send.type = "button";
    send.textContent = t("发送");
    send.disabled = true;
    const cancel = document.createElement("button");
    cancel.className = "outline";
    cancel.type = "button";
    cancel.textContent = t("取消");
    cancel.addEventListener("click", () => this.closePicker());
    actions.append(send, cancel);
    right.append(heading, preview, notesForm, caption, status, actions);

    panel.append(left, right);
    overlay.append(panel);
    document.body.append(overlay);
    this.overlay = overlay;
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) this.closePicker();
    });

    const items = [...this.selected.values()];
    this.paintPreview(preview, items);

    let target: ForwardTarget | null = null;
    let rows: { id: string; kind: "direct" | "group"; name: string; unread: number }[] = [];

    let notesMode = false;
    const selectNotes = (): void => {
      notesMode = true;
      target = null;
      heading.textContent = t("存为便签/提醒/任务");
      send.textContent = t("保存并打开");
      send.disabled = false;
      notesForm.hidden = false;
      caption.placeholder = t("给便签留言（可选）");
      notesRow?.classList.add("selected");
      for (const node of panel.querySelectorAll<HTMLElement>(
        ".forward-row, .forward-recent-item",
      )) {
        node.classList.remove("selected");
      }
    };

    const select = (next: { id: string; kind: "direct" | "group"; name: string }): void => {
      target = next;
      notesMode = false;
      heading.textContent = `${t("发送给")} ${next.name}`;
      send.textContent = t("发送");
      send.disabled = false;
      notesForm.hidden = true;
      caption.placeholder = t("给朋友留言");
      notesRow?.classList.remove("selected");
      for (const node of list.querySelectorAll<HTMLElement>(".forward-row")) {
        node.classList.toggle("selected", node.dataset.target === `${next.kind}:${next.id}`);
      }
      for (const node of recentRow.querySelectorAll<HTMLElement>(".forward-recent-item")) {
        node.classList.toggle("selected", node.dataset.target === `${next.kind}:${next.id}`);
      }
    };

    notesRow?.addEventListener("click", () => selectNotes());

    const paintRecent = (): void => {
      recentRow.replaceChildren();
      const recent = this.readRecent();
      if (!recent.length) {
        recentRow.hidden = true;
        recentLabel.hidden = true;
        return;
      }
      recentRow.hidden = false;
      recentLabel.hidden = false;
      for (const entry of recent) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "forward-recent-item";
        chip.dataset.target = `${entry.kind}:${entry.id}`;
        chip.title = entry.name;
        chip.textContent = entry.name.slice(0, 1);
        chip.addEventListener("click", () => select(entry));
        recentRow.append(chip);
      }
    };

    const paintRows = (query: string): void => {
      list.replaceChildren();
      const filtered = rows.filter(
        (row) => !query || row.name.toLowerCase().includes(query.toLowerCase()),
      );
      if (!filtered.length) {
        const empty = document.createElement("p");
        empty.className = "forward-empty";
        empty.textContent = t("还没有可转发的会话");
        list.append(empty);
        return;
      }
      for (const row of filtered) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "forward-row";
        button.dataset.target = `${row.kind}:${row.id}`;
        const radio = document.createElement("span");
        radio.className = "forward-radio";
        const name = document.createElement("span");
        name.className = "forward-row-name";
        name.textContent = row.name;
        const badge = document.createElement("small");
        badge.textContent = row.kind === "group" ? t("群") : "";
        button.append(radio, name, badge);
        button.addEventListener("click", () =>
          select({ id: row.id, kind: row.kind, name: row.name }),
        );
        list.append(button);
      }
      if (target) {
        for (const node of list.querySelectorAll<HTMLElement>(".forward-row")) {
          node.classList.toggle("selected", node.dataset.target === `${target.kind}:${target.id}`);
        }
      }
    };

    search.addEventListener("input", () => paintRows(search.value.trim()));

    send.addEventListener("click", () => {
      const note = caption.value.trim();
      if (notesMode && this.hooks.sendToNotes) {
        void this.deliverNotes(
          items,
          merged,
          note,
          notesTitle.value.trim(),
          notesKindValue,
          status,
          send,
        );
        return;
      }
      if (!target) return;
      const chosen = target;
      void this.deliver(items, chosen, note, merged, status, send);
    });

    paintRecent();
    paintRows("");
    search.focus();

    try {
      const [conversations, contacts, groups] = await Promise.all([
        invoke<Conversation[]>("v1_list_conversations"),
        invoke<{ fingerprint: string; display_name: string; remark: string | null }[]>(
          "v1_list_contacts",
        ),
        invoke<{ id: string; name: string }[]>("v1_list_groups"),
      ]);
      const directNames = new Map(
        contacts.map((item) => [item.fingerprint, item.remark || item.display_name]),
      );
      const groupNames = new Map(groups.map((item) => [item.id, item.name]));
      rows = conversations
        .filter((item) => item.kind === "direct" || item.kind === "group")
        .map((item) => ({
          id: item.id,
          kind: item.kind as "direct" | "group",
          name:
            (item.kind === "group" ? groupNames.get(item.id) : directNames.get(item.id)) ||
            item.last_body ||
            item.id.slice(0, 8),
          unread: item.unread,
        }));
      paintRows(search.value.trim());
    } catch (error) {
      status.textContent = trError(error, t("无法读取会话"));
    }
  }

  private paintPreview(host: HTMLElement, items: ForwardItem[]): void {
    host.replaceChildren();
    const title = document.createElement("div");
    title.className = "forward-preview-title";
    title.textContent = `${t("聊天记录")}（${items.length} ${t("条")}）`;
    host.append(title);
    for (const item of items.slice(0, 4)) {
      const text = item.parts?.length
        ? partsCopyText(item.parts, t("文件"))
        : item.kind === "file"
          ? `[${t("文件")}] ${item.file_name ?? item.body}`
          : item.body;
      for (const line of text.split("\n").filter(Boolean).slice(0, 2)) {
        const row = document.createElement("div");
        row.className = "forward-preview-line";
        row.textContent = `${item.sender_name}：${line.replace(/\s+/g, " ").slice(0, 40)}`;
        host.append(row);
      }
    }
    if (items.length > 4) {
      const more = document.createElement("div");
      more.className = "forward-preview-line";
      more.textContent = `…`;
      host.append(more);
    }
  }

  private async deliverNotes(
    items: ForwardItem[],
    merged: boolean,
    comment: string,
    title: string,
    kind: "note" | "todo" | "task",
    status: HTMLElement,
    button: HTMLButtonElement,
  ): Promise<void> {
    button.disabled = true;
    this.sending = true;
    try {
      status.textContent = t("正在保存");
      const payload = {
        items,
        merged,
        comment,
        title,
        // The task target shares the note draft; only note/reminder map to a
        // note-store kind.
        kind: kind === "task" ? ("note" as const) : kind,
      };
      let savedId: string | undefined;
      let missingFiles = 0;
      if (kind === "task" && this.hooks.sendToTask) {
        const result = await this.hooks.sendToTask(payload);
        savedId = result?.id;
      } else if (this.hooks.sendToNotes) {
        const result = await this.hooks.sendToNotes(payload);
        savedId = result?.id;
        missingFiles = result?.missingFiles ?? 0;
      }
      this.cancel();
      const label =
        kind === "task" ? t("已转发到任务") : kind === "todo" ? t("已存为提醒") : t("已存为便签");
      this.hooks.notify(label);
      if (missingFiles)
        this.hooks.notify(
          t("有 {n} 个图片已不在原位置，未能随消息保存", { n: missingFiles }),
        );
      // Open the saved item so the user lands straight in the editor instead
      // of hunting for it in the notes/task centre.
      if (savedId) {
        void (kind === "task" ? openTaskWindow(savedId) : openNotesWindow(savedId)).catch(() => {});
      }
    } catch (error) {
      status.textContent = trError(error, t("保存失败"));
      button.disabled = false;
    } finally {
      this.sending = false;
    }
  }

  private async deliver(
    items: ForwardItem[],
    target: ForwardTarget,
    caption: string,
    merged: boolean,
    status: HTMLElement,
    button: HTMLButtonElement,
  ): Promise<void> {
    button.disabled = true;
    this.sending = true;
    try {
      if (caption) await this.hooks.caption(target, caption);
      let missingFiles = 0;
      if (merged && this.hooks.merged) {
        status.textContent = `${t("正在转发")} ${items.length}`;
        const result = await this.hooks.merged(items, target);
        missingFiles = result?.missingFiles ?? 0;
      } else {
        await this.hooks.send(items, target, (done, total) => {
          status.textContent = `${t("正在转发")} ${done}/${total}`;
        });
      }
      this.rememberRecent(target);
      this.cancel();
      await this.hooks.refresh();
      this.hooks.notify(t("转发完成"));
      if (missingFiles)
        this.hooks.notify(t("有 {n} 个文件已不在原位置，未能随聊天记录转发", { n: missingFiles }));
    } catch (error) {
      status.textContent = trError(error, t("转发失败"));
      button.disabled = false;
    } finally {
      this.sending = false;
    }
  }

  private readRecent(): ForwardTarget[] {
    try {
      const raw = localStorage.getItem("qbird.forward.recent");
      const parsed = raw ? (JSON.parse(raw) as ForwardTarget[]) : [];
      return Array.isArray(parsed) ? parsed.slice(0, 6) : [];
    } catch {
      return [];
    }
  }

  private rememberRecent(target: ForwardTarget): void {
    try {
      const next = [target, ...this.readRecent().filter((item) => item.id !== target.id)].slice(
        0,
        6,
      );
      localStorage.setItem("qbird.forward.recent", JSON.stringify(next));
    } catch {
      // A full or blocked storage just means no recents; sending already worked.
    }
  }

  private closePicker(): void {
    this.overlay?.remove();
    this.overlay = null;
  }
}
