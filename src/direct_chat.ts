import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { composerTools, toolIcon } from "./ui_icons";
import { showImage } from "./image_viewer";
import { base64ToBytes, pluginUrl } from "./plugin_view";
import { workspace, type LoadedTab } from "./workspace";
import { linkifiedText } from "./linkify";
import { recallItems, showContextMenu, type ContextItem } from "./context_menu";
import { ForwardFlow, type ForwardItem, type ForwardTarget } from "./forward_flow";
import {
  isImagePart,
  partsCopyText,
  partsFromBatch,
  partsFromManifest,
  partsMessageIds,
  partsText,
  type ForwardPart,
} from "./forward_parts";
import { isForwardCard, openForwardDetail, sendMergedForward } from "./merged_forward";
import { createNoteFromForward } from "./notes_bridge";
import { createTaskFromForward } from "./task_bridge";
import { t, trError } from "./i18n";
import { showConfirm } from "./notes_dialog";
import { formatStamp } from "./chat_prefs";
import { loadUntilFound } from "./search_navigation";
import { groupedMessage, messageAvatar } from "./message_avatar";
import { appendRecallNotice } from "./recall_notice";
import { ChatInfoPanel } from "./chat_info";
import { readUiPref, writeUiPref } from "./chat_prefs";
import { VoicePanel } from "./voice_panel";
import type { VoiceRecording } from "./voice_recorder";
import { formatSpeed, remainingSeconds, SpeedTracker } from "./file_speed";
import { disposeVoicePlayers, mountVoicePlayer, voiceDuration } from "./voice_bubble";
import { DIRECT_INFO_PREF, parseInfoPanel, serializeInfoPanel } from "./side_panel";
import {
  createImageNode,
  editorParts,
  editorQueueParts,
  editorText,
  insertImageNode,
  moveImageNode,
  removeImageNode,
  serializeEditor,
  setEditorFromSnapshot,
  setEditorText,
  stripImageMarkers,
  type MixedContentManifestPart,
  type StagedImageRef,
} from "./mixed_content";

