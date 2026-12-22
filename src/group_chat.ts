import { invoke, isTauri } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { composerTools, toolIcon } from './ui_icons';
import { showImage } from './image_viewer';
import { base64ToBytes, pluginUrl } from './plugin_view';
import { recallItems, showContextMenu, type ContextItem } from './context_menu';
import { ForwardFlow, type ForwardItem, type ForwardTarget } from './forward_flow';
import { isImagePart, partsCopyText, partsFromBatch, partsFromManifest, partsMessageIds, partsText, type ForwardPart } from './forward_parts';
import { isForwardCard, openForwardDetail, sendMergedForward } from './merged_forward';
import { createNoteFromForward } from './notes_bridge';
import { createTaskFromForward } from './task_bridge';
import { workspace, type LoadedTab } from './workspace';
import { linkifiedText } from './linkify';
import { t, trError } from './i18n';
import { showConfirm } from "./notes_dialog";
import { formatStamp, readUiPref, writeUiPref, readShowGroupNames, writeShowGroupNames, readGroupAlias, writeGroupAlias, readGroupRemark, writeGroupRemark } from './chat_prefs';
import { clampSideWidth, parseSidePanel, serializeSidePanel, SIDE_PANEL_DEFAULT_WIDTH } from './side_panel';
import { loadUntilFound } from './search_navigation';
import { groupedMessage, invalidatePeerAvatars, messageAvatar } from './message_avatar';
import { appendRecallNotice } from './recall_notice';
import { confirmGroupExit, groupExitCommand } from './group_exit';
import { renderSyncBanner, type SyncBannerData } from './group_sync_banner';
import { SpeedTracker, formatSpeed, remainingSeconds } from './file_speed';
import { caretTextBefore, createImageNode, editorParts, editorQueueParts, editorText, insertImageNode, moveImageNode, removeImageNode, replaceCaretMention, serializeEditor, setEditorFromSnapshot, setEditorText, stripImageMarkers, type MixedContentManifestPart, type StagedImageRef } from './mixed_content';

type TextPreview = { name: string; kind: string; text: string };

/// Sentinel for the owner/admin "mention everyone" action. It is never sent on the wire:
/// the picker expands it into one entry per active member, so the protocol stays unchanged.
const MENTION_ALL = '@all';