type DirectMessage = {
  id: string;
  peer: string;
  sender: string;
  body: string;
  created_at: number;
  logical: number;
  status: "pending" | "delivered" | "received" | "failed";
  kind: "text" | "file";
  file_name: string | null;
  file_size: number | null;
  file_sha256: string | null;
  file_status: "pending" | "transferring" | "paused" | "completed" | "failed" | null;
  file_transferred: number | null;
  file_error: string | null;
  recalled_at: number | null;
  reply_to: string | null;
  reply_sender: string | null;
  reply_preview: string | null;
};
type TextPreview = { name: string; kind: string; text: string };
type FileOffer = {
  message_id: string;
  peer: string;
  name: string;
  total: number;
  created_at: number;
  status: string;
  group_id?: string | null;
};
type Staged = {
  path: string;
  name: string;
  image: boolean;
  preview: string | null;
  token?: string | null;
};
type Cursor = Pick<DirectMessage, "logical" | "sender" | "id">;
const cursorOf = (message: DirectMessage): Cursor => ({
  logical: message.logical,
  sender: message.sender,
  id: message.id,
});
const compare = (a: Cursor, b: Cursor): number =>
  a.logical - b.logical ||
  (a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const POLL_INTERVAL = 700;

export class DirectChat {
  peer = "";
  private name = "";
  private infoOpen = true;
  /// Last known presence label for the sidebar identity card; kept in sync by
  /// main.ts's paintPresenceHeader so the card survives full re-renders.
  presenceLabel: string | null = null;
  private infoWidth = 280;
  private infoMuted = false;
  private infoPinned = false;
  private searchResults: DirectMessage[] = [];
  private messages: DirectMessage[] = [];
  private hasOlder = false;
  private loading = false;
  /// Serialise history loads. A forward/send finishes by calling load() to show
  /// the freshly queued bubble; without a queue, a poll already in flight hits
  /// the `loading` guard and the new bubble never appears until the next tick.
  private loadTail: Promise<void> = Promise.resolve();
  private sending = false;
  private shaking = false;
  private voicePanel: VoicePanel;
  private attaching = false;
  private generation = 0;
  private address = "";
  /// Set when the peer removed us from its contacts; the chat stays readable
  /// (history is local) but sending is disabled until the contact is re-added.
  private removedByPeer: number | null = null;
  /// Set when WE removed the peer: same sealed-composer treatment as
  /// removedByPeer, with a banner offering 重新添加. Read from the contact
  /// trust state at open time.
  private removedByMe = false;
  /// Ephemeral "peer is typing" hint: deadline and the expiry timer.
  private typingUntil = 0;
  private typingTimer: number | null = null;
  /// Local typing-notice throttle: send at most one hint per 2 s while typing.
  private typingSentAt = 0;
  private drafts = new Map<string, string>();
  private addressDrafts = new Map<string, string>();
  private refreshBefore: Cursor | null = null;
  private previews = new Map<string, string>();
  private previewPending = new Set<string>();
  private speeds = new SpeedTracker();
  /// Whether the viewport should keep hugging the newest message. Image
  /// previews grow the history after paint, so a one-shot scrollTop write is
  /// not enough to stay at the bottom.
  private followBottom = true;
  private poll: number | null = null;
  private offers: FileOffer[] = [];
  /// Accepted offers stay visible here until the sender actually starts the
  /// transfer; otherwise the receiver sees a blank gap after clicking Accept.
  private confirmedOffers = new Map<string, FileOffer>();
  private staged: Staged[] = [];
  private batches = new Map<string, string>();
  private batchCaptions = new Map<string, string>();
  private batchAnchors = new Map<string, string>();
  private batchContents = new Map<string, MixedContentManifestPart[]>();
  private renderedBatches = new Set<string>();
  private quoted: { id: string; name: string; preview: string } | null = null;
  private markerSequence = 0;
  /// Marker-preserving copy of the editor so a full page render can restore
  /// inline sticker/image nodes in their original position among typed text.
  private editorSnapshot = "";
  /// 'lightbox' keeps the in-app viewer; 'workspace' opens the right panel instead.
  imageOpenMode: "lightbox" | "workspace" = "lightbox";
  /// What clicking a file bubble does; the workspace previews it or the system app opens it.
  fileOpenMode: "workspace" | "system" = "workspace";

  private forward: ForwardFlow;

  constructor(
    private root: HTMLElement,
    private onChange: () => void,
  ) {
    this.voicePanel = new VoicePanel(this.root, {
      send: (clip) => this.queueVoice(clip),
      status: (message) => this.status("#direct-file-status", message),
    });
    this.forward = new ForwardFlow({
      resolve: (id) => this.forwardItemById(id),
      send: (items, target, progress) => this.sendForward(items, target, progress),
      copy: (items) => void this.copyForwardItems(items),
      remove: (ids) => this.deleteLocalMany(ids),
      caption: async (target, text) => {
        await invoke("v1_queue_direct", { peer: target.id, body: text });
      },
      merged: (items, target) =>
        sendMergedForward(items, target, { kind: "direct", id: this.peer }),
      sendToNotes: (payload) =>
        createNoteFromForward(payload, {
          kind: "direct",
          id: this.peer,
          name: this.displayName(),
        }),
      sendToTask: (payload) => createTaskFromForward(payload),
      repaint: () => this.paint("preserve"),
      notify: (message) => workspace.notify(message),
      refresh: async () => {
        await this.load(false, true);
      },
    });
    // Selection mode swallows clicks on bubbles: the whole row is the toggle.
    this.root.addEventListener(
      "click",
      (event) => {
        if (!this.forward.active) return;
        const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".message-row");
        const id = row?.dataset.id;
        if (!row || !id) return;
        event.preventDefault();
        event.stopPropagation();
        this.forward.toggle(id);
        const on = this.forward.isSelected(id);
        row.classList.toggle("selected", on);
        row.querySelector(".select-circle")?.classList.toggle("on", on);
      },
      true,
    );
    // Scroll does not bubble, so listen in the capture phase. Programmatic
    // bottom scrolls land here too and simply keep followBottom true; anchor
    // restores (older history) and manual scrolling up turn it off.
    this.root.addEventListener(
      "scroll",
      (event) => {
        const history = event.target as HTMLElement | null;
        if (history?.id !== "direct-history") return;
        this.followBottom =
          history.scrollHeight - history.clientHeight - history.scrollTop < 40;
      },
      true,
    );
    this.root.addEventListener("change", (event) => {
      const target = event.target as HTMLInputElement | null;
      if (target?.id === "direct-info-muted") {
        void this.setInfoFlag("muted", target.checked);
        return;
      }
      if (target?.id === "direct-info-pinned") {
        void this.setInfoFlag("pinned", target.checked);
        return;
      }
    });
    this.root.addEventListener("pointerdown", (event) => this.startInfoResize(event));
    this.root.addEventListener("keydown", (event) => {
      if (
        (event.target as HTMLElement | null)?.id === "direct-search-query" &&
        event.key === "Enter"
      ) {
        event.preventDefault();
        void this.runSearch();
      }
    });
  }

  view(): string {
    return `<section class="self-chat has-info" aria-label="${t("单聊")}">
      <header class="chat-header"><div><div class="chat-title-row"><strong id="direct-name"></strong><span id="direct-header-presence" class="presence-dot" aria-hidden="true"></span></div><small id="direct-subtitle">${t("端到端加密 · 已添加联系人")}</small></div><div class="group-actions"><button class="outline chat-more chat-files" data-action="direct-files" aria-label="${t("files.open")}" title="${t("files.open")}">${toolIcon("folder")}</button><button class="outline chat-more" data-action="chat-menu" data-kind="direct" aria-label="${t("会话菜单")}" title="${t("会话菜单")}">⋯</button></div></header>
      <div id="direct-removed-banner" class="removed-banner" hidden></div>
      <div class="chat-columns">
      <div class="chat-main">
      <div class="chat-history" id="direct-history" aria-label="${t("单聊记录")}"><button class="load-older" data-action="direct-older" hidden>${t("加载更早消息")}</button><div id="direct-messages"></div><div id="direct-offers" class="direct-offers" hidden></div></div>
      <div class="chat-compose"><div class="reply-bar" id="direct-reply-bar" hidden><span id="direct-reply-text"></span><button class="outline" data-action="direct-cancel-reply">${t("取消引用")}</button></div><label for="direct-input">${t("消息")}</label><div class="compose-staging" id="direct-staging" aria-label="${t("待发送附件")}" hidden></div><div id="direct-input" class="compose-editor" contenteditable="true" role="textbox" aria-multiline="true" data-placeholder="${t("写点什么，或把文件/图片拖进窗口…")}"></div>${composerTools("direct", t("Enter 发送 · Shift+Enter 换行"), true, true, true)}<p id="direct-file-status" role="status"></p><p id="direct-error" role="status"></p></div>
      </div>
      <aside class="chat-side${this.infoOpen ? "" : " collapsed"}" id="direct-side" style="--side-width:${this.infoWidth}px" aria-label="${t("联系人信息")}">
        <div class="side-resizer" aria-hidden="true"></div>
        <div class="side-body">
          <section class="side-card">
            <div class="direct-info-identity"><span class="av av-44" id="direct-info-avatar"></span><div><strong id="direct-info-name"></strong><small id="direct-info-presence"></small></div></div>
            <button class="linkish info-action-link" data-action="open-contact-card">${t("查看名片")}</button>
          </section>
          <section class="side-card">
            <button class="detail-row" data-action="direct-find"><span>${t("查找聊天内容")}</span><small class="row-chev">›</small></button>
            <div id="direct-info-prefs"></div>
            <button class="detail-row danger" data-action="direct-clear-history"><span>${t("清空聊天记录")}</span></button>
          </section>
        </div>
      </aside>
      </div>
    </section>`;
  }

  /// A saved remark changes the name in every surface without reopening chat.
  setContactName(name: string): void {
    this.name = name;
    const header = this.root.querySelector<HTMLElement>("#direct-name");
    if (header) header.textContent = name;
    this.paintInfoChecks();
  }

  /// Current display name (remark wins, fingerprint prefix as fallback);
  /// main.ts's poll reads it to detect peer-side renames.
  displayName(): string {
    return this.name || this.peer.slice(0, 8);
  }

  /// Apply the removal marker delivered by a live ContactRemoved event.
  /// Also used at open time, so a cold start and a live signal share one path.
  applyRemovedByPeer(at: number | null): void {
    this.removedByPeer = at;
    this.paintRemovedBanner();
  }

  /// Shows the ephemeral "peer is typing" hint in the header subtitle for a
  /// few seconds. Every Typing frame resets the timer; a lost frame simply
  /// lets the hint expire. Never stored, never a notice.
  showTyping(): void {
    if (!this.peer || this.removedByPeer !== null || this.removedByMe) return;
    this.typingUntil = Date.now() + 3000;
    this.paintSubtitle();
    if (this.typingTimer !== null) window.clearTimeout(this.typingTimer);
    this.typingTimer = window.setTimeout(() => {
      this.typingTimer = null;
      this.typingUntil = 0;
      this.paintSubtitle();
    }, 3000);
  }

  /// Header subtitle: removal state wins over the typing hint, otherwise the
  /// default encryption line.
  private paintSubtitle(): void {
    const subtitle = this.root.querySelector<HTMLElement>("#direct-subtitle");
    if (!subtitle) return;
    if (this.removedByPeer !== null) {
      subtitle.textContent = t("对方已删除你 · 消息无法送达");
    } else if (this.removedByMe) {
      subtitle.textContent = t("你已删除对方 · 消息无法送达");
    } else if (this.typingUntil > Date.now()) {
      subtitle.textContent = t("对方正在输入…");
    } else {
      subtitle.textContent = t("端到端加密 · 已添加联系人");
    }
  }

  /// Show the "peer removed you" state: a banner with a re-add action, a
  /// sealed composer, and a header subtitle that no longer claims we are friends.
  /// The same treatment covers "you removed the peer" so the retained chat can
  /// be read from the contacts page.
  private paintRemovedBanner(): void {
    const banner = this.root.querySelector<HTMLElement>("#direct-removed-banner");
    const editor = this.root.querySelector<HTMLElement>("#direct-input");
    const removedByPeer = this.removedByPeer !== null;
    const removed = removedByPeer || this.removedByMe;
    this.paintSubtitle();
    if (editor) {
      editor.contentEditable = removed ? "false" : "true";
      editor.setAttribute(
        "data-placeholder",
        removedByPeer
          ? t("对方已删除你，无法发送消息")
          : this.removedByMe
            ? t("你已删除对方，无法发送消息")
            : t("写点什么，或把文件/图片拖进窗口…"),
      );
    }
    if (banner) {
      banner.hidden = !removed;
      if (removed) {
        banner.innerHTML = removedByPeer
          ? `<span class="removed-banner-icon" aria-hidden="true">!</span><div class="removed-banner-body"><strong>${t("对方已删除你")}</strong><span>${t("你发送的消息对方不会收到。重新添加对方后可继续聊天，本机聊天记录会保留。")}</span></div><button class="outline" data-action="direct-readd" data-peer="${escapeHtml(this.peer)}" data-address="${escapeHtml(this.address)}" data-name="${escapeHtml(this.name)}">${t("重新添加")}</button>`
          : `<span class="removed-banner-icon" aria-hidden="true">!</span><div class="removed-banner-body"><strong>${t("你已删除对方")}</strong><span>${t("你发送的消息对方不会收到。重新添加对方后可继续聊天，本机聊天记录会保留。")}</span></div><button class="outline" data-action="direct-readd" data-peer="${escapeHtml(this.peer)}" data-address="${escapeHtml(this.address)}" data-name="${escapeHtml(this.name)}">${t("重新添加")}</button>`;
      } else {
        banner.innerHTML = "";
      }
    }
    this.root.classList.toggle("is-removed-by-peer", removed);
  }

  private applyInfo(): void {
    const side = this.root.querySelector<HTMLElement>("#direct-side");
    if (!side) return;
    side.classList.toggle("collapsed", !this.infoOpen);
    side.style.setProperty("--side-width", `${this.infoWidth}px`);
    side.setAttribute("aria-label", this.infoOpen ? t("收起联系人信息") : t("展开联系人信息"));
  }

  /// Drag the left edge; the width is clamped and saved once on release.
  private startInfoResize(event: PointerEvent): void {
    const handle = event.target as HTMLElement | null;
    if (!handle?.classList.contains("side-resizer") || !this.infoOpen) return;
    const side = this.root.querySelector<HTMLElement>("#direct-side");
    if (!side) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = this.infoWidth;
    handle.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      this.infoWidth = Math.min(420, Math.max(240, Math.round(startWidth + startX - e.clientX)));
      side.style.setProperty("--side-width", `${this.infoWidth}px`);
    };
    const finish = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("pointercancel", finish);
      void writeUiPref(
        DIRECT_INFO_PREF,
        serializeInfoPanel({ open: this.infoOpen, width: this.infoWidth }),
      );
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
  }

  get infoVisible(): boolean {
    return this.infoOpen;
  }

  toggleInfo(): void {
    this.infoOpen = !this.infoOpen;
    this.applyInfo();
    void writeUiPref(
      DIRECT_INFO_PREF,
      serializeInfoPanel({ open: this.infoOpen, width: this.infoWidth }),
    );
  }

  private async loadInfoPrefs(): Promise<void> {
    const prefs = parseInfoPanel(await readUiPref(DIRECT_INFO_PREF));
    this.infoOpen = prefs.open;
    // Stored widths may come from an older build with a smaller floor; clamp
    // so the sidebar content always fits when expanded.
    this.infoWidth = Math.min(420, Math.max(240, Math.round(prefs.width)));
    // Narrow windows no longer collapse the drawer behind the user's back:
    // the layout floats an open drawer over the chat (style.css container
    // query), so the stored preference is preserved as-is.
    this.applyInfo();
  }

  private async loadInfoFlags(): Promise<void> {
    if (!isTauri() || !this.peer) return;
    const peer = this.peer,
      generation = this.generation;
    try {
      const list =
        await invoke<{ id: string; kind: string; muted: boolean; pinned: boolean }[]>(
          "v1_list_conversations",
        );
      const row = list.find((item) => item.kind === "direct" && item.id === peer);
      if (generation !== this.generation || !row) return;
      this.infoMuted = row.muted;
      this.infoPinned = row.pinned;
      this.paintInfoChecks();
    } catch {
      /* keep the last known state */
    }
  }

  /// Full rebuild only on conversation switch; ticks are updated in place.
  paintInfo(): void {
    const name = this.root.querySelector<HTMLElement>("#direct-info-name");
    if (name) name.textContent = this.displayName();
    const host = this.root.querySelector<HTMLElement>("#direct-info-avatar");
    if (host) {
      const avatar = messageAvatar(this.peer || "self", this.displayName());
      avatar.id = "direct-info-avatar";
      host.replaceWith(avatar);
    }
    const prefs = this.root.querySelector<HTMLElement>("#direct-info-prefs");
    if (prefs) {
      const panel = new ChatInfoPanel();
      prefs.replaceChildren(
        panel.check("direct-info-muted", t("消息免打扰"), this.infoMuted),
        panel.check("direct-info-pinned", t("置顶会话"), this.infoPinned),
      );
    }
    const actions = this.root.querySelector<HTMLElement>("#direct-info-actions");
    if (actions) {
      const panel = new ChatInfoPanel();
      actions.replaceChildren(panel.action(t("清空聊天记录"), "direct-clear-history", true));
    }
    this.paintInfoChecks();
    this.paintSearchResults();
  }

  private paintInfoChecks(): void {
    const name = this.root.querySelector<HTMLElement>("#direct-info-name");
    if (name) name.textContent = this.displayName();
    const muted = this.root.querySelector<HTMLInputElement>("#direct-info-muted");
    if (muted) muted.checked = this.infoMuted;
    const pinned = this.root.querySelector<HTMLInputElement>("#direct-info-pinned");
    if (pinned) pinned.checked = this.infoPinned;
    const presence = this.root.querySelector<HTMLElement>("#direct-info-presence");
    if (presence) presence.textContent = this.presenceLabel ?? "";
  }

  private async setInfoFlag(kind: "muted" | "pinned", value: boolean): Promise<void> {
    if (!this.peer) return;
    try {
      await invoke(kind === "muted" ? "v1_set_conversation_muted" : "v1_set_conversation_pinned", {
        kind: "direct",
        id: this.peer,
        [kind]: value,
      });
      if (kind === "muted") this.infoMuted = value;
      else this.infoPinned = value;
      this.paintInfoChecks();
      this.onChange();
    } catch (error) {
      this.status("#direct-error", trError(error, t("无法更新会话设置")));
    }
  }

  toggleFind(): void {
    const box = this.root.querySelector<HTMLElement>("#direct-info-search");
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden) this.root.querySelector<HTMLInputElement>("#direct-search-query")?.focus();
  }

  async runSearch(): Promise<void> {
    if (!this.peer || !isTauri()) return;
    const input = this.root.querySelector<HTMLInputElement>("#direct-search-query");
    const query = input?.value.trim() ?? "";
    if (!query) return;
    const peer = this.peer,
      generation = this.generation;
    const status = this.root.querySelector<HTMLElement>("#direct-search-status");
    if (status) status.textContent = t("搜索中…");
    try {
      const results = await invoke<DirectMessage[]>("v1_search_direct", {
        peer,
        query,
        category: "all",
        limit: 50,
        offset: 0,
      });
      if (generation !== this.generation) return;
      this.searchResults = results;
      this.paintSearchResults();
    } catch (error) {
      if (generation === this.generation && status)
        status.textContent = trError(error, t("搜索失败"));
    }
  }

  private paintSearchResults(): void {
    const list = this.root.querySelector<HTMLUListElement>("#direct-search-results");
    if (!list) return;
    list.replaceChildren();
    for (const message of this.searchResults) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.className = "search-result";
      button.dataset.action = "direct-jump";
      button.dataset.id = message.id;
      const meta = document.createElement("small");
      meta.textContent = `${message.sender === this.peer ? this.displayName() : t("我")} · ${formatStamp(message.created_at)}`;
      const body = document.createElement("span");
      body.textContent = message.body;
      button.append(meta, body);
      item.append(button);
      list.append(item);
    }
    const status = this.root.querySelector<HTMLElement>("#direct-search-status");
    if (status)
      status.textContent = this.searchResults.length
        ? t("找到 {count} 条消息", { count: this.searchResults.length })
        : t("没有匹配的聊天记录");
  }

  /// Only this device loses the conversation; no wire message is sent.
  async clearHistory(): Promise<void> {
    if (!this.peer || !(await showConfirm(t("确定清空本机的聊天记录吗？对方的设备不受影响。")))) return;
    const peer = this.peer,
      generation = this.generation;
    try {
      const removed = await invoke<number>("v1_clear_direct_history", { peer });
      if (generation !== this.generation) return;
      this.messages = [];
      this.hasOlder = false;
      this.refreshBefore = null;
      this.offers = [];
      this.confirmedOffers.clear();
      this.searchResults = [];
      this.paint("bottom");
      this.paintSearchResults();
      this.onChange();
      workspace.notify(t("已清空本机的聊天记录（{count} 条）", { count: removed }));
    } catch (error) {
      this.status("#direct-error", trError(error, t("无法清空聊天记录")));
    }
  }

  /// Forwards selected messages one by one. Text carries the original sender
  /// and time; attachments are re-queued from the path resolved by the backend
  /// from the message id, never from a path supplied by the UI.
  private async sendForward(
    items: ForwardItem[],
    target: ForwardTarget,
    progress: (done: number, total: number) => void,
  ): Promise<void> {
    const partsOf = (item: ForwardItem): ForwardPart[] =>
      item.parts?.length
        ? item.parts
        : [
            item.kind === "file"
              ? {
                  kind: "file",
                  message_id: item.id,
                  file_name: item.file_name,
                  body: item.body,
                }
              : { kind: "text", text: item.body },
          ];
    const total = items.reduce((count, item) => count + partsOf(item).length, 0);
    let done = 0;
    const resolvePath = async (messageId: string): Promise<string> => {
      // The attachment lives in this conversation, so it is resolved here;
      // only the queue command depends on the target's kind.
      const source = await invoke<{ name: string; path: string } | null>(
        "v1_attachment_for_forward",
        { messageId },
      );
      if (!source) throw new Error(t("文件尚未接收完成或已被移动"));
      return source.path;
    };
    const queueText = async (body: string): Promise<void> => {
      if (target.kind === "direct") await invoke("v1_queue_direct", { peer: target.id, body });
      else await invoke("v1_queue_group", { groupId: target.id, body });
    };
    const queueFile = async (path: string): Promise<void> => {
      if (target.kind === "direct") await invoke("v1_queue_direct_file", { peer: target.id, path });
      else await invoke("v1_queue_group_file", { groupId: target.id, path });
    };
    const queueMixed = async (
      parts: ({ kind: "text"; text: string } | { kind: "image"; path: string })[],
    ): Promise<void> => {
      if (target.kind === "direct")
        await invoke("v1_queue_direct_mixed", { peer: target.id, parts });
      else await invoke("v1_queue_group_mixed", { groupId: target.id, parts });
    };

    for (const item of items) {
      const parts = partsOf(item);
      const label = `${t("转发自")} ${item.sender_name} · ${formatStamp(item.created_at)}`;
      const images = new Map<ForwardPart, string>();
      const files: string[] = [];
      for (const part of parts) {
        if (part.kind !== "file") continue;
        const path = await resolvePath(part.message_id);
        if (isImagePart(part)) images.set(part, path);
        else files.push(path);
      }
      if (images.size) {
        // Replay the whole bubble in one queue: text and pictures keep their
        // original order instead of arriving as separate messages.
        const mixed: ({ kind: "text"; text: string } | { kind: "image"; path: string })[] = [];
        let labelled = false;
        for (const part of parts) {
          if (part.kind === "text") {
            if (!part.text.trim()) continue;
            mixed.push({ kind: "text", text: labelled ? part.text : `${label}\n${part.text}` });
            labelled = true;
          } else {
            const path = images.get(part);
            if (path) mixed.push({ kind: "image", path });
          }
        }
        if (!labelled) mixed.unshift({ kind: "text", text: label });
        await queueMixed(mixed);
        for (const path of files) await queueFile(path);
      } else {
        // No pictures: one text message (never one message per piece) plus any
        // ordinary files, which cannot join a text bubble.
        const text = parts
          .filter((part): part is { kind: "text"; text: string } => part.kind === "text")
          .map((part) => part.text)
          .join("\n");
        if (text.trim()) await queueText(`${label}\n${text}`);
        for (const path of files) await queueFile(path);
      }
      done += parts.length;
      progress(done, total);
    }
  }

  clear(): void {
    this.forward.reset();
    this.voicePanel.dispose();
    disposeVoicePlayers();
    this.peer = "";
    this.generation++;
    this.offers = [];
    this.confirmedOffers.clear();
    this.staged = [];
    this.editorSnapshot = "";
    this.quoted = null;
    this.paintStaging();
    this.stopPolling();
    if (this.typingTimer !== null) { window.clearTimeout(this.typingTimer); this.typingTimer = null; }
    this.typingUntil = 0;
    this.typingSentAt = 0;
    this.removedByMe = false;
  }

  draft(value: string): void {
    if (this.peer) this.drafts.set(this.peer, stripImageMarkers(value, this.imageRefs()));
  }

  /// Called on every composer input so the marker-preserving snapshot tracks
  /// typed text as well; without it a re-render would restore a stale draft.
  captureEditor(input: HTMLElement): void {
    this.editorSnapshot = serializeEditor(input);
    this.draft(editorText(input));
    // Typing hint: one fire-and-forget frame per 2 s while the input has text.
    if (this.peer && this.removedByPeer === null && !this.removedByMe && editorText(input).trim()) {
      const now = Date.now();
      if (now - this.typingSentAt >= 2000) {
        this.typingSentAt = now;
        void invoke("v1_send_typing", { peer: this.peer, groupId: null }).catch(() => undefined);
      }
    }
  }

  private imageRefs(staged = this.staged): StagedImageRef[] {
    return staged
      .filter((item): item is Staged & { token: string } => item.image && !!item.token)
      .map((item) => ({
        token: item.token,
        path: item.path,
        name: item.name,
        preview: item.preview,
      }));
  }
  addressDraft(value: string): void {
    if (this.peer) this.addressDrafts.set(this.peer, value);
  }

  quote(messageId: string): void {
    const message = this.messages.find((item) => item.id === messageId);
    if (!message || message.recalled_at) return;
    const image = this.isImageMessage(message);
    if (message.kind === "file" && !image) return;
    const batch = image ? this.batches.get(message.id) : undefined;
    const preview = image
      ? batch && this.batchCaptions.get(batch)?.trim()
        ? previewOfDirect(this.batchCaptions.get(batch)!)
        : t("图片")
      : previewOfDirect(message.body);
    this.quoted = {
      id: batch ? (this.batchAnchors.get(batch) ?? message.id) : message.id,
      name: message.sender === this.peer ? this.name || t("对方") : t("我"),
      preview,
    };
    this.paintReplyBar();
    this.root.querySelector<HTMLTextAreaElement>("#direct-input")?.focus();
  }

  cancelQuote(): void {
    this.quoted = null;
    this.paintReplyBar();
  }

  private paintReplyBar(): void {
    const bar = this.root.querySelector<HTMLElement>("#direct-reply-bar");
    const text = this.root.querySelector<HTMLElement>("#direct-reply-text");
    if (!bar || !text) return;
    bar.hidden = !this.quoted;
    text.textContent = this.quoted ? `${t("引用")}${this.quoted.name}：${this.quoted.preview}` : "";
  }

  private isImageMessage(message: DirectMessage): boolean {
    return message.kind === "file" && /\.(png|jpe?g|gif|webp|bmp)$/i.test(message.file_name ?? "");
  }

  /// HEIC is accepted too: the sticker backend transcodes it on import. This
  /// stays separate from isImageMessage so previews keep their existing scope.
  private isStickerCandidate(message: DirectMessage): boolean {
    return (
      message.kind === "file" &&
      /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(message.file_name ?? "")
    );
  }

  async hide(): Promise<void> {
    if (!this.peer) return;
    const peer = this.peer,
      generation = this.generation;
    try {
      await invoke("v1_hide_direct", { peer });
      if (generation === this.generation) {
        this.clear();
        this.onChange();
        workspace.notify(t("已隐藏会话；收到新消息时会重新出现。"));
      }
    } catch {
      if (generation === this.generation) this.status("#direct-error", t("无法隐藏会话"));
    }
  }

  async saveAddress(): Promise<void> {
    const input = this.root.querySelector<HTMLInputElement>("#direct-info-address");
    if (!this.peer || !input) return;
    const peer = this.peer,
      generation = this.generation,
      address = input.value.trim();
    try {
      await invoke("v1_set_contact_address", { peer, address });
      if (generation === this.generation) {
        this.address = address;
        if (input.value.trim() === address) this.addressDrafts.delete(peer);
        this.status("#direct-info-address-status", t("地址已保存，正在尝试发送待发送消息…"));
      }
      let sent = 0;
      let failure = "";
      try {
        sent = await invoke<number>("v1_flush_direct", { peer });
      } catch (error) {
        failure = trError(error, t("发送未确认"));
      }
      if (generation === this.generation) {
        this.status(
          "#direct-info-address-status",
          failure
            ? `${failure}${t("。地址已保存，可稍后重试。")}`
            : sent > 0
              ? `${t("地址已保存，已发送")}${sent}${t("条待发送消息。")}`
              : t("地址已保存；当前没有待发送消息。"),
        );
        await this.load(false);
      }
    } catch (error) {
      if (generation === this.generation)
        this.status("#direct-info-address-status", trError(error, t("无法保存地址")));
    }
  }

  async send(): Promise<void> {
    const input = this.root.querySelector<HTMLElement>("#direct-input");
    const button = this.root.querySelector<HTMLButtonElement>('button[data-action="direct-send"]');
    if (!this.peer || !input || this.sending) return;
    // The live event may have been missed (window focused later, event dropped).
    // Re-read the durable marker so a stale page can never send to a peer that
    // removed us — the backend also refuses, but the UI must agree immediately.
    if (this.removedByPeer === null) {
      const currentPeer = this.peer;
      try {
        const at = await invoke<number | null>("v1_peer_removed_at", { peer: currentPeer });
        if (at !== null && currentPeer === this.peer) this.applyRemovedByPeer(at);
        else if (!this.removedByMe && currentPeer === this.peer) {
          // Re-check the local tombstone too: we may have deleted the peer in
          // another view since this chat was opened.
          const trust = await invoke<string | null>("v1_contact_trust_state", { peer: currentPeer });
          if (trust === "removed" && currentPeer === this.peer) {
            this.removedByMe = true;
            this.paintRemovedBanner();
          }
        }
      } catch {
        /* older backend without the signal: keep the cached state */
      }
    }
    if (this.removedByPeer !== null) {
      this.status("#direct-error", t("对方已删除你，无法发送消息"));
      return;
    }
    if (this.removedByMe) {
      this.status("#direct-error", t("你已删除对方，无法发送消息"));
      return;
    }
    const peer = this.peer,
      generation = this.generation,
      parts = editorParts(input),
      body = editorText(input);
    const staged = this.staged.slice();
    const imageRefs = this.imageRefs(staged);
    const plainBody = body;
    const replyTo = this.quoted?.id ?? null;
    if (!body.trim() && !staged.length) {
      this.status("#direct-error", t("请输入消息，或先添加图片/文件"));
      return;
    }
    this.sending = true;
    if (button) button.disabled = true;
    this.status("#direct-error", "");
    try {
      if (staged.length) {
        // Show an immediate, visible busy state before the blocking checksum
        // work; otherwise a small file looks frozen for several seconds.
        this.status("#direct-file-status", t("正在计算校验值…"), true);
        const images = staged.filter((item) => item.image);
        const files = staged.filter((item) => !item.image).map((item) => item.path);
        if (images.length) {
          const queueParts = editorQueueParts(parts, imageRefs);
          if (queueParts.filter((part) => part.kind === "image").length !== images.length) {
            this.status("#direct-error", t("图片节点已改变，请移除并重新添加图片"));
            return;
          }
          await invoke<DirectMessage[]>("v1_queue_direct_mixed", { peer, parts: queueParts });
        }
        for (const path of files)
          await invoke<DirectMessage>("v1_queue_direct_file", { peer, path });
        if (!images.length && plainBody.trim())
          await invoke<DirectMessage>("v1_queue_direct", { peer, body: plainBody, replyTo });
        this.staged = [];
        this.editorSnapshot = "";
        this.paintStaging();
        if (this.drafts.get(peer) === plainBody) this.drafts.set(peer, "");
        if (images.length || plainBody.trim()) {
          this.quoted = null;
          this.paintReplyBar();
        }
        if (generation === this.generation) {
          if (input.isConnected && editorText(input) === body) setEditorText(input, "");
          await this.load(false, true);
          this.onChangeConversations();
          this.status(
            "#direct-file-status",
            // Images are delivered straight away, so the "queued" hint only earns
            // its place when plain files (which need the peer to confirm) exist.
            files.length
              ? images.length
                ? `${t("已加入待发送：")}${images.length}${t("张图片")}${plainBody.trim() ? t("与文字") : ""}，${files.length}${t("个普通文件")}${t("（对方在线后自动发送）")}`
                : `${t("已加入待发送：")}${files.length}${t("个文件")}${plainBody.trim() ? "，文字已单独发送" : ""}${t("（对方在线后自动发送）")}`
              : "",
          );
        }
        return;
      }
      const message = await invoke<DirectMessage>("v1_queue_direct", { peer, body, replyTo });
      if (this.drafts.get(peer) === plainBody) this.drafts.set(peer, "");
      this.quoted = null;
      this.paintReplyBar();
      if (generation === this.generation) {
        if (input.isConnected && editorText(input) === body) setEditorText(input, "");
        if (!this.messages.some((item) => item.id === message.id)) {
          this.messages.push(message);
          this.messages.sort(compare);
        }
        this.paint("bottom");
        this.onChangeConversations();
      }
    } catch (error) {
      if (generation === this.generation)
        this.status("#direct-error", trError(error, t("无法保存待发送消息")));
    } finally {
      this.sending = false;
      if (button?.isConnected) button.disabled = false;
    }
  }

  /// Send an ephemeral window shake. No history row is created, so only the
  /// local capsule confirms it; the backend enforces the same cooldown.
  async shake(): Promise<void> {
    const button = this.root.querySelector<HTMLButtonElement>('button[data-action="direct-shake"]');
    if (!this.peer || !this.address || this.shaking) return;
    const peer = this.peer;
    this.shaking = true;
    if (button) button.disabled = true;
    try {
      await invoke("v1_send_shake", { peer, address: this.address });
    } catch (error) {
      this.status("#direct-error", trError(error, t("震屏未送达")));
    } finally {
      this.shaking = false;
      if (button?.isConnected) button.disabled = false;
    }
  }

  /// Mic button opens the three-stage voice panel. The panel owns recording,
  /// preview and send; this class only supplies the queue hook.
  async toggleVoice(): Promise<void> {
    if (!isTauri() || !this.peer) return;
    await this.voicePanel.toggle();
  }

  cancelVoice(): void {
    this.voicePanel.cancel();
  }

  private async queueVoice(clip: VoiceRecording): Promise<void> {
    const peer = this.peer;
    if (!peer) return;
    const generation = this.generation;
    const message = await invoke<DirectMessage>("v1_queue_voice", {
      peer,
      durationMs: clip.durationMs,
      bytes: Array.from(clip.bytes),
    });
    if (generation !== this.generation) return;
    if (!this.messages.some((item) => item.id === message.id)) {
      this.messages.push(message);
      this.messages.sort((a, b) => a.logical - b.logical);
    }
    this.paint("bottom");
    this.onChangeConversations();
  }

  /// Pick a local file with the system dialog; the backend keeps the path and reads the bytes.
  async pick(kind: "image" | "file"): Promise<void> {
    if (!isTauri() || !this.peer || this.attaching) return;
    this.attaching = true;
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        title: kind === "image" ? t("选择图片") : t("选择文件"),
        filters:
          kind === "image"
            ? [{ name: t("图片"), extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }]
            : undefined,
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      await this.stagePaths(paths);
    } catch (error) {
      this.status("#direct-error", trError(error, t("无法打开文件选择器")));
    } finally {
      this.attaching = false;
    }
  }

  async queueImages(paths: string[]): Promise<void> {
    if (!this.peer || this.attaching) return;
    if (!paths.length) return;
    await this.stagePaths(paths);
  }

  private async loadBatches(): Promise<void> {
    if (!isTauri() || !this.peer) return;
    try {
      const rows = await invoke<
        {
          message_id: string;
          batch_id: string;
          anchor_id: string;
          caption: string;
          mixed_content: { parts: MixedContentManifestPart[] } | null;
        }[]
      >("v1_image_batches", { kind: "direct", target: this.peer });
      this.batches.clear();
      this.batchCaptions.clear();
      this.batchAnchors.clear();
      this.batchContents.clear();
      for (const row of rows) {
        this.batches.set(row.message_id, row.batch_id);
        this.batchCaptions.set(row.batch_id, row.caption);
        this.batchAnchors.set(row.batch_id, row.anchor_id);
        // Rust sends `{ parts: [...] }`; guard the shape so a field change cannot
        // turn the bubble loop into "content is not iterable".
        if (Array.isArray(row.mixed_content?.parts)) {
          this.batchContents.set(row.batch_id, row.mixed_content!.parts);
        }
      }
    } catch {
      /* keep the previous grouping */
    }
  }

  /// Files dropped onto the window are queued in arrival order.
  async queuePaths(paths: string[]): Promise<void> {
    // A drop or pick that is all images becomes one bubble, same as the image button.
    if (paths.length && paths.every((path) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(path))) {
      await this.queueImages(paths);
      return;
    }
    if (!this.peer || this.attaching) return;
    this.attaching = true;
    try {
      for (const path of paths) await this.queuePath(path);
    } finally {
      this.attaching = false;
    }
  }

  private async queuePath(path: string): Promise<void> {
    const peer = this.peer,
      generation = this.generation;
    this.status("#direct-file-status", t("正在计算校验值…"), true);
    try {
      const message = await invoke<DirectMessage>("v1_queue_direct_file", { peer, path });
      if (generation !== this.generation) return;
      if (!this.messages.some((item) => item.id === message.id)) {
        this.messages.push(message);
        this.messages.sort(compare);
      }
      this.paint("bottom");
      this.onChangeConversations();
      this.status(
        "#direct-file-status",
        `${t("已加入待发送：")}${message.file_name ?? message.body}${t("（对方在线后自动发送）")}`,
      );
    } catch (error) {
      if (generation === this.generation)
        this.status("#direct-file-status", trError(error, t("无法加入文件")));
    }
  }

  /// Puts picked, dropped or pasted files into the composer staging area so the user
  /// can review thumbnails and mix them with text before anything is queued.
  async stagePaths(paths: string[]): Promise<void> {
    if (!isTauri() || !this.peer || !paths.length) return;
    this.attaching = true;
    this.status("#direct-file-status", t("正在准备预览…"));
    try {
      for (const path of paths) {
        if (this.staged.some((item) => item.path === path)) continue;
        const name = path.split(/[\\/]/).pop() ?? path;
        const image = /\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
        let preview: string | null = null;
        if (image) preview = await invoke<string>("v1_local_preview", { path }).catch(() => null);
        let token: string | null = null;
        if (image) {
          const input = this.root.querySelector<HTMLElement>("#direct-input");
          if (input) {
            let marker = "";
            do {
              marker = `【${t("图片")}${++this.markerSequence}】`;
            } while (
              input.textContent?.includes(marker) ||
              this.staged.some((item) => item.token === marker)
            );
            token = marker;
            insertImageNode(input, createImageNode(input.ownerDocument, marker, name, preview));
            this.editorSnapshot = serializeEditor(input);
            this.draft(editorText(input));
          }
          this.staged.push({ path, name, image, preview, token });
        } else if (!this.staged.some((item) => item.path === path)) {
          this.staged.push({ path, name, image, preview });
        }
      }
      this.paintStaging();
      this.status(
        "#direct-file-status",
        this.staged.length
          ? `${t("已添加")}${this.staged.length}${t("个附件：图片已插入光标位置，点「发送」一起发出。")}`
          : "",
      );
    } finally {
      this.attaching = false;
    }
  }

  /// Inserts a saved sticker at the caret like a built-in emoji: repeatable,
  /// mixable with typed text, and sent together on Send. Unlike stagePaths this
  /// must never de-duplicate by path — the same sticker may appear many times.
  async insertSticker(path: string, label: string): Promise<void> {
    if (!isTauri() || !this.peer) return;
    const input = this.root.querySelector<HTMLElement>("#direct-input");
    if (!input) return;
    const preview = await invoke<string>("v1_local_preview", { path }).catch(() => null);
    let marker = "";
    do {
      marker = `【${t("图片")}${++this.markerSequence}】`;
    } while (
      input.textContent?.includes(marker) ||
      this.staged.some((item) => item.token === marker)
    );
    insertImageNode(input, createImageNode(input.ownerDocument, marker, label, preview));
    this.staged.push({ path, name: label, image: true, preview, token: marker });
    this.editorSnapshot = serializeEditor(input);
    this.draft(editorText(input));
    // Show a sticker-specific hint; the generic file wording made a saved
    // emoji look like an attachment rather than something typed in the input.
    this.status(
      "#direct-file-status",
      `${t("已插入表情")}${this.staged.filter((item) => item.image).length}${t("个，可继续输入文字或其他表情，点发送一起发出。")}`,
    );
  }

  unstage(index: number): void {
    if (index < 0 || index >= this.staged.length) return;
    const [item] = this.staged.splice(index, 1);
    const input = this.root.querySelector<HTMLElement>("#direct-input");
    if (item.token && input) removeImageNode(input, item.token);
    if (input) {
      this.editorSnapshot = serializeEditor(input);
      this.draft(editorText(input));
    }
    this.paintStaging();
    this.status(
      "#direct-file-status",
      this.staged.length ? `${t("还剩")}${this.staged.length}${t("个附件")}` : t("已清空附件"),
    );
  }

  moveImage(index: number, direction: -1 | 1): void {
    const item = this.staged[index];
    const input = this.root.querySelector<HTMLElement>("#direct-input");
    if (!item?.token || !input) return;
    moveImageNode(input, item.token, direction);
    this.editorSnapshot = serializeEditor(input);
    this.paintStaging();
  }

  /** Node-level controls rendered inside the composer. */
  unstageByToken(token: string): void {
    const index = this.staged.findIndex((item) => item.token === token);
    if (index >= 0) this.unstage(index);
  }

  moveByToken(token: string, direction: -1 | 1): void {
    const index = this.staged.findIndex((item) => item.token === token);
    if (index >= 0) this.moveImage(index, direction);
  }

  private paintStaging(): void {
    const box = this.root.querySelector<HTMLElement>("#direct-staging");
    if (!box) return;
    const files = this.staged
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !item.image);
    box.hidden = files.length === 0;
    if (!files.length) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML =
      files
        .map(
          ({ item, index }) =>
            `<div class="staged-item is-file" title="${escapeHtml(item.name)}"><span class="staged-name">${escapeHtml(item.name)}</span><button type="button" class="staged-remove" data-action="direct-unstage" data-index="${index}" aria-label="${t("移除")}${escapeHtml(item.name)}">×</button></div>`,
        )
        .join("") + `<span class="staged-hint">${t("普通文件单独确认接收")}</span>`;
  }

  /// Opens one completed attachment in the global workspace panel. The workspace
  /// owns the tab and reloads content from the message id, so the layout survives
  /// page changes and restarts.
  openPreview(message: DirectMessage): void {
    if (!isTauri() || message.kind !== "file" || message.file_status !== "completed") return;
    workspace.open({
      kind: "direct-file",
      messageId: message.id,
      name: message.file_name ?? message.body,
    });
  }

  /// Resolver entry used by the workspace for live opens and restored tabs.
  async loadWorkspaceFile(source: { messageId: string; name: string }): Promise<LoadedTab> {
    try {
      return await this.loadPreview(source.messageId, source.name);
    } catch (error) {
      return { kind: "error", message: trError(error, t("无法读取该文件")) };
    }
  }

  private async loadPreview(messageId: string, name: string): Promise<LoadedTab> {
    const kind = previewKind(name);
    if (kind === "image") {
      const preview = await invoke<{ name: string; data_url: string } | null>(
        "v1_read_attachment",
        { messageId },
      );
      if (!preview) return { kind: "unsupported", reason: t("图片过大或无法读取，未能预览") };
      this.previews.set(messageId, preview.data_url);
      return { kind: "image", src: preview.data_url };
    }
    if (kind === "pdf") {
      const bytes = await invoke<ArrayBuffer>("v1_attachment_bytes", { messageId });
      return { kind: "pdf", bytes };
    }
    if (kind === "other") {
      const plugin = await invoke<{ plugin_id: string; entry: string; max_bytes: number; timeout_ms: number } | null>(
        "v1_plugin_preview",
        { fileName: name },
      );
      if (!plugin)
        return {
          kind: "unsupported",
          reason: t(
            "该类型暂不支持内置预览；可用“用默认程序打开”或“打开所在目录”，安装预览插件后也可在此查看。",
          ),
        };
      const data = await invoke<string>("v1_attachment_base64", { messageId });
      return {
        kind: "plugin",
        url: pluginUrl(plugin.plugin_id, plugin.entry),
        bytes: base64ToBytes(data),
        timeoutMs: plugin.timeout_ms,
      };
    }
    const preview = await invoke<TextPreview | null>("v1_read_text_attachment", { messageId });
    if (!preview)
      return { kind: "unsupported", reason: t("文件过大、不是文本或无法读取，未能预览") };
    const textKind =
      preview.kind === "markdown" ? "markdown" : preview.kind === "html" ? "html" : "text";
    return { kind: textKind, text: preview.text };
  }

  /// Click behaviour for a completed file bubble, governed by the workspace setting.
  private activateFile(message: DirectMessage): void {
    if (message.kind !== "file" || message.file_status !== "completed") return;
    if (this.fileOpenMode === "system") {
      void this.openWithSystem(message);
      return;
    }
    this.openPreview(message);
  }

  async openSystemById(messageId: string): Promise<void> {
    try {
      await invoke("v1_open_attachment", { messageId });
    } catch (error) {
      const text = trError(error, t("无法打开文件"));
      this.status("#direct-file-status", text);
      workspace.notify(text);
    }
  }

  private openWithSystem(message: DirectMessage): Promise<void> {
    return this.openSystemById(message.id);
  }

  private forwardItem(message: DirectMessage): ForwardItem {
    return {
      id: message.id,
      sender_name: message.sender === this.peer ? this.displayName() : t("我"),
      created_at: message.created_at,
      body: message.body,
      kind: message.kind === "file" ? "file" : "text",
      file_name: message.file_name,
      parts:
        message.kind === "file"
          ? [
              {
                kind: "file",
                message_id: message.id,
                file_name: message.file_name,
                body: message.body,
              },
            ]
          : [{ kind: "text", text: message.body }],
    };
  }

  /// A mixed image+text bubble is one selectable item: every image message in
  /// the batch plus its typed text travel together, so forwarding can never
  /// send just the picture the user right-clicked. `id` is the bubble anchor,
  /// which is also the row id used by selection mode.
  private forwardItemById(id: string): ForwardItem | null {
    const message = this.messages.find((item) => item.id === id);
    if (!message) return null;
    const batch = this.batches.get(id);
    if (!batch) return this.forwardItem(message);
    const anchorId = this.batchAnchors.get(batch) ?? id;
    const anchor = this.messages.find((item) => item.id === anchorId) ?? message;
    const images = this.messages.filter((item) => this.batches.get(item.id) === batch);
    const manifest = this.batchContents.get(batch);
    const parts: ForwardPart[] = manifest
      ? partsFromManifest(manifest, (messageId) => this.messages.find((item) => item.id === messageId) ?? null)
      : partsFromBatch(
          this.batchCaptions.get(batch) ?? "",
          images.map((item) => ({ id: item.id, file_name: item.file_name, body: item.body })),
        );
    if (!parts.length) return this.forwardItem(message);
    return {
      id: anchorId,
      sender_name: anchor.sender === this.peer ? this.displayName() : t("我"),
      created_at: anchor.created_at,
      body: partsText(parts) || anchor.body,
      kind: "file",
      file_name: null,
      parts,
    };
  }

  private async copyForwardItems(items: ForwardItem[]): Promise<void> {
    const text = items
      .map((item) =>
        item.parts?.length
          ? partsCopyText(item.parts, t("文件"))
          : item.kind === "file"
            ? `[${t("文件")}] ${item.file_name ?? item.body}`
            : item.body,
      )
      .join("\n");
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      workspace.notify(t("复制失败"));
    }
  }

  /// Deleting a selected bubble removes every message that paints it, so a
  /// mixed bubble never leaves orphaned images behind.
  private async deleteLocalMany(ids: string[]): Promise<void> {
    if (!isTauri() || !ids.length) return;
    const expanded = new Set<string>();
    for (const id of ids) {
      const batch = this.batches.get(id);
      if (!batch) {
        expanded.add(id);
        continue;
      }
      for (const item of this.messages) {
        if (this.batches.get(item.id) === batch) expanded.add(item.id);
      }
    }
    await invoke("v1_delete_messages", { kind: "direct", id: this.peer, ids: [...expanded] });
    // Evict synchronously so the selected bubbles vanish on this tick; the
    // load-time stale sweep misses rows beyond the refreshed window's newest.
    const removed = new Set(expanded);
    this.messages = this.messages.filter((message) => !removed.has(message.id));
    this.paint("auto");
    await this.load();
  }

  /// Text bubble menu: withdraw inside the two-minute window, copy otherwise.
  private textMenu(event: MouseEvent, message: DirectMessage): void {
    const items = recallItems(message.sender !== this.peer, this.canRecall(message), () => {
      void this.recall(message);
    });
    items.push({
      label: t("多选消息"),
      run: () => {
        this.forward.begin(message.id);
      },
    });
    items.push({
      label: t("复制文字"),
      run: () => {
        void navigator.clipboard?.writeText(message.body).catch(() => {});
      },
    });
    items.push({
      label: t("删除"),
      danger: true,
      run: () => {
        void this.deleteLocal(message.id);
      },
    });
    showContextMenu(event, items);
  }

  /// Deletes this message from the local record only.
  async deleteLocal(messageId: string): Promise<void> {
    if (!isTauri()) return;
    try {
      await invoke("v1_delete_messages", { kind: "direct", id: this.peer, ids: [messageId] });
      // Drop the bubble from the in-memory cache immediately. The stale sweep
      // in loadNow only evicts rows inside the *refreshed* [oldest, newest]
      // window; when the deleted row was the newest one (a merged-forward
      // card usually is), the new upper bound moves back and the stale row
      // falls outside the window — it stayed painted until reopening the chat.
      this.messages = this.messages.filter((message) => message.id !== messageId);
      this.paint("auto");
      // Refresh the current window, not the older page: `load(true)` paged
      // backwards and never re-read the deleted bubble from the backend.
      await this.load();
    } catch (error) {
      workspace.notify(trError(error, t("删除失败")));
    }
  }

  /// File bubbles offer a clearly-labelled local-record delete with confirmation,
  /// distinct from recall (which also cancels an unsent transfer).
  private async confirmDeleteFile(messageId: string): Promise<void> {
    if (!(await showConfirm(t("确定删除这条文件的本机聊天记录吗？对方不受影响，已下载的文件也不会被删除。")))) {
      return;
    }
    await this.deleteLocal(messageId);
  }

  private canRecall(message: DirectMessage): boolean {
    if (message.sender === this.peer || message.recalled_at) return false;
    // An unfinished file never reached the peer, so the 2-minute window does not apply.
    if (message.kind === "file" && message.file_status !== "completed") return true;
    return Date.now() / 1000 - message.created_at <= 120;
  }

  async recall(message: DirectMessage): Promise<void> {
    if (!isTauri()) return;
    try {
      const result = await invoke<string>("v1_recall_message", {
        kind: "direct",
        id: message.id,
        groupId: null,
      });
      if (result === "recalled") {
        message.recalled_at = Math.floor(Date.now() / 1000);
        message.body = " ";
        this.paint("auto");
        this.onChangeConversations();
      } else if (result === "too_late") {
        this.status("#direct-file-status", t("超过 2 分钟，不能再撤回"));
      } else if (result === "missing") {
        this.status("#direct-file-status", t("这条消息已经不存在"));
      }
    } catch (error) {
      this.status("#direct-file-status", trError(error, t("撤回失败")));
    }
  }

  /// Voice is a file under the hood, but "open with default app" makes no sense
  /// for a clip. Offer only the actions that matter for a voice message.
  private voiceMenu(event: MouseEvent, message: DirectMessage): void {
    const items = [
      ...recallItems(message.sender !== this.peer, this.canRecall(message), () => {
        void this.recall(message);
      }),
      {
        label: t("多选消息"),
        run: () => {
          this.forward.begin(message.id);
        },
      },
      {
        label: t("删除"),
        danger: true,
        run: () => {
          void this.deleteLocal(message.id);
        },
      },
    ];
    showContextMenu(event, items);
  }

  /// Right-click on a file bubble: open with the default app, reveal it, or preview it.
  private fileMenu(event: MouseEvent, message: DirectMessage): void {
    const name = message.file_name ?? message.body;
    if (message.file_status !== "completed") {
      const items = [];
      if (message.sender !== this.peer && this.canRecall(message)) {
        items.push({
          label: t("撤回并取消发送"),
          danger: true,
          run: () => {
            void this.recall(message);
          },
        });
      }
      items.push({ label: t("文件尚未接收完成"), run: () => {} });
      items.push({
        label: t("删除（仅本机记录）"),
        danger: true,
        run: () => {
          void this.confirmDeleteFile(message.id);
        },
      });
      showContextMenu(event, items);
      return;
    }
    showContextMenu(event, [
      {
        label: t("多选消息"),
        run: () => {
          this.forward.begin(message.id);
        },
      },
      {
        label: t("用默认程序打开"),
        run: () => {
          void this.openWithSystem(message);
        },
      },
      {
        label: t("打开所在目录"),
        run: () => {
          void this.reveal(message.id);
        },
      },
      {
        label: t("预览"),
        run: () => {
          this.openPreview(message);
        },
      },
      ...(this.isStickerCandidate(message)
        ? [
            {
              label: t("添加到表情"),
              run: () => {
                void this.addStickerFrom(message.id);
              },
            },
          ]
        : []),
      {
        label: t("复制文件名"),
        run: () => {
          void navigator.clipboard?.writeText(name).catch(() => {});
        },
      },
      {
        label: t("删除（仅本机记录）"),
        danger: true,
        run: () => {
          void this.confirmDeleteFile(message.id);
        },
      },
      ...(this.canRecall(message)
        ? [
            {
              label: t("撤回（已接收的文件保留）"),
              danger: true,
              run: () => {
                void this.recall(message);
              },
            },
          ]
        : []),
    ]);
  }

  /// Menu for the whole mixed bubble: text and pictures are one message, so
  /// copying, selecting and deleting act on all of them together.
  private batchMenu(event: MouseEvent, anchor: DirectMessage): void {
    const item = this.forwardItemById(anchor.id);
    const ids = item?.parts?.length ? partsMessageIds(item.parts) : [];
    const text = item?.parts?.length ? partsText(item.parts) : anchor.body;
    const items: ContextItem[] = [
      {
        label: t("多选消息"),
        run: () => {
          this.forward.begin(anchor.id);
        },
      },
    ];
    if (text.trim()) {
      items.push({
        label: t("复制文字"),
        run: () => {
          void navigator.clipboard?.writeText(text).catch(() => {});
        },
      });
    }
    items.push({
      label: t("删除"),
      danger: true,
      run: () => {
        void this.deleteLocalMany(ids.length ? ids : [anchor.id]);
      },
    });
    showContextMenu(event, items);
  }


  async addStickerFrom(messageId: string): Promise<void> {
    if (!isTauri()) return;
    try {
      const name = await invoke<string>("v1_add_sticker_from_message", { messageId });
      // The picker keeps its own listing cache; tell it to re-read the folder.
      this.root.dispatchEvent(new CustomEvent("stickers-changed", { detail: { name } }));
      workspace.notify(t("已加入我的表情。"));
    } catch (error) {
      workspace.notify(trError(error, t("无法添加到表情")));
    }
  }

  /// Open a received file with the system default application.
  async openById(messageId: string): Promise<void> {
    const message = this.messages.find((item) => item.id === messageId);
    if (!message) return;
    await this.openWithSystem(message);
  }

  async reveal(messageId: string): Promise<void> {
    if (!isTauri()) return;
    try {
      await invoke("v1_reveal_attachment", { messageId });
    } catch (error) {
      const text = trError(error, t("无法打开文件所在目录"));
      this.status("#direct-file-status", text);
      workspace.notify(text);
    }
  }

  openPreviewById(id: string): void {
    const message = this.messages.find((item) => item.id === id);
    if (message) this.openPreview(message);
  }

  private onChangeConversations(): void {
    this.root.dispatchEvent(new CustomEvent("conversations-changed"));
  }

  async open(peer: string, name: string): Promise<void> {
    if (!isTauri()) return;
    this.stopPolling();
    const generation = ++this.generation;
    await invoke("v1_open_direct", { peer });
    if (generation !== this.generation) return;
    this.peer = peer;
    this.name = name;
    try {
      const contacts =
        await invoke<{ fingerprint: string; display_name: string; remark: string | null }[]>(
          "v1_list_contacts",
        );
      const contact = contacts.find((item) => item.fingerprint === peer);
      if (contact) this.name = contact.remark || contact.display_name;
    } catch {
      /* the caller's name is a good fallback */
    }
    this.messages = [];
    this.address = "";
    this.hasOlder = false;
    this.refreshBefore = null;
    this.quoted = null;
    this.loading = false;
    this.previews.clear();
    this.previewPending.clear();
    this.offers = [];
    this.confirmedOffers.clear();
    this.staged = [];
    this.editorSnapshot = "";
    this.paintStaging();
    this.onChange();
    try {
      const address = await invoke<string | null>("v1_contact_address", { peer });
      if (generation === this.generation) {
        this.address = address ?? "";
        const input = this.root.querySelector<HTMLInputElement>("#direct-info-address");
        if (input && document.activeElement !== input)
          input.value = this.addressDrafts.get(peer) ?? this.address;
      }
    } catch {
      this.status("#direct-info-address-status", t("无法读取联系人地址"));
    }
    // Detect the "peer removed us" tombstone and paint the banner. History stays
    // readable, but the composer is sealed until the contact is re-added.
    let removedAt: number | null = null;
    try {
      removedAt = await invoke<number | null>("v1_peer_removed_at", { peer });
    } catch {
      /* older backend: no removal signal support */
    }
    // Also learn when WE removed the peer (tombstoned contact, no peer marker),
    // so the retained chat can be opened read-only from the contacts page.
    let removedByMe = false;
    if (removedAt === null) {
      try {
        const trust = await invoke<string | null>("v1_contact_trust_state", { peer });
        removedByMe = trust === "removed";
      } catch {
        /* older backend: treat as an active contact */
      }
    }
    if (generation === this.generation) {
      this.removedByMe = removedByMe;
      this.applyRemovedByPeer(removedAt);
    }
    await this.load(false, true);
    // The first page can come back empty when the open call and the history query
    // race the backend's session setup. One delayed retry fills the pane without
    // touching genuinely empty conversations.
    if (!this.messages.length && generation === this.generation) {
      window.setTimeout(() => {
        if (generation === this.generation && !this.messages.length) {
          void this.load(false, true);
        }
      }, 300);
    }
    if (!this.address)
      this.status(
        "#direct-info-address-status",
        t("尚未记录对方地址：消息会一直显示“待发送”，请填入对方 IP:端口并保存地址。"),
      );
    void this.loadOffers();
    void this.loadInfoPrefs();
    void this.loadInfoFlags();
    this.paintInfo();
    this.startPolling();
  }

  private startPolling(): void {
    this.stopPolling();
    this.poll = window.setInterval(() => {
      if (!document.hidden) {
        void this.load(false);
        void this.loadOffers();
      }
    }, POLL_INTERVAL);
  }

  private stopPolling(): void {
    if (this.poll !== null) {
      window.clearInterval(this.poll);
      this.poll = null;
    }
  }

  /// Public entry: queue the read behind any in-flight load so a refresh after
  /// a local write always runs and picks up the new message.
  async load(older = false, initial = false): Promise<void> {
    const run = () => this.loadNow(older, initial);
    this.loadTail = this.loadTail.then(run, run);
    return this.loadTail;
  }

  private async loadNow(older = false, initial = false): Promise<void> {
    if (!isTauri() || !this.peer || this.loading) return;
    void this.refreshAddress();
    const peer = this.peer,
      generation = this.generation;
    const first = this.messages[0];
    const before: Cursor | null = older && first ? cursorOf(first) : null;
    if (older && !before) return;
    this.loading = true;
    try {
      const batch = await invoke<DirectMessage[]>("v1_list_direct", { peer, limit: 200, before });
      if (generation !== this.generation || peer !== this.peer) return;
      let historical: DirectMessage[] = [];
      if (!older && !initial && this.refreshBefore && first) {
        historical = await invoke<DirectMessage[]>("v1_list_direct", {
          peer,
          limit: 200,
          before: this.refreshBefore,
        });
        if (generation !== this.generation || peer !== this.peer) return;
      }
      if (!older) {
        const tail = (historical.length ? historical : batch).at(-1);
        this.refreshBefore = first && tail && compare(first, tail) < 0 ? cursorOf(tail) : null;
      }
      const fetched = [...batch, ...historical];
      // A local delete removes the row from the DB, but the old merge kept every
      // cached bubble forever — the pane only refreshed after switching away and
      // back. Drop cached rows that the backend no longer returns *inside the
      // range we just fetched*, while preserving manually paged older history
      // and optimistic local sends newer than the fetched window.
      const fetchedIds = new Set(fetched.map((message) => message.id));
      const sortedFetched = [...fetched].sort(compare);
      const oldest = sortedFetched[0];
      const newest = sortedFetched.at(-1);
      const stale = (message: DirectMessage): boolean =>
        !!oldest && !!newest &&
        compare(message, oldest) >= 0 && compare(message, newest) <= 0 &&
        !fetchedIds.has(message.id);
      const kept = fetched.length === 0 && !older
        ? []
        : this.messages.filter((message) => !fetchedIds.has(message.id) && !stale(message));
      const merged = new Map(kept.map((message) => [message.id, message]));
      for (const message of fetched) merged.set(message.id, message);
      const next = [...merged.values()].sort(compare);
      const changed = !sameMessages(next, this.messages);
      this.messages = next;
      if (this.pruneConfirmedOffers()) this.paintOffers();
      await this.loadBatches();
      if (older || initial) this.hasOlder = batch.length === 200;
      if (changed || older || initial) this.paint(initial ? "bottom" : older ? "preserve" : "auto");
    } catch {
      if (generation === this.generation) this.status("#direct-error", t("无法读取单聊记录"));
    } finally {
      // Release the guard unconditionally. Reopening a conversation bumps
      // `generation`, and the old `generation === this.generation` check then left
      // `loading` stuck true for good: every later load returned immediately and
      // the history pane stayed empty until the whole view was rebuilt.
      this.loading = false;
    }
  }

  /// Jump to a message, paging older history until it is in memory.
  async jumpTo(messageId: string): Promise<void> {
    if (!messageId) return;
    const found = () => this.messages.find((item) => item.id === messageId);
    await loadUntilFound(
      () => !!found(),
      () => this.hasOlder,
      () => this.messages.length,
      () => this.load(true),
    );
    const node = this.root.querySelector<HTMLElement>(`#direct-messages [data-id="${messageId}"]`);
    if (!node) {
      this.status("#direct-error", t("该消息暂不在本机记录中"));
      return;
    }
    node.scrollIntoView({ block: "center" });
    node.classList.add("jump-target");
    window.setTimeout(() => node.classList.remove("jump-target"), 1600);
  }

  private async refreshAddress(): Promise<void> {
    const peer = this.peer,
      generation = this.generation;
    try {
      const address = await invoke<string | null>("v1_contact_address", { peer });
      if (generation !== this.generation || peer !== this.peer) return;
      this.address = address ?? "";
      const input = this.root.querySelector<HTMLInputElement>("#direct-info-address");
      if (input && document.activeElement !== input && !this.addressDrafts.has(peer))
        input.value = this.address;
    } catch {
      /* Keep the last displayed address until the next refresh. */
    }
  }

  private status(selector: string, value: string, busy = false): void {
    const target = this.root.querySelector<HTMLElement>(selector);
    if (!target) return;
    target.textContent = value;
    target.classList.toggle("busy", busy);
  }

  /// Image previews are fetched once per message and only after the transfer completed.
  private ensurePreview(message: DirectMessage): void {
    if (message.kind !== "file" || message.file_status !== "completed" || !message.file_name)
      return;
    if (this.previews.has(message.id) || this.previewPending.has(message.id)) return;
    if (!/\.(png|jpe?g|gif|webp|bmp)$/i.test(message.file_name)) return;
    this.previewPending.add(message.id);
    void invoke<{ name: string; data_url: string } | null>("v1_read_attachment", {
      messageId: message.id,
    })
      .then((preview) => {
        this.previewPending.delete(message.id);
        if (!preview || this.peer !== message.peer) return;
        this.previews.set(message.id, preview.data_url);
        this.paintPreview(message.id);
      })
      .catch(() => this.previewPending.delete(message.id));
  }

  private paintPreview(id: string, stick = true): void {
    const url = this.previews.get(id);
    const holder = this.root.querySelector<HTMLElement>(`[data-preview="${id}"]`);
    if (!url || !holder || holder.firstChild) return;
    const history = this.root.querySelector<HTMLElement>("#direct-history");
    const image = document.createElement("img");
    image.src = url;
    image.alt = t("聊天图片");
    image.className = "message-image";
    // The <img> has no intrinsic size until it loads. Re-stick when that
    // happens, but only while the user has not scrolled away from the bottom.
    image.addEventListener("load", () => {
      if (this.followBottom && history?.isConnected) history.scrollTop = history.scrollHeight;
    });
    image.addEventListener("click", (event) => {
      event.stopPropagation();
      const message = this.messages.find((item) => item.id === id);
      if (this.imageOpenMode === "workspace" && message) {
        this.openPreview(message);
        return;
      }
      showImage(url, t("聊天图片"));
    });
    holder.append(image);
    // The repaint loop scrolls once after all previews are back in the DOM.
    if (stick && this.followBottom && history) history.scrollTop = history.scrollHeight;
  }

  /// Pending file offers that the peer must wait on while per-file confirmation is on.
  private async loadOffers(): Promise<void> {
    if (!isTauri() || !this.peer) return;
    const peer = this.peer,
      generation = this.generation;
    try {
      const offers = await invoke<FileOffer[]>("v1_file_offer_requests", { peer });
      if (generation !== this.generation || peer !== this.peer) return;
      const added = offers.some(
        (offer) => !this.offers.some((old) => old.message_id === offer.message_id),
      );
      const changed =
        offers.length !== this.offers.length ||
        offers.some((offer, index) => offer.message_id !== this.offers[index].message_id);
      this.offers = offers;
      if (changed) {
        this.paintOffers();
        // A new offer card grows the history below the current viewport. Without
        // an explicit stick the card sits half-hidden under the composer and the
        // conversation does not jump to the newest item.
        if (added) this.stickBottom();
      }
    } catch {
      /* polling; the next tick retries */
    }
  }

  private paintOffers(): void {
    const box = this.root.querySelector<HTMLElement>("#direct-offers");
    if (!box) return;
    box.replaceChildren();
    box.hidden = this.offers.length === 0;
    for (const offer of this.offers) {
      const card = document.createElement("div");
      card.className = "offer-card";
      const text = document.createElement("div");
      text.className = "offer-text";
      const title = document.createElement("div");
      title.className = "file-title";
      title.textContent = offer.name;
      const meta = document.createElement("small");
      meta.className = "file-meta";
      meta.textContent = `${formatSize(offer.total)} · ${new Date(offer.created_at * 1000).toLocaleString()}${t("· 等待确认")}`;
      text.append(title, meta);
      const actions = document.createElement("div");
      actions.className = "file-actions";
      const accept = document.createElement("button");
      accept.className = "outline";
      accept.textContent = t("接收");
      accept.dataset.action = "accept-file-offer";
      accept.dataset.id = offer.message_id;
      const saveAs = document.createElement("button");
      saveAs.className = "outline";
      saveAs.textContent = t("另存为…");
      saveAs.dataset.action = "saveas-file-offer";
      saveAs.dataset.id = offer.message_id;
      const reject = document.createElement("button");
      reject.className = "linkish";
      reject.textContent = t("拒绝");
      reject.dataset.action = "reject-file-offer";
      reject.dataset.id = offer.message_id;
      actions.append(accept, saveAs, reject);
      card.append(text, actions);
      box.append(card);
    }
    for (const offer of this.confirmedOffers.values()) {
      const card = document.createElement("div");
      card.className = "offer-card confirmed";
      const text = document.createElement("div");
      text.className = "offer-text";
      const title = document.createElement("div");
      title.className = "file-title";
      title.textContent = offer.name;
      const meta = document.createElement("small");
      meta.className = "file-meta";
      meta.textContent = `${formatSize(offer.total)} · ${t("已确认 · 等待对方开始传输")}`;
      text.append(title, meta);
      const progress = document.createElement("div");
      progress.className = "file-progress";
      const fill = document.createElement("i");
      fill.style.width = "36%";
      fill.style.opacity = "0.55";
      progress.append(fill);
      card.append(text, progress);
      box.append(card);
    }
    box.hidden = !box.childElementCount;
  }

  /// Once the real file row exists, the chat bubble takes over from the
  /// confirmed offer card so the same transfer is never shown twice.
  private pruneConfirmedOffers(): boolean {
    let changed = false;
    for (const id of [...this.confirmedOffers.keys()]) {
      const message = this.messages.find((item) => item.id === id);
      if (message?.kind === "file") {
        this.confirmedOffers.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  /// Accepting only marks the local decision; the sender retries and then proceeds.
  /// `remember` also stops future prompts from this contact; `dir` is a one-shot
  /// destination for this single file.
  async resolveOffer(
    id: string,
    accept: boolean,
    options: { dir?: string; remember?: boolean } = {},
  ): Promise<void> {
    if (!isTauri() || !id) return;
    try {
      if (options.remember && this.peer)
        await invoke("v1_remember_file_source", { source: this.peer });
      await invoke("v1_resolve_file_offer", { id, accept, dir: options.dir ?? null });
      const accepted = this.offers.find((offer) => offer.message_id === id);
      this.offers = this.offers.filter((offer) => offer.message_id !== id);
      if (accept && accepted) this.confirmedOffers.set(id, accepted);
      else this.confirmedOffers.delete(id);
      this.paintOffers();
      document.dispatchEvent(new CustomEvent("qbird:offer-resolved", { detail: id }));
      const saved = options.dir ? t("，将保存到你选择的文件夹") : "";
      this.status(
        "#direct-file-status",
        accept ? `${t("已确认 · 等待对方开始传输")}${saved}` : t("已拒绝该文件"),
      );
    } catch (error) {
      this.status("#direct-error", trError(error, t("无法更新文件确认状态")));
    }
  }

  /// Ask for a folder and accept this one file into it.
  async saveOfferAs(id: string): Promise<void> {
    if (!isTauri() || !id) return;
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: t("选择该文件的保存位置"),
      });
      if (typeof picked !== "string") return;
      await this.resolveOffer(id, true, { dir: picked });
    } catch (error) {
      this.status("#direct-error", trError(error, t("无法选择保存位置")));
    }
  }

  /// Scroll the history all the way down after an out-of-band DOM change (a
  /// newly offered file card) that `paint` does not itself account for.
  private stickBottom(): void {
    const history = this.root.querySelector<HTMLElement>("#direct-history");
    if (!history?.isConnected) return;
    this.followBottom = true;
    history.scrollTop = history.scrollHeight;
  }

  private paint(mode: "bottom" | "preserve" | "auto"): void {
    // Any redraw replaces the DOM nodes hosting voice players; stop audio and
    // revoke object URLs before they are detached.
    disposeVoicePlayers();
    const history = this.root.querySelector<HTMLElement>("#direct-history");
    const list = this.root.querySelector<HTMLElement>("#direct-messages");
    const older = this.root.querySelector<HTMLButtonElement>('button[data-action="direct-older"]');
    if (!history || !list || !older) return;
    for (const message of this.messages) {
      if (message.kind !== "file") continue;
      this.speeds.sample(
        message.id,
        message.file_transferred ?? 0,
        message.file_status === "transferring",
      );
    }
    const atBottom = history.scrollHeight - history.clientHeight - history.scrollTop < 40;
    if (mode === "bottom") this.followBottom = true;
    else if (mode === "auto") this.followBottom = atBottom;
    const top = history.getBoundingClientRect().top;
    const anchor = [...list.children].find((node) => node.getBoundingClientRect().bottom > top) as
      HTMLElement | undefined;
    const anchorId = anchor?.dataset.id,
      anchorOffset = anchor ? anchor.getBoundingClientRect().top - top : 0;
    const previousTop = history.scrollTop,
      previousHeight = history.scrollHeight;
    list.replaceChildren();
    this.renderedBatches.clear();
    let previous: DirectMessage | null = null;
    for (const message of this.messages) {
      const incoming = message.sender === this.peer;
      const batch = this.batches.get(message.id);
      // A batch paints one bubble, but every image message shares it. Selection
      // works on the bubble anchor so one click picks the whole bubble.
      const rowId = batch ? (this.batchAnchors.get(batch) ?? message.id) : message.id;
      const row = document.createElement("div");
      row.className = `message-row${incoming ? " incoming" : ""}`;
      row.dataset.id = rowId;
      if (groupedMessage(previous, message)) row.classList.add("grouped");
      if (this.forward.active) {
        row.classList.add("selecting");
        if (this.forward.isSelected(rowId)) row.classList.add("selected");
        const circle = document.createElement("span");
        circle.className = `select-circle${this.forward.isSelected(rowId) ? " on" : ""}`;
        circle.setAttribute("aria-hidden", "true");
        row.append(circle);
      }
      if (message.recalled_at) {
        appendRecallNotice(
          row,
          incoming
            ? `${this.name || t("对方")}${t("撤回了一条消息")}`
            : t("你撤回了一条消息"),
        );
        list.append(row);
        previous = message;
        continue;
      }
      const column = document.createElement("div");
      column.className = "message-column";
      const avatar = messageAvatar(
        incoming ? message.sender : "self",
        incoming ? this.name : t("我"),
      );
      if (batch) {
        // Only the first child paints the shared bubble; the rest are skipped.
        if (this.renderedBatches.has(batch)) continue;
        this.renderedBatches.add(batch);
        const bubble = document.createElement("div");
        bubble.className = "message-bubble image-batch";
        this.appendQuoteBlock(bubble, message);
        // Right-click works anywhere on the bubble, not just on the picture.
        // Image cells own their menu (and stop propagation), so this only
        // catches the caption, the text parts and the padding.
        const anchorMessage = this.messages.find((item) => item.id === rowId) ?? message;
        bubble.addEventListener("contextmenu", (event) =>
          this.batchMenu(event, anchorMessage),
        );
        const content = this.batchContents.get(batch);
        if (content) {
          const mixed = document.createElement("div");
          mixed.className = "mixed-content";
          for (const part of content) {
            if (part.kind === "text") {
              const text = document.createElement("div");
              text.className = "message-text mixed-text";
              text.append(linkifiedText(part.text));
              mixed.append(text);
              continue;
            }
            const cell = document.createElement("div");
            cell.className = "mixed-image";
            const item = this.messages.find((candidate) => candidate.id === part.message_id);
            if (item) {
              cell.addEventListener("contextmenu", (event) => this.fileMenu(event, item));
              const preview = document.createElement("div");
              preview.className = "file-preview";
              preview.dataset.preview = item.id;
              cell.append(preview);
              // Completed images speak for themselves; keep a caption only while
              // the transfer is still moving so progress stays visible.
              if (item.file_status !== "completed") {
                const meta = document.createElement("small");
                meta.className = "file-meta";
                meta.textContent = fileStatus(item);
                cell.append(meta);
              }
              this.ensurePreview(item);
            } else {
              cell.classList.add("mixed-image-pending");
              cell.textContent = t("图片正在接收…");
            }
            mixed.append(cell);
          }
          bubble.append(mixed);
        } else {
          const caption = this.batchCaptions.get(batch) ?? "";
          if (caption) {
            const text = document.createElement("div");
            text.className = "message-text";
            text.append(linkifiedText(caption));
            bubble.append(text);
          }
          const grid = document.createElement("div");
          grid.className = "batch-grid";
          for (const item of this.messages.filter(
            (candidate) => this.batches.get(candidate.id) === batch,
          )) {
            const cell = document.createElement("div");
            cell.className = "batch-item";
            cell.addEventListener("contextmenu", (event) => this.fileMenu(event, item));
            const preview = document.createElement("div");
            preview.className = "file-preview";
            preview.dataset.preview = item.id;
            cell.append(preview);
            // Completed images speak for themselves; a size/"completed" caption
            // only clutters the picture. Keep the caption while it is still
            // transferring so progress stays visible.
            if (item.file_status !== "completed") {
              const meta = document.createElement("small");
              meta.className = "file-meta";
              meta.textContent = fileStatus(item);
              cell.append(meta);
            }
            grid.append(cell);
            this.ensurePreview(item);
          }
          bubble.append(grid);
        }
        column.append(bubble);
      } else if (message.kind === "file" && voiceDuration(message.file_name) !== null && !isForwardCard(message.id)) {
        const durationMs = voiceDuration(message.file_name)!;
        const bubble = document.createElement("div");
        bubble.className = "message-bubble voice-bubble";
        this.appendQuoteBlock(bubble, message);
        bubble.addEventListener("contextmenu", (event) => this.voiceMenu(event, message));
        const player = document.createElement("div");
        player.className = "voice-player";
        bubble.append(player);
        column.append(bubble);
        if (message.file_status === "completed") {
          mountVoicePlayer(player, message.id, durationMs);
        } else {
          player.classList.add("voice-pending");
          player.textContent = t("voice.waiting");
        }
      } else if (message.kind === "file") {
        const bubble = document.createElement("div");
        bubble.className = "message-bubble file-bubble";
        this.appendQuoteBlock(bubble, message);
        const name = document.createElement("div");
        name.className = "file-title";
        name.textContent = message.file_name ?? message.body;
        bubble.append(name);
        const awaitingConfirm =
          message.file_status === "paused" && message.file_error === t("等待对方确认接收");
        if (message.file_status === "transferring" || awaitingConfirm) {
          const percent = awaitingConfirm
            ? 36
            : message.file_size
              ? Math.min(100, Math.round(((message.file_transferred ?? 0) / message.file_size) * 100))
              : 0;
          const progress = document.createElement("div");
          progress.className = "file-progress";
          progress.setAttribute("role", "progressbar");
          progress.setAttribute("aria-valuemin", "0");
          progress.setAttribute("aria-valuemax", "100");
          progress.setAttribute("aria-valuenow", String(percent));
          const fill = document.createElement("i");
          fill.style.width = `${percent}%`;
          if (awaitingConfirm) fill.style.opacity = "0.55";
          progress.append(fill);
          bubble.append(progress);
        }
        const preview = document.createElement("div");
        preview.className = "file-preview";
        preview.dataset.preview = message.id;
        bubble.append(preview);
        // A finished image needs no size/"completed" caption under it.
        if (!(this.isImageMessage(message) && message.file_status === "completed")) {
          const meta = document.createElement("small");
          meta.className = "file-meta";
          meta.textContent = fileMeta(message, incoming, this.speeds.speedOf(message.id));
          bubble.append(meta);
        }
        bubble.addEventListener("contextmenu", (event) => this.fileMenu(event, message));
        bubble.addEventListener("click", (event) => {
          if ((event.target as HTMLElement).closest(".linkish, .quote-block")) return;
          this.activateFile(message);
        });
        if (message.file_status === "completed") {
          const actions = document.createElement("div");
          actions.className = "file-actions";
          if (this.isImageMessage(message)) {
            const preview = document.createElement("button");
            preview.className = "linkish";
            preview.textContent = t("预览");
            preview.dataset.action = "direct-preview";
            preview.dataset.id = message.id;
            actions.append(preview);
          } else {
            const open = document.createElement("button");
            open.className = "linkish";
            open.textContent = t("打开文件");
            open.dataset.action = "direct-open";
            open.dataset.id = message.id;
            actions.append(open);
          }
          const reveal = document.createElement("button");
          reveal.className = "linkish";
          reveal.textContent = t("打开文件夹");
          reveal.dataset.action = "direct-reveal";
          reveal.dataset.id = message.id;
          actions.append(reveal);
          bubble.append(actions);
          // The sender learns the transfer finished, so show it as a receipt.
          if (!incoming) {
            const receipt = document.createElement("div");
            receipt.className = "file-receipt";
            const label = document.createElement("span");
            label.textContent = t("对方已接收文件");
            receipt.append(label);
            column.append(receipt);
          }
        }
        column.append(bubble);
        this.ensurePreview(message);
      } else if (isForwardCard(message.id)) {
        const body = document.createElement("div");
        body.className = "message-bubble";
        const card = document.createElement("button");
        card.type = "button";
        card.className = "forward-card";
        const title = document.createElement("span");
        title.className = "forward-card-title";
        title.textContent = t("聊天记录");
        const preview = document.createElement("span");
        preview.className = "forward-card-preview";
        preview.textContent = message.body;
        card.append(title, preview);
        card.addEventListener("click", () => {
          void openForwardDetail(message.id, message.body);
        });
        // Chat-log cards are ordinary messages, so they need a right-click menu
        // too; without one they were the only bubbles that could not be deleted.
        body.addEventListener("contextmenu", (event) => this.textMenu(event, message));
        body.append(card);
        column.append(body);
      } else {
        const body = document.createElement("div");
        body.className = "message-bubble";
        this.appendQuoteBlock(body, message);
        body.append(linkifiedText(message.body));
        body.addEventListener("contextmenu", (event) => this.textMenu(event, message));
        column.append(body);
      }
      const time = document.createElement("small");
      time.className = "message-time";
      time.textContent = formatStamp(message.created_at);
      column.prepend(time);
      if (message.kind === "text" || this.isImageMessage(message)) {
        const tools = document.createElement("div");
        tools.className = "message-tools";
        const reply = document.createElement("button");
        reply.className = "linkish";
        reply.textContent = t("引用");
        reply.dataset.action = "direct-reply";
        reply.dataset.id = message.id;
        tools.append(reply);
        column.append(tools);
      }
      if (!incoming) {
        const status = document.createElement("small");
        status.className = "message-status";
        status.textContent =
          message.kind === "file" ? "" : message.status === "delivered" ? t("已送达") : t("待发送");
        if (status.textContent) column.append(status);
      }
      row.append(avatar, column);
      list.append(row);
      previous = message;
    }
    older.hidden = !this.hasOlder;
    // Paint cached previews before measuring: appending an <img> changes the
    // history height, and scrolling first left the newest message above the
    // fold until the next poll (or forever when polling kept the old anchor).
    for (const id of this.previews.keys()) this.paintPreview(id, false);
    if (mode === "bottom" || (mode === "auto" && atBottom))
      history.scrollTop = history.scrollHeight;
    else {
      const restored = [...list.children].find(
        (node) => (node as HTMLElement).dataset.id === anchorId,
      ) as HTMLElement | undefined;
      history.scrollTop = restored
        ? previousTop + restored.getBoundingClientRect().top - top - anchorOffset
        : previousTop + history.scrollHeight - previousHeight;
    }
  }

  render(): void {
    const name = this.root.querySelector<HTMLElement>("#direct-name");
    const input = this.root.querySelector<HTMLElement>("#direct-input");
    const address = this.root.querySelector<HTMLInputElement>("#direct-info-address");
    if (name) name.textContent = this.name;
    if (input) {
      // A page re-render replaces the whole editor DOM. Rebuild inline sticker
      // nodes from the snapshot so a staged image never outlives its node (the
      // old "图片节点已改变" dead-end).
      if (this.editorSnapshot && this.staged.length)
        setEditorFromSnapshot(input, this.editorSnapshot, this.imageRefs());
      else {
        setEditorText(input, this.drafts.get(this.peer) ?? "");
        this.editorSnapshot = "";
      }
    }
    if (address) address.value = this.addressDrafts.get(this.peer) ?? this.address;
    this.applyInfo();
    const prefs = this.root.querySelector<HTMLElement>("#direct-info-prefs");
    if (prefs && !prefs.childElementCount) this.paintInfo();
    else this.paintInfoChecks();
    this.paintStaging();
    this.paintReplyBar();
    this.paint("bottom");
  }

  private appendQuoteBlock(container: HTMLElement, message: DirectMessage): void {
    if (!message.reply_preview) return;
    const quote = document.createElement("button");
    quote.className = "quote-block";
    quote.dataset.action = "direct-jump";
    if (message.reply_to) quote.dataset.id = message.reply_to;
    quote.textContent = `${message.reply_sender ?? t("原消息")}：${message.reply_preview}`;
    container.append(quote);
  }
}