type GroupMessage = {
  id: string;
  group_id: string;
  sender: string;
  sender_name: string;
  body: string;
  created_at: number;
  logical: number;
  pending: number;
  reply_to: string | null;
  reply_sender: string | null;
  reply_preview: string | null;
  mentions: string[];
  kind: string; file_name: string | null; file_size: number | null; file_sha256: string | null;
  file_status: string | null; file_transferred: number | null; file_error: string | null;
  recalled_at: number | null; synced_from: string | null;
};
type GroupMember = {
  group_id: string;
  member: string;
  display_name: string;
  role: string;
  joined_at: number;
  active: boolean;
};
type Contact = { fingerprint: string; display_name: string; trust_state: string };
type Cursor = Pick<GroupMessage, 'logical' | 'sender' | 'id'>;
const cursorOf = (message: GroupMessage): Cursor => ({ logical: message.logical, sender: message.sender, id: message.id });
const compare = (a: GroupMessage, b: GroupMessage): number => {
  // Copied rows may collide on logical with locally known messages; their own
  // original timestamp is the stable order inside a handover.
  if (a.synced_from || b.synced_from) {
    return a.created_at - b.created_at || a.logical - b.logical
      || (a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  return a.logical - b.logical || (a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};
type SearchCategory = 'all' | 'text' | 'file' | 'image';
type Quoted = { id: string; name: string; preview: string };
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

/// Group chat: outbound messages are queued per member by the backend, so the UI only
/// shows the pending count and never claims delivery on its own. Replies keep a short
/// local quote, and @ mentions are resolved against the active member list.
export class GroupChat {
  groupId = "";
  readOnly = false;
  private speeds = new SpeedTracker();
  private name = '';
  private owner = '';
  private isOwner = false;
  private myRole = 'member';
  private dissolved = false;
  /// Right-hand sidebar: the collapsed flag and the width persist in
  /// `ui_group_side`, so a restart restores the layout the user left behind.
  private sideOpen = true;
  private sideWidth = SIDE_PANEL_DEFAULT_WIDTH;
  private sidePrefsLoaded = false;
  /// Brief = notice + members for a quick glance; detail = full management.
  private sideModeValue: 'brief' | 'detail' = 'brief';
  private noticeExpanded = false;
  private noticeOverflows = false;
  private memberFilter = '';
  private memberDetailOpen = false;
  /// Multi-select picker state: the name filter and the checked fingerprints.
  private pickFilter = '';
  private picked = new Set<string>();
  /// Recent-history handover controls in the add-member panel.
  private syncEnabled = true;
  private syncLimit = 30;
  private historyPreview: { id: string; sender_name: string; body: string; created_at: number }[] = [];
  private historyPicked = new Set<string>();
  private syncBanner: SyncBannerData | null = null;
  private bannerGroup = '';
  notice = '';
  noticeOpen = false;
  private self = "";
  private messages: GroupMessage[] = [];
  private members: GroupMember[] = [];
  private contacts: Contact[] = [];
  private hasOlder = false;
  private loading = false;
  /// Serialise history loads so a forward/send refresh is never swallowed by a
  /// poll already in flight — otherwise the new bubble waits for the next tick.
  private loadTail: Promise<void> = Promise.resolve();
  private sending = false;
  private generation = 0;
  private drafts = new Map<string, string>();
  private refreshBefore: Cursor | null = null;
  private showGroupNames = true;
  private groupAlias = '';
  private groupRemark = '';
  private muted = false;
  private pinned = false;
  private quoted: Quoted | null = null;
  private mentionQuery: string | null = null;
  private mentioned = new Map<string, string>();
  private searchOpen = false;
  private searchQuery = "";
  private searchCategory: SearchCategory = "all";
  private searchMember = "";
  private searchResults: GroupMessage[] = [];
  private searchBusy = false;
  private searchStatus = "";
  private thumbs = new Map<string, string>();
  private thumbPending = new Set<string>();
  private attaching = false;
  private avatarUrl: string | null = null;
  private avatarBytes: Uint8Array | null = null;
  private batches = new Map<string, string>();
  private batchCaptions = new Map<string, string>();
  private batchAnchors = new Map<string, string>();
  private batchContents = new Map<string, MixedContentManifestPart[]>();
  private renderedBatches = new Set<string>();
  private markerSequence = 0;
  private offers: FileOffer[] = [];
  private confirmedOffers = new Map<string, FileOffer>();
  /// Attachments picked, dropped or pasted but not sent yet, so text and files
  /// leave together only when the user presses Send.
  private staged: Staged[] = [];
  /// Marker-preserving editor snapshot so page re-renders restore inline
  /// sticker nodes at their original position among typed text.
  private editorSnapshot = '';
  /// 'lightbox' keeps the in-app viewer; 'workspace' opens the right panel instead.
  imageOpenMode: "lightbox" | "workspace" = "lightbox";
  /// What clicking a file card does; the workspace previews it or the system app opens it.
  fileOpenMode: "workspace" | "system" = "workspace";

  /// Ephemeral "someone is typing" hints for the open group: member -> deadline.
  private typingMembers = new Map<string, number>();
  private typingTimer: number | null = null;
  /// Local typing-notice throttle: send at most one hint per 2 s while typing.
  private typingSentAt = 0;

  private forward: ForwardFlow;

  constructor(private root: HTMLElement, private onChange: () => void, private selfName: () => string = () => '') {
    this.forward = new ForwardFlow({
      resolve: (id) => this.forwardItemById(id),
      send: (items, target, progress) => this.sendForward(items, target, progress),
      copy: (items) => void this.copyForwardItems(items),
      remove: (ids) => this.deleteLocalMany(ids),
      caption: async (target, text) => {
        await invoke('v1_queue_group', { groupId: target.id, body: text, replyTo: null, mentions: [] });
      },
      merged: (items, target) =>
        sendMergedForward(items, target, { kind: 'group', id: this.groupId }),
      sendToNotes: (payload) =>
        createNoteFromForward(payload, {
          kind: 'group',
          id: this.groupId,
          name: this.name,
        }),
      sendToTask: (payload) => createTaskFromForward(payload),
      repaint: () => this.paint('preserve'),
      notify: (message) => this.notify(message),
      refresh: async () => { await this.load(false, true); },
    });
    // Both listeners are delegated: `view()` rebuilds the whole section on
    // every render, so per-node handlers would be dropped on the next tick.
    // Selection mode swallows clicks on bubbles: the whole row is the toggle.
    this.root.addEventListener(
      'click',
      (event) => {
        if (!this.forward.active) return;
        const row = (event.target as HTMLElement | null)?.closest<HTMLElement>('.message-row');
        const id = row?.dataset.id;
        if (!row || !id) return;
        event.preventDefault();
        event.stopPropagation();
        this.forward.toggle(id);
        const on = this.forward.isSelected(id);
        row.classList.toggle('selected', on);
        row.querySelector('.select-circle')?.classList.toggle('on', on);
      },
      true,
    );
    this.root.addEventListener('input', (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.id === 'group-pick-filter') {
        this.pickFilter = (target as HTMLInputElement).value;
        const list = this.root.querySelector<HTMLElement>('.group-pick-list');
        if (list) this.renderPickRows(list, this.pickInGroup());
        return;
      }
      if (target?.id === 'group-alias' || target?.id === 'group-remark') {
        const value = (target as HTMLInputElement).value;
        if (target.id === 'group-alias') { this.groupAlias = value; void writeGroupAlias(this.groupId, value); }
        else { this.groupRemark = value; void writeGroupRemark(this.groupId, value); }
        return;
      }
      if (target?.id === 'group-sync-limit') {
        this.syncLimit = Number((target as HTMLSelectElement).value) || 30;
        this.historyPicked = new Set(this.historyPreview.slice(0, this.syncLimit).map(item => item.id));
        const list = this.root.querySelector<HTMLElement>('.group-history-list');
        if (list) this.renderHistoryRows(list);
        this.refreshAttachLimit();
        return;
      }
      if (target?.id !== 'group-member-filter') return;
      this.memberFilter = (target as HTMLInputElement).value;
      this.paintMembers();
    });
    // Checkbox ticks only refresh the counter and the confirm button, so the
    // list is never rebuilt under the pointer.
    this.root.addEventListener('change', (event) => {
      const target = event.target as HTMLInputElement | null;
      if (!target) return;
      if (target.id === 'group-setting-names') { void this.setShowGroupNames(target.checked); return; }
      if (target.id === 'group-setting-muted') { void this.setMuted(target.checked); return; }
      if (target.id === 'group-setting-pinned') { void this.setPinned(target.checked); return; }
      if (target.id === 'group-sync-toggle') {
        this.syncEnabled = target.checked;
        const details = this.root.querySelector<HTMLDetailsElement>('.group-history-pick');
        if (details) details.open = this.syncEnabled;
        return;
      }
      const fingerprint = target.dataset.pick;
      if (fingerprint === undefined) {
        const messageId = target.dataset.history;
        if (messageId !== undefined) {
          if (target.checked) this.historyPicked.add(messageId); else this.historyPicked.delete(messageId);
          this.repaintHistoryCount();
        }
        return;
      }
      if (target.checked) this.picked.add(fingerprint); else this.picked.delete(fingerprint);
      this.repaintPickFoot();
      const chosen = this.root.querySelector<HTMLElement>('.group-pick-chosen');
      if (chosen) this.renderPickChosen(chosen);
    });
    this.root.addEventListener('pointerdown', (event) => this.startSideResize(event));
  }

  /// Drag the sidebar's left edge to resize; the width is clamped and saved once
  /// the pointer is released, not on every move.
  private startSideResize(event: PointerEvent): void {
    const handle = event.target as HTMLElement | null;
    if (!handle?.classList.contains('side-resizer') || !this.sideOpen) return;
    const side = this.root.querySelector<HTMLElement>('#group-side');
    if (!side) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = this.sideWidth;
    handle.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent) => {
      this.sideWidth = clampSideWidth(startWidth + (startX - moveEvent.clientX));
      side.style.setProperty('--side-width', `${this.sideWidth}px`);
    };
    const finish = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      void writeUiPref(GROUP_SIDE_PREF, serializeSidePanel({ open: this.sideOpen, width: this.sideWidth }));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  }

  view(): string {
    const detail = this.sideMode === 'detail';
    /// Detail mode mirrors the QQ-style info panel: a member tile grid on top,
    /// compact info rows, per-row switches, then the destructive actions. The
    /// brief cards (notice preview + member list) are hidden while it is open.
    const settingsCard = detail ? `<section class="side-card group-detail" id="group-settings">
            <div class="member-grid" id="group-member-grid"></div>
            <button class="linkish side-more" id="group-member-more" data-action="toggle-member-grid">${t('查看更多')} ▾</button>
            <section class="side-card member-detail" id="group-member-detail" hidden>
              <div class="side-card-head"><span>${t('群成员')}</span><b class="side-count" id="group-member-count"></b></div>
              <input class="side-search" id="group-member-filter" type="search" maxlength="64" placeholder="${t('搜索成员')}" aria-label="${t('搜索成员')}" value="${escapeHtml(this.memberFilter)}">
              <div class="group-members" id="group-members"></div>
            </section>
            <p class="detail-line"><span>${t('群名称')}</span><strong id="group-setting-name"></strong></p>
            <p class="detail-line"><span>${t('群公告')}</span><button class="linkish" data-action="group-notice-edit">${t('编辑')}</button></p>
            ${this.canManage ? `<p class="detail-line"><span>${t('群头像')}</span><button class="linkish" data-action="choose-group-avatar">${t('更换')}</button></p>` : ''}
            <label class="detail-line" for="group-alias"><span>${t('我的群昵称')}<small>${t('仅本机')}</small></span><input id="group-alias" type="text" maxlength="64" placeholder="${t('仅本机')}"></label>
            <label class="detail-line" for="group-remark"><span>${t('群备注')}<small>${t('仅本机')}</small></span><input id="group-remark" type="text" maxlength="64" placeholder="${t('仅本机')}"></label>
            <label class="detail-row" for="group-setting-names"><span>${t('显示成员昵称')}</span><input id="group-setting-names" type="checkbox" class="qq-switch"></label>
            <label class="detail-row" for="group-setting-muted"><span>${t('消息免打扰')}</span><input id="group-setting-muted" type="checkbox" class="qq-switch"></label>
            <label class="detail-row" for="group-setting-pinned"><span>${t('置顶会话')}</span><input id="group-setting-pinned" type="checkbox" class="qq-switch"></label>
            <button class="detail-row" data-action="group-settings-search"><span>${t('查找聊天内容')}</span><small class="row-chev">›</small></button>
            <button class="detail-row danger" data-action="group-settings-clear"><span>${t('清空聊天记录')}</span></button>
            <button class="detail-row danger" data-action="group-settings-exit"><span>${this.isOwner ? t('解散群聊') : t('退出群聊')}</span></button>
          </section>` : '';
    return `<section class="self-chat has-info" aria-label="${t('群聊')}">
      <header class="chat-header"><div class="chat-identity"><span class="chat-avatar" id="group-avatar">${t('群')}</span><div><strong id="group-name"></strong><small id="group-subtitle">${t('群聊')}</small></div></div><div class="group-actions"><button class="outline chat-more chat-files" data-action="group-files" aria-label="${t('files.open')}" title="${t('files.open')}">${toolIcon('folder')}</button><button class="outline chat-more" data-action="chat-menu" data-kind="group" aria-label="${t('会话菜单')}" title="${t('会话菜单')}">⋯</button></div></header>
      <div class="chat-columns">
      <div class="chat-main">
      <div class="group-notice-editor" id="group-notice-editor" hidden><label for="group-notice-input">${t('群公告')}</label><textarea id="group-notice-input" rows="4" maxlength="2048" placeholder="${t('写下群公告，所有成员都会看到')}"></textarea><p id="group-notice-status" role="status"></p><div class="notice-actions"><button class="outline" data-action="group-notice-save">${t('保存')}</button><button class="outline danger" data-action="group-notice-clear">${t('清除公告')}</button><button class="outline" data-action="group-notice-close">${t('关闭')}</button></div></div>
      <div class="chat-history" id="group-history" aria-label="${t('群聊记录')}"><div class="group-sync-banner" id="group-sync-banner" hidden></div><button class="load-older" data-action="group-older" hidden>${t('加载更早消息')}</button><div id="group-offers" class="direct-offers" hidden></div><div id="group-messages"></div></div>
      <p class="readonly-note" id="group-readonly-note" ${this.readOnly ? '' : 'hidden'}>${this.dissolved ? t('这个群已解散（无效群），只能查看历史记录；记录会一直保留，除非主动删除。') : t('你已退出这个群，只能查看历史记录；记录会一直保留，除非主动删除。')}</p>
      <div class="chat-compose" ${this.readOnly ? 'hidden' : ''}>
        <div class="reply-bar" id="reply-bar" hidden><span id="reply-bar-text"></span><button class="outline" data-action="group-cancel-reply">${t('取消引用')}</button></div>
        <label for="group-input">${t('消息')}</label>
        <div class="compose-staging" id="group-staging" aria-label="${t('待发送附件')}" hidden></div>
        <div id="group-input" class="compose-editor" contenteditable="true" role="textbox" aria-multiline="true" data-placeholder="${t('发消息给群里的人…输入 @ 可选择成员')}"></div>
        <div class="mention-picker" id="mention-picker" hidden></div>
        ${composerTools("group", t("Enter 发送 · Shift+Enter 换行"))}
        <p id="group-file-status" role="status"></p>
        <p id="group-error" role="status"></p>
      </div>
      </div>
      <aside class="chat-side${this.sideOpen ? '' : ' collapsed'}" id="group-side" style="--side-width:${this.sideWidth}px" aria-label="${t('群信息')}">
        <button class="side-handle" data-action="toggle-group-side" aria-label="${t('收起群信息')}" title="${t('收起群信息')}">‹</button>
        <div class="side-resizer" aria-hidden="true"></div>
        <div class="side-body">
          ${detail ? '' : `<section class="side-card">
            <div class="side-card-head"><span>${t('群公告')}</span><button class="linkish" data-action="group-notice-edit" hidden>${t('编辑')}</button></div>
            <p class="side-notice" id="group-notice-text"></p>
            <button class="linkish side-more" id="group-notice-more" data-action="toggle-notice-more" hidden></button>
          </section>
          <section class="side-card">
            <div class="side-card-head"><span>${t('群成员')}</span><b class="side-count" id="group-member-count"></b></div>
            <input class="side-search" id="group-member-filter" type="search" maxlength="64" placeholder="${t('搜索成员')}" aria-label="${t('搜索成员')}" value="${escapeHtml(this.memberFilter)}">
            <div class="group-members" id="group-members"></div>
          </section>`}
          ${settingsCard}
        </div>
      </aside>
      </div>
      <div class="side-edge-zone" aria-hidden="true"><button class="side-float" data-action="toggle-group-side" aria-label="${t('展开群信息')}" title="${t('展开群信息')}">‹</button></div>
    </section>`;
  }

  private forwardItem(message: GroupMessage): ForwardItem {
    return {
      id: message.id,
      sender_name: message.sender === this.self ? (this.selfName() || t('我')) : message.sender_name,
      created_at: message.created_at,
      body: message.body,
      kind: message.kind === 'file' ? 'file' : 'text',
      file_name: message.file_name,
      parts: message.kind === 'file'
        ? [{ kind: 'file', message_id: message.id, file_name: message.file_name, body: message.body }]
        : [{ kind: 'text', text: message.body }],
    };
  }

  /// One selectable item per visible bubble: a mixed image+text bubble carries
  /// every image plus its caption, so forwarding never loses the text or the
  /// other pictures. `id` is the bubble anchor used by selection mode.
  private forwardItemById(id: string): ForwardItem | null {
    const message = this.messages.find((item) => item.id === id);
    if (!message) return null;
    const batch = this.batches.get(id);
    if (!batch) return this.forwardItem(message);
    const anchorId = this.batchAnchors.get(batch) ?? id;
    const anchor = this.messages.find((item) => item.id === anchorId) ?? message;
    const manifest = this.batchContents.get(batch);
    const parts: ForwardPart[] = manifest
      ? partsFromManifest(
          manifest,
          (messageId) => this.messages.find((item) => item.id === messageId) ?? null,
        )
      : partsFromBatch(
          this.batchCaptions.get(batch) ?? '',
          this.messages
            .filter((item) => this.batches.get(item.id) === batch)
            .map((item) => ({ id: item.id, file_name: item.file_name, body: item.body })),
        );
    if (!parts.length) return this.forwardItem(message);
    return {
      id: anchorId,
      sender_name: anchor.sender === this.self ? (this.selfName() || t('我')) : anchor.sender_name,
      created_at: anchor.created_at,
      body: partsText(parts) || anchor.body,
      kind: 'file',
      file_name: null,
      parts,
    };
  }

  private async copyForwardItems(items: ForwardItem[]): Promise<void> {
    const text = items
      .map((item) =>
        item.parts?.length
          ? partsCopyText(item.parts, t('文件'))
          : item.kind === 'file'
            ? `[${t('文件')}] ${item.file_name ?? item.body}`
            : item.body,
      )
      .join('\n');
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      this.notify(t('复制失败'));
    }
  }

  private async deleteLocalMany(ids: string[]): Promise<void> {
    if (!isTauri() || !ids.length || !this.groupId) return;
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
    await invoke('v1_delete_messages', { kind: 'group', id: this.groupId, ids: [...expanded] });
    // Evict synchronously so the selected bubbles vanish on this tick; the
    // load-time stale sweep misses rows beyond the refreshed window's newest.
    const removed = new Set(expanded);
    this.messages = this.messages.filter((message) => !removed.has(message.id));
    this.paint('auto');
    await this.load();
  }

  /// Mirrors DirectChat.sendForward: text carries its origin and attachments are
  /// re-queued from the backend-resolved local path. Attachments always belong
  /// to this group, so they are resolved here regardless of the target kind.
  private async sendForward(
    items: ForwardItem[],
    target: ForwardTarget,
    progress: (done: number, total: number) => void,
  ): Promise<void> {
    const partsOf = (item: ForwardItem): ForwardPart[] =>
      item.parts?.length
        ? item.parts
        : [
            item.kind === 'file'
              ? { kind: 'file', message_id: item.id, file_name: item.file_name, body: item.body }
              : { kind: 'text', text: item.body },
          ];
    const total = items.reduce((count, item) => count + partsOf(item).length, 0);
    let done = 0;
    const resolvePath = async (messageId: string): Promise<string> => {
      const source = await invoke<{ name: string; path: string } | null>(
        'v1_group_attachment_for_forward',
        { groupId: this.groupId, messageId },
      );
      if (!source) throw new Error(t('文件尚未接收完成或已被移动'));
      return source.path;
    };
    const queueText = async (body: string): Promise<void> => {
      if (target.kind === 'direct') await invoke('v1_queue_direct', { peer: target.id, body });
      else await invoke('v1_queue_group', { groupId: target.id, body, replyTo: null, mentions: [] });
    };
    const queueFile = async (path: string): Promise<void> => {
      if (target.kind === 'direct') await invoke('v1_queue_direct_file', { peer: target.id, path });
      else await invoke('v1_queue_group_file', { groupId: target.id, path });
    };
    const queueMixed = async (
      parts: ({ kind: 'text'; text: string } | { kind: 'image'; path: string })[],
    ): Promise<void> => {
      if (target.kind === 'direct')
        await invoke('v1_queue_direct_mixed', { peer: target.id, parts });
      else await invoke('v1_queue_group_mixed', { groupId: target.id, parts });
    };

    for (const item of items) {
      const parts = partsOf(item);
      const label = `${t('转发自')} ${item.sender_name} · ${formatStamp(item.created_at)}`;
      const images = new Map<ForwardPart, string>();
      const files: string[] = [];
      for (const part of parts) {
        if (part.kind !== 'file') continue;
        const path = await resolvePath(part.message_id);
        if (isImagePart(part)) images.set(part, path);
        else files.push(path);
      }
      if (images.size) {
        // One mixed bubble keeps the original interleaving on the recipient.
        const mixed: ({ kind: 'text'; text: string } | { kind: 'image'; path: string })[] = [];
        let labelled = false;
        for (const part of parts) {
          if (part.kind === 'text') {
            if (!part.text.trim()) continue;
            mixed.push({ kind: 'text', text: labelled ? part.text : `${label}\n${part.text}` });
            labelled = true;
          } else {
            const path = images.get(part);
            if (path) mixed.push({ kind: 'image', path });
          }
        }
        if (!labelled) mixed.unshift({ kind: 'text', text: label });
        await queueMixed(mixed);
        for (const path of files) await queueFile(path);
      } else {
        const text = parts
          .filter((part): part is { kind: 'text'; text: string } => part.kind === 'text')
          .map((part) => part.text)
          .join('\n');
        if (text.trim()) await queueText(`${label}\n${text}`);
        for (const path of files) await queueFile(path);
      }
      done += parts.length;
      progress(done, total);
    }
  }

  clear(): void {
    this.forward.reset();
    if (this.groupId) invalidatePeerAvatars();
    this.groupId = ''; this.readOnly = false; this.generation++; this.notice = ''; this.noticeOpen = false; this.quoted = null;
    this.noticeExpanded = false; this.noticeOverflows = false; this.memberFilter = '';
    this.pickFilter = ''; this.picked.clear(); this.historyPicked.clear(); this.historyPreview = []; this.syncBanner = null; this.bannerGroup = '';
    this.setGroupAvatar(null);
    this.thumbs.clear();
    this.thumbPending.clear();
    this.offers = [];
    this.confirmedOffers.clear();
    this.staged = [];
    this.editorSnapshot = '';
    this.paintStaging();
    this.mentionQuery = null;
    this.mentioned.clear();
    this.closeSearch();
    this.typingMembers.clear();
    this.typingSentAt = 0;
    if (this.typingTimer !== null) { window.clearTimeout(this.typingTimer); this.typingTimer = null; }
  }

  draft(value: string, beforeCaret = value): void {
    if (!this.groupId) return;
    const plainText = stripImageMarkers(value, this.imageRefs());
    this.drafts.set(this.groupId, plainText);
    const match = /(?:^|\s)@([^\s@]{0,32})$/.exec(beforeCaret);
    this.mentionQuery = match ? match[1] : null;
    this.paintMentionPicker();
  }

  /// Called on every composer input so the snapshot tracks typed text as well.
  captureEditor(input: HTMLElement): void {
    this.editorSnapshot = serializeEditor(input);
    const text = editorText(input);
    this.draft(text, caretTextBefore(input));
    // Typing hint: one fire-and-forget frame per 2 s while the input has text.
    if (this.groupId && !this.readOnly && text.trim()) {
      const now = Date.now();
      if (now - this.typingSentAt >= 2000) {
        this.typingSentAt = now;
        void invoke("v1_send_typing", { peer: null, groupId: this.groupId }).catch(() => undefined);
      }
    }
  }

  private imageRefs(staged = this.staged): StagedImageRef[] {
    return staged
      .filter((item): item is Staged & { token: string } => item.image && !!item.token)
      .map((item) => ({ token: item.token, path: item.path, name: item.name, preview: item.preview }));
  }

  async open(groupId: string, name: string, readOnly = false, dissolved = false): Promise<void> {
    if (!isTauri()) return;
    const generation = ++this.generation;
    if (readOnly) {
      const known = await invoke<boolean>("v1_open_group_history", { groupId });
      if (!known) throw new Error(t("本机没有这个群聊的记录"));
    } else {
      await invoke("v1_open_group", { groupId });
    }
    if (generation !== this.generation) return;
    invalidatePeerAvatars();
    this.readOnly = readOnly;
    this.dissolved = dissolved;
    this.groupId = groupId; this.name = name; this.messages = []; this.hasOlder = false;
    this.editorSnapshot = '';
    this.refreshBefore = null; this.loading = false; this.noticeOpen = false;
    this.noticeExpanded = false; this.noticeOverflows = false; this.memberFilter = '';
    this.quoted = null; this.mentionQuery = null; this.mentioned.clear(); this.closeSearch();
    this.typingMembers.clear(); this.typingSentAt = 0;
    if (this.typingTimer !== null) { window.clearTimeout(this.typingTimer); this.typingTimer = null; }
    this.historyPicked.clear(); this.historyPreview = []; this.syncBanner = null; this.bannerGroup = '';
    this.onChange();
    if (!this.self) { try { this.self = await invoke<string>('identity_fingerprint'); } catch { this.self = ''; } }
    await this.loadSidePrefs();
    await Promise.all([this.load(false, true), this.loadMembers(), this.loadAvatar(), this.loadOffers()]);
    // Same guard as the direct chat: retry once when the first page raced the backend.
    if (!this.messages.length && generation === this.generation) {
      window.setTimeout(() => {
        if (generation === this.generation && !this.messages.length) void this.load(false, true);
      }, 300);
    }
    void this.loadNotice(); void this.loadHistoryPreview(); void this.loadSyncBanner();
    void this.loadLocalNotes(); void this.loadGroupFlags();
  }

  /// Public entry: queue behind any in-flight load so a refresh after a local
  /// write always runs and picks up the new message.
  async load(older = false, initial = false): Promise<void> {
    const run = () => this.loadNow(older, initial);
    this.loadTail = this.loadTail.then(run, run);
    return this.loadTail;
  }

  private async loadNow(older = false, initial = false): Promise<void> {
    if (!isTauri() || !this.groupId || this.loading) return;
    const groupId = this.groupId,
      generation = this.generation;
    const first = this.messages[0];
    const before: Cursor | null = older && first ? cursorOf(first) : null;
    if (older && !before) return;
    this.loading = true;
    try {
      const batch = await invoke<GroupMessage[]>("v1_list_group", { groupId, limit: 200, before });
      if (generation !== this.generation || groupId !== this.groupId) return;
      let historical: GroupMessage[] = [];
      if (!older && !initial && this.refreshBefore && first) {
        historical = await invoke<GroupMessage[]>("v1_list_group", {
          groupId,
          limit: 200,
          before: this.refreshBefore,
        });
        if (generation !== this.generation || groupId !== this.groupId) return;
      }
      if (!older) {
        const tail = (historical.length ? historical : batch).at(-1);
        this.refreshBefore = first && tail && compare(first, tail) < 0 ? cursorOf(tail) : null;
      }
      const fetched = [...batch, ...historical];
      // Same stale-bubble rule as direct chat: a delete changes the DB, but a
      // pure merge would keep the cached bubble until the conversation reopens.
      const fetchedIds = new Set(fetched.map((message) => message.id));
      const sortedFetched = [...fetched].sort(compare);
      const oldest = sortedFetched[0];
      const newest = sortedFetched.at(-1);
      const stale = (message: GroupMessage): boolean =>
        !!oldest && !!newest &&
        compare(message, oldest) >= 0 && compare(message, newest) <= 0 &&
        !fetchedIds.has(message.id);
      const kept = fetched.length === 0 && !older
        ? []
        : this.messages.filter((message) => !fetchedIds.has(message.id) && !stale(message));
      const merged = new Map(kept.map((message) => [message.id, message]));
      for (const message of fetched) merged.set(message.id, message);
      const next = [...merged.values()].sort(compare);
      const changed =
        next.length !== this.messages.length ||
        next.some(
          (item, i) =>
            item.id !== this.messages[i]?.id ||
            item.recalled_at !== this.messages[i]?.recalled_at ||
            item.pending !== this.messages[i]?.pending ||
            item.file_status !== this.messages[i]?.file_status ||
            item.file_transferred !== this.messages[i]?.file_transferred,
        );
      this.messages = next;
      if (this.pruneConfirmedOffers()) this.paintOffers();
      for (const message of next) {
        const active = message.kind === 'file' && message.file_status === 'transferring';
        this.speeds.sample(message.id, message.file_transferred ?? 0, active);
      }
      await this.loadBatches();
      if (older || initial) this.hasOlder = batch.length === 200;
      if (changed || older || initial) this.paint(initial ? "bottom" : older ? "preserve" : "auto");
    } catch {
      if (generation === this.generation) this.status("#group-error", t("无法读取群聊记录"));
    } finally {
      // Released unconditionally: a generation bump used to leave `loading` true
      // forever, which blocked every later load and kept the pane empty.
      this.loading = false;
    }
  }

  async loadMembers(): Promise<void> {
    if (!isTauri() || !this.groupId) return;
    const groupId = this.groupId,
      generation = this.generation;
    try {
      const [members, contacts] = await Promise.all([
        invoke<GroupMember[]>("v1_list_group_members", { groupId }),
        invoke<Contact[]>("v1_list_contacts"),
      ]);
      if (generation !== this.generation) return;
      if (
        this.members.some(
          (old) =>
            old.active && !members.some((member) => member.member === old.member && member.active),
        )
      ) {
        invalidatePeerAvatars();
      }
      this.members = members;
      this.contacts = contacts.filter(contact => contact.trust_state === 'verified');
      if (members.length) {
        this.owner = members.find(member => member.role === 'owner')?.member ?? this.owner;
        this.isOwner = this.owner === this.self;
        this.myRole = members.find(member => member.member === this.self && member.active)?.role ?? 'member';
      }
      const leave = this.root.querySelector<HTMLButtonElement>('#group-leave');
      if (leave) leave.textContent = this.isOwner ? t('解散群聊') : t('退出群聊');
      this.paintMembers();
      this.paintSubtitle();
      this.paintSearchMembers();
    } catch {
      this.status("#group-error", t("无法读取群成员"));
    }
  }

  notify(text: string): void {
    this.status("#group-error", text);
  }

  /// Group files waiting for a local yes/no after the sender's offer was deferred.
  async refreshOffers(): Promise<void> {
    await this.loadOffers();
  }

  private async loadOffers(): Promise<void> {
    if (!isTauri() || !this.groupId) return;
    const groupId = this.groupId,
      generation = this.generation;
    try {
      const offers = await invoke<FileOffer[]>("v1_group_file_offer_requests", { groupId });
      if (generation !== this.generation || groupId !== this.groupId) return;
      const added = offers.some(
        (offer) => !this.offers.some((old) => old.message_id === offer.message_id),
      );
      this.offers = offers;
      this.paintOffers();
      // Group offer cards sit at the top of the history. Reveal a fresh one so
      // the pending file is visible instead of scrolling off above the viewport.
      if (added) {
        const box = this.root.querySelector<HTMLElement>("#group-offers");
        box?.scrollIntoView({ block: "nearest" });
      }
    } catch {
      /* the group view still works without the pending list */
    }
  }

  private paintOffers(): void {
    const box = this.root.querySelector<HTMLElement>("#group-offers");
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
      meta.textContent = `${this.formatSize(offer.total)} · ${new Date(offer.created_at * 1000).toLocaleString()}${t("· 群文件等待确认")}`;
      text.append(title, meta);
      const actions = document.createElement("div");
      actions.className = "file-actions";
      const accept = document.createElement("button");
      accept.className = "outline";
      accept.textContent = t("接收");
      accept.dataset.action = "accept-group-file-offer";
      accept.dataset.id = offer.message_id;
      const saveAs = document.createElement("button");
      saveAs.className = "outline";
      saveAs.textContent = t("另存为…");
      saveAs.dataset.action = "saveas-group-file-offer";
      saveAs.dataset.id = offer.message_id;
      const reject = document.createElement("button");
      reject.className = "linkish";
      reject.textContent = t("拒绝");
      reject.dataset.action = "reject-group-file-offer";
      reject.dataset.id = offer.message_id;
      actions.append(accept, saveAs, reject);
      card.append(text, actions);
      box.append(card);
    }
    for (const offer of this.confirmedOffers.values()) {
      const card = document.createElement('div'); card.className = 'offer-card confirmed';
      const text = document.createElement('div'); text.className = 'offer-text';
      const title = document.createElement('div'); title.className = 'file-title'; title.textContent = offer.name;
      const meta = document.createElement('small'); meta.className = 'file-meta';
      meta.textContent = `${this.formatSize(offer.total)} · ${t('已确认 · 等待对方开始传输')}`;
      text.append(title, meta);
      const progress = document.createElement('div'); progress.className = 'file-progress';
      const fill = document.createElement('i'); fill.style.width = '36%'; fill.style.opacity = '0.55';
      progress.append(fill); card.append(text, progress); box.append(card);
    }
    box.hidden = !box.childElementCount;
  }

  private pruneConfirmedOffers(): boolean {
    let changed = false;
    for (const id of [...this.confirmedOffers.keys()]) {
      if (this.messages.some((message) => message.id === id && message.kind === 'file')) {
        this.confirmedOffers.delete(id); changed = true;
      }
    }
    return changed;
  }

  async resolveOffer(
    id: string,
    accept: boolean,
    options: { dir?: string; remember?: boolean } = {},
  ): Promise<void> {
    if (!isTauri() || !id || !this.groupId) return;
    try {
      if (options.remember)
        await invoke("v1_remember_file_source", { source: `group:${this.groupId}` });
      await invoke("v1_resolve_file_offer", { id, accept, dir: options.dir ?? null });
      const accepted = this.offers.find((offer) => offer.message_id === id);
      this.offers = this.offers.filter((offer) => offer.message_id !== id);
      if (accept && accepted) this.confirmedOffers.set(id, accepted);
      else this.confirmedOffers.delete(id);
      this.paintOffers();
      document.dispatchEvent(new CustomEvent("qbird:offer-resolved", { detail: id }));
      this.status(
        "#group-file-status",
        accept ? t("已确认 · 等待对方开始传输") : t("已拒绝该群文件"),
      );
    } catch (error) {
      this.status("#group-error", trError(error, t("无法更新文件确认状态")));
    }
  }

  async saveOfferAs(id: string): Promise<void> {
    if (!isTauri() || !id) return;
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: t("选择该群文件的保存位置"),
      });
      if (typeof picked !== "string") return;
      await this.resolveOffer(id, true, { dir: picked });
    } catch (error) {
      this.status("#group-error", trError(error, t("无法选择保存位置")));
    }
  }

  async pick(kind: "image" | "file"): Promise<void> {
    if (!isTauri() || !this.groupId || this.attaching) return;
    this.attaching = true;
    try {
      const selected = await open({
        multiple: kind === "image",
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
      this.status("#group-error", trError(error, t("无法打开文件选择器")));
    } finally {
      this.attaching = false;
    }
  }

  /// Puts picked, dropped or pasted files into the composer staging area so the
  /// user can review them and mix them with text before anything is queued.
  async stagePaths(paths: string[]): Promise<void> {
    if (!isTauri() || !this.groupId || !paths.length) return;
    this.attaching = true;
    this.status("#group-file-status", t("正在准备预览…"));
    try {
      for (const path of paths) {
        if (this.staged.some((item) => item.path === path)) continue;
        const name = path.split(/[\\/]/).pop() ?? path;
        const image = /\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
        let preview: string | null = null;
        if (image) preview = await invoke<string>("v1_local_preview", { path }).catch(() => null);
        let token: string | null = null;
        if (image) {
          const input = this.root.querySelector<HTMLElement>("#group-input");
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
            const text = editorText(input);
            this.draft(text, caretTextBefore(input));
          }
        }
        this.staged.push({ path, name, image, preview, token });
      }
      this.paintStaging();
      this.status(
        "#group-file-status",
        this.staged.length
          ? `${t("已添加")}${this.staged.length}${t("个附件：图片已插入光标位置，点「发送」一起发出。")}`
          : "",
      );
    } finally {
      this.attaching = false;
    }
  }

  /// Inserts a saved sticker at the caret like a built-in emoji: repeatable and
  /// mixable with text. Never de-duplicates by path — the same sticker may be
  /// inserted many times in one draft.
  async insertSticker(path: string, label: string): Promise<void> {
    if (!this.groupId) return;
    const input = this.root.querySelector<HTMLElement>("#group-input");
    if (!input) return;
    const preview = await invoke<string>('v1_local_preview', { path }).catch(() => null);
    let marker = '';
    do {
      marker = `【${t('图片')}${++this.markerSequence}】`;
    } while (input.textContent?.includes(marker) || this.staged.some((item) => item.token === marker));
    insertImageNode(input, createImageNode(input.ownerDocument, marker, label, preview));
    this.staged.push({ path, name: label, image: true, preview, token: marker });
    this.editorSnapshot = serializeEditor(input);
    this.draft(editorText(input), caretTextBefore(input));
    this.status(
      '#group-file-status',
      `${t('已插入表情')}${this.staged.filter((item) => item.image).length}${t('个，可继续输入文字或其他表情，点发送一起发出。')}`,
    );
  }

  unstage(index: number): void {
    if (index < 0 || index >= this.staged.length) return;
    const [item] = this.staged.splice(index, 1);
    const input = this.root.querySelector<HTMLElement>("#group-input");
    if (item.token && input) removeImageNode(input, item.token);
    if (input) {
      this.editorSnapshot = serializeEditor(input);
      this.draft(editorText(input), caretTextBefore(input));
    }
    this.paintStaging();
    this.status(
      "#group-file-status",
      this.staged.length ? `${t("还剩")}${this.staged.length}${t("个附件")}` : t("已清空附件"),
    );
  }

  moveImage(index: number, direction: -1 | 1): void {
    const item = this.staged[index];
    const input = this.root.querySelector<HTMLElement>("#group-input");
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
    const box = this.root.querySelector<HTMLElement>("#group-staging");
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
            `<div class="staged-item is-file" title="${escapeHtml(item.name)}"><span class="staged-name">${escapeHtml(item.name)}</span><button type="button" class="staged-remove" data-action="group-unstage" data-index="${index}" aria-label="${t("移除")}${escapeHtml(item.name)}">×</button></div>`,
        )
        .join("") + `<span class="staged-hint">${t("普通文件单独确认接收")}</span>`;
  }

  async queueImages(paths: string[]): Promise<void> {
    if (!this.groupId || this.attaching || !paths.length) return;
    await this.stagePaths(paths);
  }

  private async loadBatches(): Promise<void> {
    if (!isTauri() || !this.groupId) return;
    try {
      const rows = await invoke<{ message_id: string; batch_id: string; anchor_id: string; caption: string; mixed_content: { parts: MixedContentManifestPart[] } | null }[]>('v1_image_batches', { kind: 'group', target: this.groupId });
      this.batches.clear(); this.batchCaptions.clear(); this.batchAnchors.clear(); this.batchContents.clear();
      for (const row of rows) {
        this.batches.set(row.message_id, row.batch_id);
        this.batchCaptions.set(row.batch_id, row.caption);
        this.batchAnchors.set(row.batch_id, row.anchor_id);
        // Rust sends `{ parts: [...] }`; guard the shape so a field change cannot
        // turn the bubble loop into "content is not iterable".
        if (Array.isArray(row.mixed_content?.parts)) this.batchContents.set(row.batch_id, row.mixed_content!.parts);
      }
    } catch { /* keep the previous grouping */ }
  }

  async queuePaths(paths: string[]): Promise<void> {
    // A drop or pick that is all images becomes one bubble, same as the image button.
    if (paths.length && paths.every((path) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(path))) {
      await this.queueImages(paths);
      return;
    }
    for (const path of paths) await this.queuePath(path);
  }

  async queuePath(path: string): Promise<void> {
    if (!this.groupId || this.attaching) return;
    const groupId = this.groupId,
      generation = this.generation;
    this.attaching = true;
    this.status("#group-file-status", t("正在计算校验值…"), true);
    try {
      const message = await invoke<GroupMessage>("v1_queue_group_file", { groupId, path });
      if (generation === this.generation) {
        if (!this.messages.some((item) => item.id === message.id)) {
          this.messages.push(message);
          this.messages.sort(compare);
        }
        this.paint("bottom");
        this.status(
          "#group-file-status",
          `${t("已加入待发送：")}${message.file_name ?? message.body}${t("（对方在线后自动传输）")}`,
        );
        this.dispatchChanged();
      }
    } catch (error) {
      if (generation === this.generation)
        this.status("#group-file-status", trError(error, t("无法加入群文件")));
    } finally {
      this.attaching = false;
    }
  }

  private formatSize(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
  }

  private fileStatusText(message: GroupMessage, speed = 0): string {
    const total = message.file_size ?? 0;
    const done = message.file_transferred ?? 0;
    const incoming = message.sender !== this.self;
    if (message.file_status === 'completed') return incoming ? t('已接收') : t('对方已接收文件');
    if (message.file_status === 'failed') return message.file_error ?? t('传输失败');
    if (message.file_status === 'paused') {
      if (message.file_error === t('等待对方确认接收'))
        return incoming ? t('等待你确认接收') : t('邀请已送达 · 等待对方确认');
      return message.file_error ?? t('已暂停');
    }
    if (message.file_status === 'pending') {
      if (message.file_error === t('等待对方确认接收'))
        return incoming ? t('等待你确认接收') : t('邀请已送达 · 等待对方确认');
      return incoming ? t('等待接收') : t('排队中 · 等待连接');
    }
    if (message.file_status === 'transferring') {
      const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
      const bits = speed > 0 ? ` · ${formatSpeed(speed)}` : '';
      const eta = remainingSeconds(done, total, speed);
      const etaText = eta >= 60 ? ` · ${t('剩余 {minutes} 分钟', { minutes: Math.ceil(eta / 60) })}` : eta > 0 ? ` · ${t('剩余 {seconds} 秒', { seconds: Math.ceil(eta) })}` : '';
      return `${t('传输中')}${percent}%${bits}${etaText}`;
    }
    // A pending transfer with an error is waiting on the recipient's yes/no,
    // not stuck in an unexplained "waiting to transfer" state.
    if (message.file_error) return message.file_error;
    return t("等待传输");
  }

  private isImageMessage(message: GroupMessage): boolean {
    return message.kind === "file" && /\.(png|jpe?g|gif|webp|bmp)$/i.test(message.file_name ?? "");
  }

  /// HEIC is accepted too: the sticker backend transcodes it on import. This
  /// stays separate from isImageMessage so previews keep their existing scope.
  private isStickerCandidate(message: GroupMessage): boolean {
    return message.kind === "file" && /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(message.file_name ?? "");
  }

  private async loadThumbnail(id: string): Promise<void> {
    if (this.thumbs.has(id) || this.thumbPending.has(id)) return;
    this.thumbPending.add(id);
    try {
      const preview = await invoke<{ name: string; data_url: string } | null>(
        "v1_read_group_attachment",
        { groupId: this.groupId, messageId: id },
      );
      if (preview) {
        this.thumbs.set(id, preview.data_url);
        // A thumbnail grows the history after the initial scroll. If the reader
        // was following the newest message, keep them pinned to the bottom.
        const history = this.root.querySelector<HTMLElement>('#group-history');
        const atBottom = !!history && history.scrollHeight - history.clientHeight - history.scrollTop < 40;
        this.paint("preserve");
        if (atBottom && history) history.scrollTop = history.scrollHeight;
      }
    } catch {
      /* 预览失败时保留文件卡片 */
    } finally {
      this.thumbPending.delete(id);
    }
  }

  async send(): Promise<void> {
    const input = this.root.querySelector<HTMLElement>("#group-input");
    const button = this.root.querySelector<HTMLButtonElement>('button[data-action="group-send"]');
    if (!this.groupId || this.readOnly || !input || this.sending) return;
    const groupId = this.groupId,
      generation = this.generation,
      parts = editorParts(input),
      body = editorText(input);
    const staged = this.staged.slice();
    const imageRefs = this.imageRefs(staged);
    const plainBody = body;
    if (!this.members.some((member) => member.member === this.self && member.active)) {
      this.status("#group-error", t("该群聊已解散，或你已不在群中"));
      return;
    }
    if (!body.trim() && !staged.length) {
      this.status("#group-error", t("请输入消息，或先添加图片/文件"));
      return;
    }
    const mentions = [...this.mentioned.entries()]
      .filter(([, name]) => plainBody.includes(`@${name}`))
      .map(([member]) => member);
    this.sending = true;
    if (button) button.disabled = true;
    this.status("#group-error", "");
    try {
      if (staged.length) {
        this.status("#group-file-status", t("正在计算校验值…"), true);
        const images = staged.filter((item) => item.image);
        const files = staged.filter((item) => !item.image).map((item) => item.path);
        if (images.length) {
          // A mixed bubble cannot carry a quote or @mentions yet; fail loudly
          // instead of silently dropping them (and leaving a stale quote armed).
          if (this.quoted || mentions.length) {
            this.status("#group-error", t("引用和@提醒暂不能与图片一起发送，请分开发送"));
            return;
          }
          const queueParts = editorQueueParts(parts, imageRefs);
          if (queueParts.filter((part) => part.kind === "image").length !== images.length) {
            this.status("#group-error", t("图片节点已改变，请移除并重新添加图片"));
            return;
          }
          const sent = await invoke<GroupMessage[]>("v1_queue_group_mixed", {
            groupId,
            parts: queueParts,
          });
          for (const item of sent) {
            if (!this.messages.some((existing) => existing.id === item.id))
              this.messages.push(item);
          }
          this.messages.sort(compare);
          await this.loadBatches();
        }
        for (const path of files)
          await invoke<GroupMessage>("v1_queue_group_file", { groupId, path });
        if (!images.length && plainBody.trim()) {
          await invoke<GroupMessage>("v1_queue_group", {
            groupId,
            body: plainBody,
            replyTo: this.quoted?.id ?? null,
            mentions,
          });
        }
        this.staged = [];
        this.editorSnapshot = '';
        this.paintStaging();
        if (this.drafts.get(groupId) === plainBody) this.drafts.set(groupId, "");
        if (generation === this.generation) {
          if (input.isConnected && editorText(input) === body) setEditorText(input, '');
          if (images.length || body.trim()) this.quoted = null;
          this.mentioned.clear(); this.mentionQuery = null;
          await this.load(false, true);
          this.paint("bottom");
          this.paintReplyBar();
          this.paintMentionPicker();
          this.dispatchChanged();
          this.status(
            "#group-file-status",
            // Images go out immediately; only plain files (peer must confirm) warrant
            // the "queued" hint.
            files.length
              ? images.length
                ? `${t("已加入待发送：")}${images.length}${t("张图片")}${plainBody.trim() ? t("与文字") : ""}，${files.length}${t("个普通文件")}${t("（成员在线后自动发送）")}`
                : `${t("已加入待发送：")}${files.length}${t("个文件")}${plainBody.trim() ? "，文字已单独发送" : ""}${t("（成员在线后自动发送）")}`
              : "",
          );
        }
        return;
      }
      const message = await invoke<GroupMessage>("v1_queue_group", {
        groupId,
        body,
        replyTo: this.quoted?.id ?? null,
        mentions,
      });
      if (this.drafts.get(groupId) === plainBody) this.drafts.set(groupId, "");
      if (generation === this.generation) {
        if (input.isConnected && editorText(input) === body) setEditorText(input, "");
        if (!this.messages.some((item) => item.id === message.id)) {
          this.messages.push(message);
          this.messages.sort(compare);
        }
        this.quoted = null;
        this.mentioned.clear();
        this.mentionQuery = null;
        this.paint("bottom");
        this.paintReplyBar();
        this.paintMentionPicker();
        this.dispatchChanged();
      }
    } catch (error) {
      if (generation === this.generation)
        this.status("#group-error", trError(error, t("无法保存待发送消息")));
    } finally {
      this.sending = false;
      if (button?.isConnected) button.disabled = false;
    }
  }

  async hide(): Promise<void> {
    if (!this.groupId) return;
    const groupId = this.groupId,
      generation = this.generation;
    try {
      await invoke("v1_hide_group", { groupId });
      if (generation === this.generation) {
        this.clear();
        this.onChange();
        workspace.notify(t("已隐藏会话；收到新消息时会重新出现。"));
      }
    } catch {
      if (generation === this.generation) this.status("#group-error", t("无法隐藏会话"));
    }
  }

  async leave(): Promise<void> {
    await this.exitGroup();
  }

  async dissolve(): Promise<void> {
    if (!this.isOwner) return;
    await this.exitGroup();
  }

  /// Single path for both exits: ask, then leave or dissolve, then drop the open
  /// chat. Nothing is invoked unless the confirmation is accepted.
  private async exitGroup(): Promise<void> {
    if (!this.groupId) return;
    const kind = await confirmGroupExit(this.isOwner, t, showConfirm);
    if (!kind) return;
    const groupId = this.groupId, generation = this.generation;
    try {
      await invoke(groupExitCommand(kind), { groupId });
      if (generation === this.generation) { this.clear(); this.onChange(); }
    } catch (error) {
      if (generation === this.generation) {
        this.status('#group-error', trError(error, t(kind === 'dissolve' ? '无法解散群聊' : '无法退出群聊')));
      }
    }
  }

  /// Sends the whole checked batch in one command; the backend validates
  /// permissions, contacts and the size cap atomically.
  async addMembers(): Promise<void> {
    const members = [...this.picked];
    if (!this.groupId || !members.length) return;
    const groupId = this.groupId, generation = this.generation;
    try {
      await invoke('v1_add_group_members', { groupId, members });
      if (this.syncEnabled && this.historyPicked.size) {
        await invoke('v1_sync_group_history', {
          groupId, members, ids: [...this.historyPicked], fromName: this.selfName(),
        });
      }
      if (generation === this.generation) {
        this.picked.clear(); this.pickFilter = '';
        this.closePickModal();
        await this.loadMembers();
      }
    } catch (error) { if (generation === this.generation) this.notify(trError(error, t('无法添加成员'))); }
  }

  /// Owner-only: appoint or revoke an administrator, then repaint the card.
  async setAdmin(member: string, isAdmin: boolean): Promise<void> {
    try {
      await invoke('v1_set_group_admin', { groupId: this.groupId, member, isAdmin });
      await this.loadMembers();
    } catch (error) { this.notify(trError(error, t('无法设置管理员'))); }
  }

  async removeMember(member: string): Promise<void> {
    if (!this.groupId || !member) return;
    const groupId = this.groupId,
      generation = this.generation;
    try {
      await invoke("v1_remove_group_member", { groupId, member });
      if (generation === this.generation) await this.loadMembers();
    } catch (error) {
      if (generation === this.generation)
        this.status("#group-error", trError(error, t("无法移除成员")));
    }
  }

  async transferOwner(member: string): Promise<void> {
    if (!this.groupId || !member || !this.isOwner) return;
    const groupId = this.groupId,
      generation = this.generation;
    const target = this.members.find((item) => item.member === member);
    if (!target) return;
    if (
      !(await showConfirm(
        `${t("确认把群主转让给")}${target.display_name}${t("？转让后你将不再拥有管理权限。")}`,
      ))
    )
      return;
    try {
      await invoke("v1_transfer_group_owner", { groupId, member });
      if (generation === this.generation) {
        this.status(
          "#group-error",
          `${t("群主已转让给")}${target.display_name}${t("；通知会在对方在线时送达。")}`,
        );
        await this.loadMembers();
        this.dispatchChanged();
      }
    } catch (error) {
      if (generation === this.generation)
        this.status("#group-error", trError(error, t("无法转让群主")));
    }
  }

  /// The header used to carry a 成员 button that toggled an inline panel; the
  /// sidebar now owns that content, so the entry point moves to the same handle.
  toggleMembers(): void { this.toggleSide(); }

  toggleSide(): void {
    this.sideOpen = !this.sideOpen;
    this.applySide();
    void writeUiPref(GROUP_SIDE_PREF, serializeSidePanel({ open: this.sideOpen, width: this.sideWidth }));
  }

  get sideMode(): 'brief' | 'detail' { return this.sideModeValue; }

  toggleSideMode(): void {
    this.setSideMode(this.sideMode === 'brief' ? 'detail' : 'brief');
  }

  private setSideMode(mode: 'brief' | 'detail'): void {
    this.sideModeValue = mode;
    if (!this.sideOpen) this.toggleSide();
    else this.applySide();
    this.onChange();
    void writeUiPref(GROUP_SIDE_MODE_PREF, mode);
  }

  toggleNoticeExpanded(): void {
    this.noticeExpanded = !this.noticeExpanded;
    this.paintNotice();
  }

  /// QQ-style "查看更多" under the member tile grid: reveals the full member
  /// list (with its filter box) inline instead of navigating elsewhere.
  toggleMemberDetail(): void {
    this.memberDetailOpen = !this.memberDetailOpen;
    const detail = this.root.querySelector<HTMLElement>('#group-member-detail');
    if (detail) detail.hidden = !this.memberDetailOpen;
    const more = this.root.querySelector<HTMLElement>('#group-member-more');
    if (more) more.textContent = this.memberDetailOpen ? `${t('收起')} ▴` : `${t('查看更多')} ▾`;
    if (detail) this.paintMembers();
  }

  get sideVisible(): boolean { return this.sideOpen; }

  /// `isOwner` is resolved from the member list, so the header menu needs a
  /// public read to decide which group-only entries to show.
  get isGroupOwner(): boolean { return this.isOwner; }

  /// Owners and administrators manage members; the tier decides what each sees.
  get canManage(): boolean { return this.isOwner || this.myRole === 'admin'; }

  /// Reflects the in-memory sidebar state onto the DOM. Called after every
  /// re-render because `view()` rebuilds the whole section.
  private applySide(): void {
    const side = this.root.querySelector<HTMLElement>('#group-side');
    if (!side) return;
    side.classList.toggle('collapsed', !this.sideOpen);
    side.style.setProperty('--side-width', `${this.sideWidth}px`);
    side.setAttribute('aria-label', this.sideOpen ? t('收起群信息') : t('展开群信息'));
    this.paintNotice();
  }

  private async loadSidePrefs(): Promise<void> {
    if (this.sidePrefsLoaded) return;
    this.sidePrefsLoaded = true;
    const prefs = parseSidePanel(await readUiPref(GROUP_SIDE_PREF));
    this.sideOpen = prefs.open;
    this.sideWidth = prefs.width;
    this.sideModeValue = (await readUiPref(GROUP_SIDE_MODE_PREF)) === 'detail' ? 'detail' : 'brief';
    this.showGroupNames = await readShowGroupNames();
    this.applySide();
    this.paintSettings();
  }

  /// Alias and remark are device-only; two members can set different notes.
  private async loadLocalNotes(): Promise<void> {
    const groupId = this.groupId, generation = this.generation;
    if (!groupId) return;
    const [alias, remark] = await Promise.all([readGroupAlias(groupId), readGroupRemark(groupId)]);
    if (generation !== this.generation) return;
    this.groupAlias = alias; this.groupRemark = remark;
    this.paintSettings();
  }

  /// Mute and pin live on the conversation row. Read them on open so the two
  /// surfaces never disagree, and refresh after either surface writes.
  private async loadGroupFlags(): Promise<void> {
    const groupId = this.groupId, generation = this.generation;
    if (!isTauri() || !groupId) return;
    try {
      const list = await invoke<{ id: string; kind: string; muted: boolean; pinned: boolean }[]>('v1_list_conversations');
      const row = list.find(item => item.kind === 'group' && item.id === groupId);
      if (generation !== this.generation || !row) return;
      this.muted = row.muted; this.pinned = row.pinned;
      this.paintSettings();
    } catch { /* leave the last known state on screen */ }
  }

  private paintSettings(): void {
    const name = this.root.querySelector<HTMLElement>('#group-setting-name');
    if (name) name.textContent = this.name;
    for (const [id, value] of [['group-alias', this.groupAlias], ['group-remark', this.groupRemark]] as const) {
      const input = this.root.querySelector<HTMLInputElement>(`#${id}`);
      if (input && document.activeElement !== input) input.value = value;
    }
    const names = this.root.querySelector<HTMLInputElement>('#group-setting-names');
    if (names) names.checked = this.showGroupNames;
    const muted = this.root.querySelector<HTMLInputElement>('#group-setting-muted');
    if (muted) muted.checked = this.muted;
    const pinned = this.root.querySelector<HTMLInputElement>('#group-setting-pinned');
    if (pinned) pinned.checked = this.pinned;
  }

  async setShowGroupNames(value: boolean): Promise<void> {
    this.showGroupNames = value;
    const list = this.root.querySelector<HTMLElement>('#group-messages');
    if (list) list.classList.toggle('messages-hide-names', !value);
    this.paintSettings();
    await writeShowGroupNames(value);
  }

  private async setMuted(value: boolean): Promise<void> {
    if (!this.groupId) return;
    try {
      await invoke('v1_set_conversation_muted', { kind: 'group', id: this.groupId, muted: value });
      this.muted = value; this.paintSettings(); this.onChange();
    } catch (error) { this.notify(trError(error, t('无法更新消息提醒'))); }
  }

  private async setPinned(value: boolean): Promise<void> {
    if (!this.groupId) return;
    try {
      await invoke('v1_set_conversation_pinned', { kind: 'group', id: this.groupId, pinned: value });
      this.pinned = value; this.paintSettings(); this.onChange();
    } catch (error) { this.notify(trError(error, t('无法更新置顶'))); }
  }

  /// The ⋯ entry opens the full sidebar and scrolls to the settings card.
  openSettings(): void {
    if (this.sideMode !== 'detail') this.setSideMode('detail');
    if (!this.sideOpen) this.toggleSide();
    this.root.querySelector<HTMLElement>('#group-settings')?.scrollIntoView({ block: 'nearest' });
    this.paintSettings();
  }

  /// Deletes only this device's copy; the backend also removes downloaded files.
  async clearHistory(): Promise<void> {
    if (!this.groupId || !(await showConfirm(t('确定清空本机的群聊记录吗？已下载的群文件也会被删除。')))) return;
    const groupId = this.groupId, generation = this.generation;
    try {
      await invoke('v1_delete_group_history', { groupId });
      if (generation !== this.generation) return;
      this.messages = []; this.hasOlder = false; this.refreshBefore = null;
      this.batches.clear();
      this.renderedBatches.clear(); this.offers = []; this.confirmedOffers.clear();
      this.paint('bottom'); this.onChange();
    } catch (error) { this.notify(trError(error, t('无法清空聊天记录'))); }
  }

  toggleNoticeEditor(): void {
    this.noticeOpen = !this.noticeOpen;
    this.paintNotice();
  }

  /// The notice is read from the sidebar card; the editor stays a full-width
  /// strip above the history because it is a form, not a read view.
  private paintNotice(): void {
    const text = this.root.querySelector<HTMLElement>('#group-notice-text');
    if (text) {
      text.textContent = this.notice || t('暂无公告');
      text.classList.toggle('expanded', this.noticeExpanded);
      text.classList.toggle('empty', !this.notice);
      // Measured only while clamped and visible: an expanded block always fits
      // its own box, and a collapsed sidebar reports zero for both values, so
      // the cached result is what keeps the collapse control on screen.
      if (this.notice && !this.noticeExpanded && text.clientHeight > 0) {
        this.noticeOverflows = text.scrollHeight - text.clientHeight > 1;
      }
    }
    const more = this.root.querySelector<HTMLButtonElement>('#group-notice-more');
    if (more) {
      more.hidden = !this.notice || !this.noticeOverflows;
      more.textContent = this.noticeExpanded ? t('收起') : t('展开');
    }
    const edit = this.root.querySelector<HTMLButtonElement>('button[data-action="group-notice-edit"]');
    if (edit) edit.hidden = !this.isOwner || this.readOnly;
    const editor = this.root.querySelector<HTMLElement>('#group-notice-editor');
    if (editor) {
      editor.hidden = !this.noticeOpen;
      if (this.noticeOpen) {
        const input = editor.querySelector<HTMLTextAreaElement>("#group-notice-input");
        if (input && document.activeElement !== input) input.value = this.notice;
      }
    }
  }

  /// Reads the latest announcement; called on open and when conversations change.
  async loadNotice(): Promise<void> {
    if (!isTauri() || !this.groupId) return;
    const generation = this.generation,
      groupId = this.groupId;
    try {
      const notice = await invoke<string | null>("v1_group_notice", { groupId });
      if (generation !== this.generation || groupId !== this.groupId) return;
      this.notice = notice ?? "";
      this.paintNotice();
    } catch {
      /* keep the previously shown notice */
    }
  }

  async saveNotice(value: string): Promise<void> {
    if (!this.groupId || !this.isOwner) return;
    const status = this.root.querySelector<HTMLElement>("#group-notice-status");
    try {
      await invoke("v1_set_group_notice", { groupId: this.groupId, notice: value });
      this.notice = value;
      this.noticeOpen = false;
      this.paintNotice();
    } catch (error) {
      if (status)
        status.textContent =
          typeof error === "string" && error.length <= 200 ? error : t("保存失败，请重试");
    }
  }

  toggleSearch(): void {
    this.searchOpen = !this.searchOpen;
    const box = this.root.querySelector<HTMLElement>("#group-search");
    if (box) box.hidden = !this.searchOpen;
    if (this.searchOpen) {
      const input = this.root.querySelector<HTMLInputElement>("#group-search-query");
      input?.focus();
      this.paintSearchMembers();
      this.paintSearch();
    }
  }

  closeSearch(): void {
    this.searchOpen = false;
    this.searchResults = [];
    this.searchStatus = "";
    this.searchBusy = false;
    const box = this.root.querySelector<HTMLElement>("#group-search");
    if (box) box.hidden = true;
  }

  searchDraft(field: "query" | "member" | "category", value: string): void {
    if (field === "query") this.searchQuery = value;
    if (field === "member") this.searchMember = value;
    if (field === "category")
      this.searchCategory =
        value === "text" || value === "file" || value === "image" ? value : "all";
  }

  async runSearch(): Promise<void> {
    if (!isTauri() || !this.groupId || this.searchBusy) return;
    const groupId = this.groupId,
      generation = this.generation;
    this.searchBusy = true;
    this.searchStatus = t("正在搜索…");
    this.searchResults = [];
    this.paintSearch();
    try {
      const results = await invoke<GroupMessage[]>("v1_search_group", {
        groupId,
        query: this.searchQuery,
        category: this.searchCategory,
        member: this.searchMember || null,
        limit: 50,
        offset: 0,
      });
      if (generation !== this.generation) return;
      this.searchResults = results;
      this.searchStatus = results.length
        ? `${t("找到")}${results.length}${t("条")}`
        : t("没有匹配的记录");
    } catch (error) {
      if (generation === this.generation) this.searchStatus = trError(error, t("搜索失败"));
    } finally {
      this.searchBusy = false;
      if (generation === this.generation) this.paintSearch();
    }
  }

  /// Quote an existing message; file quotes stay behind the experimental switch.
  async quote(messageId: string): Promise<void> {
    const message = this.messages.find((item) => item.id === messageId);
    if (!message) return;
    const image = this.isImageMessage(message);
    if (message.kind === 'file' && !image) {
      try {
        const settings = await invoke<{ group_file_quote: boolean }>("v1_experiment_settings");
        if (!settings.group_file_quote) {
          this.status("#group-error", t("群文件引用实验功能未开启（设置 → 实验功能）"));
          return;
        }
      } catch {
        this.status("#group-error", t("无法读取实验设置"));
        return;
      }
    }
    const batch = image ? this.batches.get(message.id) : undefined;
    const caption = batch ? this.batchCaptions.get(batch)?.trim() : '';
    this.quoted = {
      id: batch ? this.batchAnchors.get(batch) ?? message.id : message.id,
      name: message.sender_name,
      preview: image ? caption ? previewOf(caption) : t('图片') : previewOf(message.body),
    };
    this.paintReplyBar();
    const input = this.root.querySelector<HTMLElement>("#group-input");
    input?.focus();
  }

  cancelQuote(): void {
    this.quoted = null;
    this.paintReplyBar();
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
    const node = this.root.querySelector<HTMLElement>(`#group-messages [data-id="${messageId}"]`);
    if (!node) {
      this.status("#group-error", t("原消息不在当前记录中，可能尚未同步"));
      return;
    }
    node.scrollIntoView({ block: "center" });
    node.classList.add("jump-target");
    window.setTimeout(() => node.classList.remove("jump-target"), 1600);
  }

  selectMention(member: string): void {
    const input = this.root.querySelector<HTMLElement>("#group-input");
    if (!input) return;
    if (member === MENTION_ALL) {
      if (!this.canManage) return;
      const targets = this.members.filter((item) => item.active && item.member !== this.self);
      if (!targets.length) return;
      replaceCaretMention(input, t("@所有人"));
      this.drafts.set(this.groupId, editorText(input));
      for (const target of targets) this.mentioned.set(target.member, target.display_name);
      this.mentionQuery = null;
      this.paintMentionPicker();
      input.focus();
      return;
    }
    const target = this.members.find((item) => item.member === member && item.active);
    if (!target) return;
    const name = target.display_name;
    replaceCaretMention(input, name);
    this.drafts.set(this.groupId, editorText(input));
    this.mentioned.set(member, name);
    this.mentionQuery = null;
    this.paintMentionPicker();
    input.focus();
  }

  private dispatchChanged(): void {
    this.root.dispatchEvent(new CustomEvent("conversations-changed"));
  }

  private status(selector: string, value: string, busy = false): void {
    const target = this.root.querySelector<HTMLElement>(selector);
    if (!target) return;
    target.textContent = value;
    target.classList.toggle("busy", busy);
  }

  private paintSubtitle(): void {
    const subtitle = this.root.querySelector<HTMLElement>("#group-subtitle");
    if (!subtitle) return;
    const active = this.members.filter((member) => member.active).length;
    const typing = this.activeTypingNames();
    if (this.members.length && active === 0) {
      subtitle.textContent = t("群聊已解散 · 仅可查看历史");
    } else if (typing.length) {
      subtitle.textContent = typing.length === 1
        ? t("{name} 正在输入…", { name: typing[0] })
        : t("{name} 等 {n} 人正在输入…", { name: typing[0], n: typing.length });
    } else {
      subtitle.textContent = `${active}${t("位成员 · 点对点加密 · 无中转")}`;
    }
  }

  /// Names of members whose typing hint has not expired yet (oldest first).
  private activeTypingNames(): string[] {
    const now = Date.now();
    for (const [peer, until] of this.typingMembers) {
      if (until <= now) this.typingMembers.delete(peer);
    }
    return [...this.typingMembers.keys()].map((peer) => {
      const member = this.members.find((item) => item.member === peer);
      return member?.display_name || peer.slice(0, 8);
    });
  }

  /// Shows the ephemeral "someone is typing" hint in the header subtitle.
  /// Every Typing frame resets the 3 s timer; lost frames simply expire.
  showTyping(peer: string): void {
    if (!this.groupId || this.readOnly) return;
    this.typingMembers.set(peer, Date.now() + 3000);
    this.paintSubtitle();
    if (this.typingTimer !== null) window.clearTimeout(this.typingTimer);
    this.typingTimer = window.setTimeout(() => {
      this.typingTimer = null;
      this.activeTypingNames();
      this.paintSubtitle();
    }, 3000);
  }

  private paintReplyBar(): void {
    const bar = this.root.querySelector<HTMLElement>("#reply-bar");
    const text = this.root.querySelector<HTMLElement>("#reply-bar-text");
    if (!bar || !text) return;
    bar.hidden = !this.quoted;
    text.textContent = this.quoted ? `${t("引用")}${this.quoted.name}：${this.quoted.preview}` : "";
  }

  private paintMentionPicker(): void {
    const box = this.root.querySelector<HTMLElement>("#mention-picker");
    if (!box) return;
    box.replaceChildren();
    if (this.mentionQuery === null) {
      box.hidden = true;
      return;
    }
    const query = this.mentionQuery.toLowerCase();
    const candidates = this.members.filter(
      (member) =>
        member.active &&
        member.member !== this.self &&
        (query === "" || member.display_name.toLowerCase().includes(query)),
    );
    const canMentionAll = this.canManage && "@所有人".toLowerCase().includes(query);
    if (!candidates.length && !canMentionAll) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    if (canMentionAll) {
      const all = document.createElement("button");
      all.className = "outline mention-all";
      all.textContent = t("@所有人");
      all.dataset.action = "group-mention";
      all.dataset.member = MENTION_ALL;
      box.append(all);
    }
    for (const member of candidates.slice(0, canMentionAll ? 7 : 8)) {
      const button = document.createElement("button");
      button.className = "outline";
      button.textContent = member.display_name;
      button.dataset.action = "group-mention";
      button.dataset.member = member.member;
      box.append(button);
    }
  }

  /// The sidebar card is the only member list now: avatar, name, owner badge and
  /// a head count, filtered locally by display name.
  private paintMembers(): void {
    const count = this.root.querySelector<HTMLElement>('#group-member-count');
    const active = this.members.filter(member => member.active);
    if (count) count.textContent = `${active.length}/${MAX_GROUP_MEMBERS}`;
    this.paintMemberGrid(active);
    const box = this.root.querySelector<HTMLElement>('#group-members');
    if (!box) return;
    box.replaceChildren();
    const query = this.memberFilter.trim().toLowerCase();
    const visible = query ? active.filter(member => member.display_name.toLowerCase().includes(query)) : active;
    if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'side-empty';
      empty.textContent = query ? t('没有匹配的成员') : t('暂无成员');
      box.append(empty);
    }
    for (const member of visible) {
      const row = document.createElement('div'); row.className = 'group-member-row';
      const avatar = messageAvatar(member.member, member.display_name);
      avatar.classList.add('side-member-avatar');
      const name = document.createElement('span');
      name.className = 'side-member-name';
      name.textContent = member.member === this.self ? `${member.display_name}${t(' · 我')}` : member.display_name;
      row.append(avatar, name);
      if (member.role === 'owner' || member.role === 'admin') {
        const badge = document.createElement('small'); badge.className = 'side-badge';
        badge.textContent = member.role === 'owner' ? t('群主') : t('管理员');
        row.append(badge);
      }
      // One entry point per row: owners get the full set, administrators may
      // only remove ordinary members, and the badge row explains the rest.
      const mayRemove = this.isOwner || (this.myRole === 'admin' && member.role === 'member');
      if (member.member !== this.self && member.role !== 'owner' && mayRemove) {
        const actions: ContextItem[] = [];
        if (this.isOwner) {
          actions.push({ label: t('转让群主'), run: () => { void this.transferOwner(member.member); } });
          actions.push(member.role === 'admin'
            ? { label: t('取消管理员'), run: () => { void this.setAdmin(member.member, false); } }
            : { label: t('设为管理员'), run: () => { void this.setAdmin(member.member, true); } });
        }
        actions.push({ label: t('移除'), danger: true, run: () => { void this.removeMember(member.member); } });
        const manage = document.createElement('button');
        manage.className = 'linkish side-row-more';
        manage.textContent = '⋯';
        manage.setAttribute('aria-label', t('成员操作'));
        manage.addEventListener('click', (event) => {
          event.stopPropagation();
          showContextMenu(event, actions);
        });
        row.append(manage);
      }
      box.append(row);
    }
    // Inviting opens the centered picker modal; hiding the entry while
    // filtering keeps the results list honest.
    if (!query) {
      const entry = document.createElement('button');
      entry.className = 'outline side-invite-entry';
      entry.textContent = t('邀请成员');
      entry.dataset.action = 'open-group-pick';
      box.append(entry);
    }
    if (this.isOwner) {
      const danger = document.createElement('button');
      danger.className = 'outline danger side-dissolve'; danger.textContent = t('解散群聊');
      danger.dataset.action = 'group-dissolve';
      box.append(danger);
    }
  }

  /// QQ-style member tile grid at the top of the detail panel: avatars in a
  /// 4-column grid, a trailing ＋ tile for inviting, capped so "查看更多"
  /// reveals the full searchable list instead of scrolling forever.
  private paintMemberGrid(active: GroupMember[]): void {
    const grid = this.root.querySelector<HTMLElement>('#group-member-grid');
    if (!grid) return;
    const shown = active.slice(0, 15);
    grid.replaceChildren();
    for (const member of shown) {
      const tile = document.createElement('div');
      tile.className = 'member-tile';
      const avatar = messageAvatar(member.member, member.display_name);
      avatar.classList.add('member-tile-avatar');
      const name = document.createElement('small');
      name.textContent = member.display_name;
      name.title = member.display_name;
      tile.append(avatar, name);
      grid.append(tile);
    }
    // QQ-style: every member sees the add tile — a dashed square matching the
    // avatar size with the ＋ inside and the 添加 label below, like a member.
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'member-tile member-add';
    add.dataset.action = 'open-group-pick';
    add.setAttribute('aria-label', t('邀请成员'));
    const plus = document.createElement('span');
    plus.className = 'member-add-box';
    plus.textContent = '＋';
    const label = document.createElement('small');
    label.textContent = t('添加');
    add.append(plus, label);
    grid.append(add);
  }

  /// The multi-select picker modal: a centered dialog with the contact
  /// checklist on the left (locked rows for people already in the group),
  /// the chosen members on the right, and the history attachment controls
  /// above one confirm action for the whole batch.
  private paintAddMember(inGroup: Set<string>): void {
    this.closePickModal(true);
    const overlay = document.createElement('div');
    overlay.className = 'group-pick-overlay';
    const modal = document.createElement('div');
    modal.className = 'group-pick-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', t('邀请联系人'));

    const left = document.createElement('div');
    left.className = 'group-pick-left';
    const head = document.createElement('div'); head.className = 'side-card-head'; head.textContent = t('邀请联系人');
    left.append(head);
    const search = document.createElement('input');
    search.className = 'side-search'; search.type = 'search'; search.maxLength = 64;
    search.placeholder = t('搜索联系人'); search.value = this.pickFilter;
    search.id = 'group-pick-filter';
    left.append(search);
    const list = document.createElement('div'); list.className = 'group-pick-list';
    this.renderPickRows(list, inGroup);
    left.append(list);
    modal.append(left);

    const right = document.createElement('div');
    right.className = 'group-pick-right';
    const chosenHead = document.createElement('div'); chosenHead.className = 'side-card-head'; chosenHead.textContent = t('添加成员');
    right.append(chosenHead);
    const chosen = document.createElement('div'); chosen.className = 'group-pick-chosen';
    this.renderPickChosen(chosen);
    right.append(chosen);
    const hint = document.createElement('small'); hint.className = 'group-members-hint';
    hint.textContent = t('邀请会在对方在线时送达；勾选的记录会一并复制给新成员。');
    right.append(hint);
    // QQ-style history attachment: one compact row; the › opens the picker
    // dialog instead of expanding an inline block.
    const attach = document.createElement('div'); attach.className = 'group-attach-row';
    const attachToggle = document.createElement('label'); attachToggle.className = 'group-attach-toggle';
    const toggleBox = document.createElement('input');
    toggleBox.type = 'checkbox'; toggleBox.id = 'group-sync-toggle'; toggleBox.checked = this.syncEnabled;
    const toggleText = document.createElement('span'); toggleText.textContent = t('附加聊天记录');
    attachToggle.append(toggleBox, toggleText);
    const limitButton = document.createElement('button');
    limitButton.type = 'button';
    limitButton.className = 'group-attach-limit';
    limitButton.dataset.action = 'open-history-pick';
    limitButton.textContent = `${t('最近')} ${this.syncLimit} ${t('条消息')} ›`;
    attach.append(attachToggle, limitButton);
    right.append(attach);
    const foot = this.buildPickFoot(inGroup);
    const cancel = document.createElement('button');
    cancel.className = 'outline group-pick-cancel';
    cancel.textContent = t('取消');
    cancel.dataset.action = 'close-group-pick';
    foot.querySelector('.group-pick-actions')?.append(cancel);
    right.append(foot);
    modal.append(right);

    overlay.append(modal);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) { this.picked.clear(); this.closePickModal(); }
    });
    this.root.append(overlay);
    search.focus();
  }

  /// The secondary dialog for picking which messages travel with the invite:
  /// header with a live count, the scrollable message list, and
  /// clear-selection / cancel / confirm actions.
  openHistoryDialog(): void {
    this.closeHistoryDialog();
    const overlay = document.createElement('div');
    overlay.className = 'group-pick-overlay group-history-overlay';
    const modal = document.createElement('div');
    modal.className = 'group-pick-modal group-history-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', t('选择要同步的消息'));
    const head = document.createElement('div'); head.className = 'side-card-head';
    head.textContent = `${t('选择以下消息')}（${t('已选')} ${this.historyPicked.size} ${t('条消息')}）`;
    modal.append(head);
    const list = document.createElement('div'); list.className = 'group-history-list';
    this.renderHistoryRows(list);
    modal.append(list);
    const foot = document.createElement('div'); foot.className = 'group-history-actions';
    const clear = document.createElement('button');
    clear.type = 'button'; clear.className = 'outline';
    clear.textContent = t('取消选中');
    clear.addEventListener('click', () => {
      this.historyPicked.clear();
      this.renderHistoryRows(list);
      this.repaintHistoryCount();
    });
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.className = 'outline group-pick-cancel';
    cancel.textContent = t('取消');
    cancel.addEventListener('click', () => this.closeHistoryDialog());
    const confirm = document.createElement('button');
    confirm.type = 'button'; confirm.className = 'outline group-pick-confirm';
    confirm.textContent = t('确定');
    confirm.addEventListener('click', () => {
      this.syncEnabled = true;
      const toggle = this.root.querySelector<HTMLInputElement>('#group-sync-toggle');
      if (toggle) toggle.checked = true;
      this.refreshAttachLimit();
      this.closeHistoryDialog();
    });
    foot.append(clear, cancel, confirm);
    modal.append(foot);
    overlay.append(modal);
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) this.closeHistoryDialog();
    });
    this.root.append(overlay);
  }

  private closeHistoryDialog(): void {
    this.root.querySelector('.group-history-overlay')?.remove();
  }

  /// Keeps the "最近 N 条 ›" label on the attach row in sync with the picker.
  private refreshAttachLimit(): void {
    const limit = this.root.querySelector<HTMLElement>('.group-attach-limit');
    if (limit) limit.textContent = `${t('最近')} ${this.syncLimit} ${t('条消息')} ›`;
  }

  /// Refills the chosen-members column of the picker modal.
  private renderPickChosen(host: HTMLElement): void {
    host.replaceChildren();
    if (!this.picked.size) {
      const empty = document.createElement('p'); empty.className = 'side-empty';
      empty.textContent = t('在左侧勾选要邀请的联系人');
      host.append(empty);
      return;
    }
    for (const fingerprint of this.picked) {
      const contact = this.contacts.find((item) => item.fingerprint === fingerprint);
      const row = document.createElement('div'); row.className = 'group-pick-chosen-row';
      const name = document.createElement('span');
      name.textContent = contact ? contact.display_name : fingerprint.slice(0, 8);
      const remove = document.createElement('button');
      remove.className = 'linkish'; remove.textContent = '✕';
      remove.setAttribute('aria-label', t('移除'));
      remove.addEventListener('click', () => {
        this.picked.delete(fingerprint);
        row.remove();
        this.renderPickChosen(host);
        this.repaintPickFoot();
        const box = this.root.querySelector<HTMLInputElement>(`input[data-pick="${fingerprint}"]`);
        if (box) box.checked = false;
      });
      row.append(name, remove);
      host.append(row);
    }
  }

  openPickModal(): void {
    this.paintAddMember(this.pickInGroup());
  }

  closePickModal(keepPicked = false): void {
    if (!keepPicked) this.picked.clear();
    this.root.querySelector<HTMLElement>('.group-pick-overlay')?.remove();
  }

  private renderPickRows(list: HTMLElement, inGroup: Set<string>): void {
    const query = this.pickFilter.trim().toLowerCase();
    list.replaceChildren();
    let rows = 0;
    for (const contact of this.contacts) {
      const locked = inGroup.has(contact.fingerprint);
      if (query && !contact.display_name.toLowerCase().includes(query) && !contact.fingerprint.startsWith(query)) continue;
      const label = document.createElement('label');
      label.className = `group-pick-row${locked ? ' locked' : ''}`;
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = locked || this.picked.has(contact.fingerprint);
      box.disabled = locked;
      box.dataset.pick = contact.fingerprint;
      const name = document.createElement('span'); name.className = 'side-member-name';
      name.textContent = `${contact.display_name}（${contact.fingerprint.slice(0, 8)}）`;
      label.append(box, name);
      if (locked) {
        const tag = document.createElement('small'); tag.className = 'side-badge'; tag.textContent = t('已在群中');
        label.append(tag);
      }
      list.append(label);
      rows++;
    }
    if (!rows) {
      const empty = document.createElement('p'); empty.className = 'side-empty';
      empty.textContent = verifiedOrEmpty(this.contacts.length);
      list.append(empty);
    }
  }

  private buildPickFoot(inGroup: Set<string>): HTMLElement {
    const seats = Math.max(0, MAX_GROUP_MEMBERS - inGroup.size);
    const over = this.picked.size > seats;
    const foot = document.createElement('div'); foot.className = 'group-pick-foot';
    const counter = document.createElement('small'); counter.className = 'group-members-hint';
    counter.textContent = over
      ? t('超出群成员上限，请减少邀请人数。')
      : `${t('已选择')} ${this.picked.size}/${seats}`;
    const buttons = document.createElement('div'); buttons.className = 'group-pick-actions';
    const confirm = document.createElement('button');
    confirm.className = 'outline group-pick-confirm';
    confirm.textContent = t('邀请进群');
    confirm.dataset.action = 'add-group-members';
    confirm.disabled = this.picked.size === 0 || over;
    buttons.append(confirm);
    foot.append(counter, buttons);
    return foot;
  }

  private renderHistoryRows(list: HTMLElement): void {
    list.replaceChildren();
    if (!this.historyPreview.length) {
      const empty = document.createElement('p'); empty.className = 'side-empty';
      empty.textContent = t('本机还没有可同步的聊天记录');
      list.append(empty);
    }
    for (const item of this.historyPreview) {
      const label = document.createElement('label'); label.className = 'group-history-row';
      const box = document.createElement('input'); box.type = 'checkbox';
      box.checked = this.historyPicked.has(item.id); box.dataset.history = item.id;
      const meta = document.createElement('span'); meta.className = 'group-history-meta';
      meta.textContent = `${item.sender_name} · ${formatStamp(item.created_at)}`;
      const body = document.createElement('span'); body.className = 'group-history-body';
      body.textContent = item.body.length > 60 ? `${item.body.slice(0, 60)}…` : item.body;
      label.append(box, meta, body);
      list.append(label);
    }
  }

  private repaintHistoryCount(): void {
    const head = this.root.querySelector<HTMLElement>('.group-history-overlay .side-card-head');
    if (head) head.textContent = `${t('选择以下消息')}（${t('已选')} ${this.historyPicked.size} ${t('条消息')}）`;
  }

  private async loadHistoryPreview(): Promise<void> {
    if (!isTauri() || !this.groupId) return;
    const groupId = this.groupId, generation = this.generation;
    try {
      const items = await invoke<{ id: string; sender_name: string; body: string; created_at: number }[]>(
        'v1_group_history_preview', { groupId, limit: Math.max(this.syncLimit, 30) });
      if (generation !== this.generation) return;
      this.historyPreview = items;
      this.historyPicked = new Set(items.slice(0, this.syncLimit).map(item => item.id));
      const list = this.root.querySelector<HTMLElement>('.group-history-list');
      if (list) this.renderHistoryRows(list);
      this.refreshAttachLimit();
    } catch { /* no history yet: the option stays visible but has nothing to tick */ }
  }

  private paintSyncBanner(): void {
    const host = this.root.querySelector<HTMLElement>('#group-sync-banner');
    if (host) renderSyncBanner(host, this.syncBanner);
  }

  private async loadSyncBanner(): Promise<void> {
    if (!isTauri() || !this.groupId) return;
    const groupId = this.groupId, generation = this.generation;
    if (this.bannerGroup === groupId) { this.paintSyncBanner(); return; }
    this.bannerGroup = groupId;
    try {
      const raw = await invoke<string | null>('v1_group_sync_banner', { groupId });
      if (generation !== this.generation) return;
      this.syncBanner = raw ? JSON.parse(raw) as SyncBannerData : null;
      this.paintSyncBanner();
    } catch { this.syncBanner = null; this.paintSyncBanner(); }
  }

  async dismissSyncBanner(): Promise<void> {
    const groupId = this.groupId;
    if (!groupId) return;
    const generation = this.generation;
    this.syncBanner = null; this.paintSyncBanner();
    try { await invoke('v1_dismiss_group_sync_banner', { groupId }); }
    catch { if (generation === this.generation) void this.loadSyncBanner(); }
  }

  /// Refresh just the counter and the confirm button after a tick.
  private repaintPickFoot(): void {
    const foot = this.root.querySelector<HTMLElement>('.group-pick-foot');
    if (foot) foot.replaceWith(this.buildPickFoot(this.pickInGroup()));
  }

  private pickInGroup(): Set<string> {
    return new Set(this.members.filter(member => member.active).map(member => member.member));
  }

  private paintSearchMembers(): void {
    const select = this.root.querySelector<HTMLSelectElement>("#group-search-member");
    if (!select) return;
    const current = this.searchMember;
    select.replaceChildren();
    const all = document.createElement("option");
    all.value = "";
    all.textContent = t("全部成员");
    select.append(all);
    for (const member of this.members.filter((item) => item.active)) {
      const option = document.createElement("option");
      option.value = member.member;
      option.textContent = member.display_name;
      select.append(option);
    }
    select.value = this.members.some((member) => member.member === current) ? current : "";
    this.searchMember = select.value;
    const category = this.root.querySelector<HTMLSelectElement>("#group-search-category");
    if (category) category.value = this.searchCategory;
    const input = this.root.querySelector<HTMLInputElement>("#group-search-query");
    if (input && document.activeElement !== input) input.value = this.searchQuery;
  }

  private paintSearch(): void {
    const status = this.root.querySelector<HTMLElement>("#group-search-status");
    const list = this.root.querySelector<HTMLUListElement>("#group-search-results");
    if (!status || !list) return;
    status.textContent = this.searchStatus;
    list.replaceChildren();
    for (const message of this.searchResults) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.className = "search-result";
      button.dataset.action = "group-jump";
      button.dataset.id = message.id;
      const meta = document.createElement("small");
      meta.textContent = `${message.sender_name} · ${new Date(message.created_at * 1000).toLocaleString()}`;
      const body = document.createElement("span");
      body.textContent = message.body;
      button.append(meta, body);
      item.append(button);
      list.append(item);
    }
  }

  /// Opens one completed group attachment in the global workspace panel.
  openPreview(message: GroupMessage): void {
    if (!isTauri() || message.kind !== "file" || message.file_status !== "completed") return;
    workspace.open({
      kind: "group-file",
      groupId: this.groupId,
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
        "v1_read_group_attachment",
        { groupId: this.groupId, messageId },
      );
      if (!preview) return { kind: "unsupported", reason: t("图片过大或无法读取，未能预览") };
      this.thumbs.set(messageId, preview.data_url);
      return { kind: "image", src: preview.data_url };
    }
    if (kind === "pdf") {
      const bytes = await invoke<ArrayBuffer>("v1_group_attachment_bytes", {
        groupId: this.groupId,
        messageId,
      });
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
      const data = await invoke<string>("v1_group_attachment_base64", {
        groupId: this.groupId,
        messageId,
      });
      return {
        kind: "plugin",
        url: pluginUrl(plugin.plugin_id, plugin.entry),
        bytes: base64ToBytes(data),
        timeoutMs: plugin.timeout_ms,
      };
    }
    const preview = await invoke<TextPreview | null>("v1_read_group_text_attachment", {
      groupId: this.groupId,
      messageId,
    });
    if (!preview)
      return { kind: "unsupported", reason: t("文件过大、不是文本或无法读取，未能预览") };
    const textKind =
      preview.kind === "markdown" ? "markdown" : preview.kind === "html" ? "html" : "text";
    return { kind: textKind, text: preview.text };
  }

  /// Click behaviour for a completed file card, governed by the workspace setting.
  private activateFile(message: GroupMessage): void {
    if (message.kind !== "file" || message.file_status !== "completed") return;
    if (this.fileOpenMode === "system") {
      void this.openWithSystem(message);
      return;
    }
    this.openPreview(message);
  }

  async openSystemById(messageId: string): Promise<void> {
    try {
      await invoke("v1_open_group_attachment", { groupId: this.groupId, messageId });
    } catch (error) {
      const text = trError(error, t("无法打开文件"));
      this.status("#group-file-status", text);
      workspace.notify(text);
    }
  }

  /// Open a group file with the system default application.
  async openFileById(messageId: string): Promise<void> {
    const message = this.messages.find((item) => item.id === messageId);
    if (!message) return;
    await this.openWithSystem(message);
  }

  private openWithSystem(message: GroupMessage): Promise<void> {
    return this.openSystemById(message.id);
  }

  /// Adds a group image to stickers; group membership is re-checked on the
  /// backend just like the other group attachment commands.
  async addStickerFrom(messageId: string): Promise<void> {
    if (!isTauri()) return;
    try {
      const name = await invoke<string>("v1_add_group_sticker_from_message", {
        groupId: this.groupId,
        messageId,
      });
      // Same cache hand-off as direct chat: the picker reloads from the folder.
      this.root.dispatchEvent(new CustomEvent("stickers-changed", { detail: { name } }));
      workspace.notify(t("已加入我的表情。"));
    } catch (error) {
      workspace.notify(trError(error, t("无法添加到表情")));
    }
  }

  async reveal(messageId: string): Promise<void> {
    try {
      await invoke("v1_reveal_group_attachment", { groupId: this.groupId, messageId });
    } catch (error) {
      const text = trError(error, t("无法打开所在目录"));
      this.status("#group-error", text);
      workspace.notify(text);
    }
  }

  private canRecall(message: GroupMessage): boolean {
    if (message.sender !== this.self || message.recalled_at) return false;
    // An unfinished file never reached the group, so the 2-minute window does not apply.
    if (message.kind === 'file' && message.file_status !== 'completed') return true;
    return Date.now() / 1000 - message.created_at <= 120;
  }

  private textMenu(event: MouseEvent, message: GroupMessage): void {
    const item = this.forwardItemById(message.id);
    const parts = item?.parts ?? [];
    const composite = parts.length > 1;
    // A mixed bubble cannot be recalled image by image, so the menu offers the
    // whole-bubble actions instead of a half-working recall.
    const items: ContextItem[] = composite
      ? []
      : recallItems(message.sender === this.self, this.canRecall(message), () => {
          void this.recall(message);
        });
    items.push({
      label: t('多选消息'),
      run: () => { this.forward.begin(item?.id ?? message.id); },
    });
    const text = composite ? partsText(parts) : message.body;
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
        const ids = composite ? partsMessageIds(parts) : [];
        void this.deleteLocalMany(ids.length ? ids : [message.id]);
      },
    });
    showContextMenu(event, items);
  }

  /// Deletes this message from the local record only.
  async deleteLocal(messageId: string): Promise<void> {
    try {
      await invoke("v1_delete_messages", { kind: "group", id: this.groupId, ids: [messageId] });
      // Evict the row synchronously: the load-time stale sweep only covers the
      // refreshed window, and a deleted last bubble sits beyond its newest.
      this.messages = this.messages.filter((message) => message.id !== messageId);
      this.paint('auto');
      await this.load(false, true);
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

  /// Hold/resume a transfer; the retry worker honours the paused state.
  private async toggleTransfer(id: string, paused: boolean): Promise<void> {
    if (!isTauri()) return;
    try {
      await invoke(paused ? 'v1_resume_file_transfer' : 'v1_hold_file_transfer', { id });
      await this.load();
    } catch (error) { workspace.notify(trError(error, t('操作失败'))); }
  }

  async recall(message: GroupMessage): Promise<void> {
    try {
      const result = await invoke<string>("v1_recall_message", {
        kind: "group",
        id: message.id,
        groupId: this.groupId,
      });
      if (result === "recalled") {
        message.recalled_at = Math.floor(Date.now() / 1000);
        message.body = " ";
        this.paint("auto");
      } else if (result === "too_late") {
        this.status("#group-error", t("超过 2 分钟，不能再撤回"));
      }
    } catch (error) {
      this.status("#group-error", trError(error, t("撤回失败")));
    }
  }

  /// Right-click on a file bubble: open with the default app, reveal it, or preview it.
  private fileMenu(event: MouseEvent, message: GroupMessage): void {
    const name = message.file_name ?? message.body;
    if (message.file_status !== "completed") {
      const items = [];
      if (this.canRecall(message)) {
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
        label: t('多选消息'),
        run: () => { this.forward.begin(message.id); },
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
          void invoke("v1_reveal_group_attachment", {
            groupId: this.groupId,
            messageId: message.id,
          }).catch((error) => this.status("#group-error", trError(error, t("无法打开所在目录"))));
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

  openPreviewById(id: string): void {
    const message = this.messages.find((item) => item.id === id);
    if (message) this.openPreview(message);
  }

  private paint(mode: "bottom" | "preserve" | "auto"): void {
    const history = this.root.querySelector<HTMLElement>("#group-history");
    const list = this.root.querySelector<HTMLElement>("#group-messages");
    const older = this.root.querySelector<HTMLButtonElement>('button[data-action="group-older"]');
    if (!history || !list || !older) return;
    const atBottom = history.scrollHeight - history.clientHeight - history.scrollTop < 40;
    const top = history.getBoundingClientRect().top;
    const anchor = [...list.children].find((node) => node.getBoundingClientRect().bottom > top) as
      HTMLElement | undefined;
    const anchorId = anchor?.dataset.id,
      anchorOffset = anchor ? anchor.getBoundingClientRect().top - top : 0;
    const previousTop = history.scrollTop,
      previousHeight = history.scrollHeight;
    list.replaceChildren();
    this.renderedBatches.clear();
    let previous: GroupMessage | null = null;
    for (const message of this.messages) {
      const incoming = message.sender !== this.self;
      const batch = this.batches.get(message.id);
      // A batch paints one bubble shared by every image message; selection and
      // the bubble menu work on the anchor so one click picks the whole bubble.
      const rowId = batch ? this.batchAnchors.get(batch) ?? message.id : message.id;
      const row = document.createElement('div'); row.className = `message-row${incoming ? ' incoming' : ''}`; row.dataset.id = rowId;
      if (groupedMessage(previous, message)) row.classList.add('grouped');
      if (this.forward.active) {
        row.classList.add('selecting');
        if (this.forward.isSelected(rowId)) row.classList.add('selected');
        const circle = document.createElement('span');
        circle.className = `select-circle${this.forward.isSelected(rowId) ? ' on' : ''}`;
        circle.setAttribute('aria-hidden', 'true');
        row.append(circle);
      }
      if (incoming && message.mentions.includes(this.self)) row.classList.add('mentioned-row');
      if (message.recalled_at) {
        appendRecallNotice(row, incoming
          ? `${message.sender_name}${t("撤回了一条消息")}`
          : t("你撤回了一条消息"));
        list.append(row);
        previous = message;
        continue;
      }
      const senderName = incoming ? message.sender_name : this.selfName() || t('我');
      const avatar = messageAvatar(incoming ? message.sender : 'self', senderName);
      avatar.title = t('双击头像显示或隐藏群成员昵称');
      avatar.addEventListener('dblclick', () => {
        void this.setShowGroupNames(!this.showGroupNames);
      });
      const column = document.createElement("div");
      column.className = "message-column";
      const time = document.createElement("small");
      time.className = "message-time";
      time.textContent = formatStamp(message.created_at);
      const who = document.createElement("small");
      who.className = "message-sender";
      who.textContent = senderName;
      // Nickname and timestamp share one line, with the nickname hugging the
      // avatar (left for incoming messages, right for outgoing ones).
      const meta = document.createElement("div");
      meta.className = "message-meta";
      meta.append(time, who);
      column.append(meta);
      if (message.synced_from) {
        const source = document.createElement('small'); source.className = 'message-sync-source';
        const author = this.members.find(member => member.member === message.synced_from)?.display_name;
        source.textContent = `${t('同步自')}${author || message.synced_from.slice(0, 8)}`;
        column.append(source);
      }
      const bubble = document.createElement('div'); bubble.className = 'message-bubble';
      // The menu must answer a right-click anywhere on the bubble; image cells
      // inside a batch stop propagation and keep their attachment-specific menu.
      const menuMessage = batch ? this.messages.find((item) => item.id === rowId) ?? message : message;
      bubble.addEventListener('contextmenu', (event) => this.textMenu(event, menuMessage));
      if (message.reply_preview) {
        const quote = document.createElement("button");
        quote.className = "quote-block";
        quote.dataset.action = "group-jump";
        if (message.reply_to) quote.dataset.id = message.reply_to;
        quote.textContent = `${message.reply_sender ?? t("原消息")}：${message.reply_preview}`;
        bubble.append(quote);
      }
      if (batch) {
        if (this.renderedBatches.has(batch)) continue;
        this.renderedBatches.add(batch);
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
            if (!item) {
              cell.classList.add("mixed-image-pending");
              cell.textContent = t("图片正在接收…");
            } else {
              cell.addEventListener("contextmenu", (event) => this.fileMenu(event, item));
              if (this.thumbs.has(item.id)) {
                const image = document.createElement("img");
                image.className = "file-thumb";
                image.src = this.thumbs.get(item.id) ?? "";
                image.alt = item.file_name ?? t("图片");
                image.addEventListener("click", (event) => {
                  event.stopPropagation();
                  if (this.imageOpenMode === "workspace") {
                    this.openPreview(item);
                    return;
                  }
                  showImage(image.src, item.file_name ?? t("图片"));
                });
                cell.append(image);
              } else if (item.file_status === "completed") {
                this.loadThumbnail(item.id);
              }
              // Finished images need no size/"completed" caption.
              if (item.file_status !== "completed") {
                const meta = document.createElement("small");
                meta.className = "file-meta";
                meta.textContent = `${this.formatSize(item.file_size ?? 0)} · ${this.fileStatusText(item)}`;
                cell.append(meta);
              }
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
            if (this.thumbs.has(item.id)) {
              const image = document.createElement("img");
              image.className = "file-thumb";
              image.src = this.thumbs.get(item.id) ?? "";
              image.alt = item.file_name ?? t("图片");
              image.addEventListener("click", (event) => {
                event.stopPropagation();
                if (this.imageOpenMode === "workspace") {
                  this.openPreview(item);
                  return;
                }
                showImage(image.src, item.file_name ?? t("图片"));
              });
              cell.append(image);
            } else if (item.file_status === "completed") this.loadThumbnail(item.id);
            if (item.file_status !== "completed") {
              const meta = document.createElement("small");
              meta.className = "file-meta";
              meta.textContent = `${this.formatSize(item.file_size ?? 0)} · ${this.fileStatusText(item)}`;
              cell.append(meta);
            }
            grid.append(cell);
          }
          bubble.append(grid);
        }
      } else if (message.kind === "file") {
        const card = document.createElement("div");
        card.className = "file-card";
        card.addEventListener("contextmenu", (event) => this.fileMenu(event, message));
        card.addEventListener("click", (event) => {
          if ((event.target as HTMLElement).closest(".linkish")) return;
          this.activateFile(message);
        });
        if (this.isImageMessage(message) && this.thumbs.has(message.id)) {
          const image = document.createElement("img");
          image.className = "file-thumb";
          image.src = this.thumbs.get(message.id) ?? "";
          image.alt = message.file_name ?? t("图片");
          image.addEventListener("click", (event) => {
            event.stopPropagation();
            if (this.imageOpenMode === "workspace") {
              this.openPreview(message);
              return;
            }
            showImage(image.src, message.file_name ?? t("图片"));
          });
          card.append(image);
          this.loadThumbnail(message.id);
        } else if (this.isImageMessage(message) && message.file_status === "completed") {
          this.loadThumbnail(message.id);
        }
        const name = document.createElement('div'); name.className = 'file-name'; name.textContent = message.file_name ?? message.body;
        const head = document.createElement('div'); head.className = 'file-head';
        if (message.file_status === 'transferring') {
          const total = message.file_size ?? 0;
          const percent = total > 0 ? Math.min(100, Math.round(((message.file_transferred ?? 0) / total) * 100)) : 0;
          const ring = document.createElement('div'); ring.className = 'file-ring'; ring.style.setProperty('--p', String(percent));
          const label = document.createElement('span'); label.textContent = `${percent}%`; ring.append(label);
          head.append(ring);
        }
        head.append(name);
        card.append(head);
        if (message.file_status === 'paused' && message.file_error === t('等待对方确认接收')) {
          const wait = document.createElement('div'); wait.className = 'file-progress';
          const fill = document.createElement('i'); fill.style.width = '36%'; fill.style.opacity = '0.55';
          wait.append(fill); card.append(wait);
        }
        // Finished images need no size/"completed" caption; files still show it.
        if (!(this.isImageMessage(message) && message.file_status === 'completed')) {
          const meta = document.createElement('small'); meta.className = 'file-meta';
          meta.textContent = `${this.formatSize(message.file_size ?? 0)} · ${this.fileStatusText(message, this.speeds.speedOf(message.id))}`;
          card.append(meta);
        }
        if (message.file_status === 'completed') {
          if (this.isImageMessage(message)) {
            const preview = document.createElement('button');
            preview.className = 'linkish'; preview.textContent = t('预览');
            preview.dataset.action = 'group-preview-file'; preview.dataset.id = message.id;
            card.append(preview);
          } else {
            const open = document.createElement('button');
            open.className = 'linkish'; open.textContent = t('打开文件');
            open.dataset.action = 'group-open-file'; open.dataset.id = message.id;
            card.append(open);
          }
          const reveal = document.createElement('button');
          reveal.className = 'linkish'; reveal.textContent = t('打开文件夹');
          reveal.dataset.action = 'group-reveal-file'; reveal.dataset.id = message.id;
          card.append(reveal);
          if (!incoming) {
            const receipt = document.createElement('div');
            receipt.className = 'file-receipt';
            const label = document.createElement('span');
            label.textContent = t('对方已接收文件');
            receipt.append(label);
            column.append(receipt);
          }
        } else if (message.file_status === 'transferring' || message.file_status === 'paused') {
          const toggle = document.createElement('button'); toggle.className = 'linkish';
          const paused = message.file_status === 'paused'; toggle.textContent = paused ? t('继续') : t('暂停');
          toggle.addEventListener('click', (event) => { event.stopPropagation(); void this.toggleTransfer(message.id, paused); });
          card.append(toggle);
        }
        bubble.append(card);
      } else if (isForwardCard(message.id)) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "forward-card";
        const title = document.createElement("span");
        title.className = "forward-card-title";
        title.textContent = t('聊天记录');
        const preview = document.createElement("span");
        preview.className = "forward-card-preview";
        preview.textContent = message.body;
        card.append(title, preview);
        card.addEventListener('click', () => { void openForwardDetail(message.id, message.body); });
        bubble.append(card);
      } else {
        const body = document.createElement("div");
        body.className = "message-text";
        body.append(linkifiedText(message.body));
        bubble.append(body);
      }
      if (incoming && message.mentions.includes(this.self)) {
        const badge = document.createElement("small");
        badge.className = "mention-badge";
        badge.textContent = t("@我");
        bubble.append(badge);
      }
      column.append(bubble);
      const tools = document.createElement("div");
      tools.className = "message-tools";
      const reply = document.createElement("button");
      reply.className = "linkish";
      reply.textContent = t("引用");
      reply.dataset.action = "group-reply";
      reply.dataset.id = message.id;
      tools.append(reply);
      if (!incoming) {
        const status = document.createElement("small");
        status.className = "message-status";
        status.textContent =
          message.pending > 0 ? `${t("待送达")}${message.pending}${t("人")}` : t("已送达");
        tools.append(status);
      }
      column.append(tools);
      row.append(avatar, column);
      list.append(row);
      previous = message;
    }
    list.classList.toggle('messages-hide-names', !this.showGroupNames);
    older.hidden = !this.hasOlder;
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

  /// Members pull the owner's copy on open; an offline owner keeps the cached image.
  async loadAvatar(): Promise<void> {
    if (!isTauri() || !this.groupId) return;
    const groupId = this.groupId,
      generation = this.generation;
    try {
      await invoke("v1_fetch_group_avatar", { groupId });
    } catch {
      /* keep cache */
    }
    let bytes: number[] | null = null;
    try {
      bytes = await invoke<number[] | null>("v1_group_avatar", { groupId });
    } catch {
      return;
    }
    if (generation !== this.generation) return;
    this.setGroupAvatar(bytes && bytes.length ? new Uint8Array(bytes) : null);
  }

  setGroupAvatar(bytes: Uint8Array | null): void {
    this.avatarBytes = bytes && bytes.length ? bytes : null;
    if (this.avatarUrl) {
      URL.revokeObjectURL(this.avatarUrl);
      this.avatarUrl = null;
    }
    this.avatarUrl = this.avatarBytes
      ? URL.createObjectURL(new Blob([toArrayBuffer(this.avatarBytes)], { type: "image/png" }))
      : null;
    this.paintAvatar();
  }

  private paintAvatar(): void {
    const box = this.root.querySelector<HTMLElement>("#group-avatar");
    if (!box) return;
    box.replaceChildren();
    if (this.avatarUrl) {
      const image = document.createElement("img");
      image.src = this.avatarUrl;
      image.alt = t("群头像");
      box.append(image);
    } else {
      box.textContent = this.name.slice(0, 1) || t("群");
    }
  }

  /// Re-fills the sidebar and the header after `view()` rebuilt the section.
  /// `render()` cannot be reused for this because it also snaps the message
  /// list to the bottom, which would fight the user's scroll position on every
  /// conversation-refresh tick.
  repaintSide(): void {
    if (!this.groupId) return;
    this.paintAvatar();
    const name = this.root.querySelector<HTMLElement>('#group-name');
    if (name) name.textContent = this.name;
    this.paintSubtitle();
    this.paintMembers();
    this.applySide();
    this.paintSettings();
    this.paintSyncBanner();
    void this.loadSyncBanner();
  }

  render(): void {
    this.paintAvatar();
    const button = this.root.querySelector<HTMLButtonElement>('#group-avatar-button');
    if (button) button.hidden = !this.isOwner;
    const remove = this.root.querySelector<HTMLButtonElement>('#group-avatar-remove');
    if (remove) remove.hidden = !this.isOwner;
    const name = this.root.querySelector<HTMLElement>('#group-name');
    const input = this.root.querySelector<HTMLElement>('#group-input');
    if (name) name.textContent = this.name;
    if (input) {
      // Rebuild inline sticker nodes after a full page re-render so the staged
      // entry never outlives its DOM node ("图片节点已改变" dead-end).
      if (this.editorSnapshot)
        setEditorFromSnapshot(input, this.editorSnapshot, this.imageRefs());
      else {
        setEditorText(input, this.drafts.get(this.groupId) ?? "");
        this.editorSnapshot = '';
      }
    }
    this.paintStaging();
    this.paintSubtitle();
    this.paintMembers();
    this.paintReplyBar();
    this.paintMentionPicker();
    this.paintSearchMembers();
    this.paintSearch();
    this.applySide();
    this.paintSettings();
    this.paintSyncBanner();
    this.paint('bottom');
  }
}

function verifiedOrEmpty(contactCount: number): string {
  return contactCount ? t('没有匹配的联系人') : t('需要先在发现页面确认至少一位联系人。');
}

/// Mirrors `MAX_GROUP_MEMBERS` in protocol.rs; the sidebar card head count
/// reads "members/limit" so a group near the ceiling is visible at a glance.
const MAX_GROUP_MEMBERS = 256;
/// Settings key holding `{ open, width }` for the group sidebar.
const GROUP_SIDE_PREF = 'ui_group_side';
/// Brief (default) or detail mode; persists across conversations and restarts.
const GROUP_SIDE_MODE_PREF = 'ui_group_side_mode';

/// Copies into a fresh ArrayBuffer so Blob accepts it under strict DOM typings.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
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

function formatJoined(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return t("进群时间未知");
  return date.toLocaleDateString();
}

function previewOf(body: string): string {
  const collapsed = body.split(/\s+/).filter(Boolean).join(" ");
  return collapsed.length > 60 ? `${collapsed.slice(0, 60)}…` : collapsed;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