function previewOfDirect(body: string): string {
  const collapsed = body.split(/\s+/).filter(Boolean).join(" ");
  const chars = Array.from(collapsed);
  return chars.length > 160 ? `${chars.slice(0, 160).join("")}…` : collapsed;
}

function fileStatus(message: DirectMessage): string {
  const status: string = message.file_status ?? "pending";
  if (status === "transferring")
    return `${t("传输中")}${formatSize(message.file_transferred ?? 0)} / ${formatSize(message.file_size ?? 0)}`;
  if (status === "completed") return t("已完成");
  if (status === "failed") return message.file_error ?? t("失败");
  if (status === "paused") return message.file_error ?? t("已暂停");
  if (message.file_error) return message.file_error;
  return t("等待对方");
}

function previewKind(name: string): "image" | "pdf" | "html" | "markdown" | "text" | "other" {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(extension)) return "image";
  if (extension === "pdf") return "pdf";
  if (["html", "htm"].includes(extension)) return "html";
  if (["md", "markdown"].includes(extension)) return "markdown";
  if (["txt", "log", "csv", "json", "xml", "ini", "toml", "yaml", "yml"].includes(extension))
    return "text";
  return "other";
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/// Deliberately small Markdown renderer: only the structures a chat attachment needs.
/// Everything is escaped first, so file content cannot inject markup or scripts.
function markdownToHtml(source: string): string {
  const inline = (text: string): string =>
    escapeHtml(text)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1（$2）");
  const lines = source.split(/\r?\n/);
  const html: string[] = [];
  let code: string[] | null = null;
  let list: "ul" | "ol" | null = null;
  const closeList = () => {
    if (list) {
      html.push(`</${list}>`);
      list = null;
    }
  };
  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      if (code) {
        html.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
        code = null;
      } else code = [];
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      closeList();
      html.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      if (list !== "ul") {
        closeList();
        html.push("<ul>");
        list = "ul";
      }
      html.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      if (list !== "ol") {
        closeList();
        html.push("<ol>");
        list = "ol";
      }
      html.push(`<li>${inline(line.replace(/^\s*\d+\.\s+/, ""))}</li>`);
      continue;
    }
    closeList();
    if (!line.trim()) continue;
    if (line.trimStart().startsWith(">")) {
      html.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
      continue;
    }
    html.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  if (code) html.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
  return html.join("");
}

function formatSize(bytes: number | null): string {
  if (!bytes || bytes < 0) return t("未知大小");
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fileMeta(message: DirectMessage, incoming: boolean, speed = 0): string {
  const size = formatSize(message.file_size);
  const done = message.file_transferred ?? 0;
  const percent = message.file_size ? Math.min(100, Math.round((done / message.file_size) * 100)) : 0;
  const label = (() => {
    switch (message.file_status) {
      case "completed":
        return incoming ? t("已接收") : t("对方已接收文件");
      case "transferring": {
        const bits = speed > 0 ? ` · ${formatSpeed(speed)}` : "";
        const eta = remainingSeconds(done, message.file_size ?? 0, speed);
        const etaText =
          eta >= 60
            ? ` · ${t("剩余 {minutes} 分钟", { minutes: Math.ceil(eta / 60) })}`
            : eta > 0
              ? ` · ${t("剩余 {seconds} 秒", { seconds: Math.ceil(eta) })}`
              : "";
        return `${incoming ? t("接收中") : t("发送中")} ${percent}%${bits}${etaText}`;
      }
      case "paused":
        if (message.file_error === t("等待对方确认接收"))
          return incoming ? t("等待你确认接收") : t("邀请已送达 · 等待对方确认");
        return message.file_error ?? t("已暂停");
      case "pending":
        if (message.file_error === t("等待对方确认接收"))
          return incoming ? t("等待你确认接收") : t("邀请已送达 · 等待对方确认");
        return incoming ? t("等待接收") : t("排队中 · 等待连接");
      case "failed":
        return `${incoming ? t("接收中断") : t("发送失败")}${message.file_error ? `：${message.file_error}` : t(" · 重新连接后可续传")}`;
      default:
        if (message.file_error) return message.file_error;
        return incoming ? t("等待对方") : t("排队中 · 等待连接");
    }
  })();
  return `${size} · ${label}`;
}

function sameMessages(a: DirectMessage[], b: DirectMessage[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return (
      other &&
      item.id === other.id &&
      item.status === other.status &&
      item.recalled_at === other.recalled_at &&
      item.file_status === other.file_status &&
      item.file_transferred === other.file_transferred &&
      item.reply_to === other.reply_to &&
      item.reply_sender === other.reply_sender &&
      item.reply_preview === other.reply_preview
    );
  });
}
