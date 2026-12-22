import './style.css';
import './profile_card.css';
import { openProfileCard } from './profile_card';
import { formatStamp, loadChatDisplay, setShowSeconds, getShowSeconds, readCaptureHideMain, writeCaptureHideMain, readUiPref, writeUiPref } from './chat_prefs';
import { formatConversationTime } from './conversation_time';
import { pluginSettingsHtml, type PluginEntry } from './plugin_settings';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { open as openFileDialog, save as saveFileDialog } from '@tauri-apps/plugin-dialog';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { version as appVersion } from '../package.json';
import { DirectChat } from './direct_chat';
import { GroupChat } from './group_chat';
import { confirmGroupExit, groupExitCommand } from './group_exit';
import { ShakeCapsule } from './shake_ui';
import { groupedMessage, messageAvatar, invalidatePeerAvatar } from './message_avatar';
import { appendRecallNotice } from './recall_notice';
import { fetchReleases, formatReleaseDate, initialUpdateState, isNewer, latestRelease, loadCachedReleases, parseUpdateSourcePref, releaseSummary, saveCachedReleases, type ReleaseInfo, type UpdateSourcePref, type UpdateState } from './update_check';
import { isVersionTarget, VersionTapCounter } from './version_easter';
import { composerTools, toolIcon } from './ui_icons';
import { caretTextBefore, editorText, stagedPreviewFrom } from './mixed_content';
import { showImage } from './image_viewer';
import { showClosePrompt } from './close_prompt';
import { refreshForwardCards } from './merged_forward';
import { cropAvatarInteractively } from './avatar_crop';
import { workspace } from './workspace';
import { linkifiedText } from './linkify';
import { recallItems, showContextMenu, type ContextItem } from './context_menu';
import { t, trError, getLang, setLang, syncLangToBackend, LANG_LABEL, type Lang } from './i18n';
import { showConfirm } from "./notes_dialog";
import { loadUntilFound } from './search_navigation';
import { THIRD_PARTY_GROUPS } from './third_party_notices';
import { moreMenuHtml } from './more_menu';
import { openNotesWindow, setNotesExperimentEnabled } from './notes_bridge';
import { openMomentsWindow, setMomentsExperimentEnabled, markMomentsSeen } from './moments_bridge';
import { openQroostWindow, setQroostExperimentEnabled } from './qroost_bridge';
import { openTaskWindow } from './task_bridge';
import { isComposerInput } from './emoji_panel';
import { PendingBanner } from './pending_banner';
import { initTheme, getPalette, getAppearance, setPalette, setAppearance } from './theme';
import { installNativeMenuGuard } from './native_menu_guard';

void initTheme();
installNativeMenuGuard();

type Page = "messages" | "contacts" | "discover" | "settings" | "about" | "profile" | "tasks" | "notes" | "moments" | "qroost";
const root = document.querySelector<HTMLDivElement>("#app");
if (!root) throw new Error("Application root is missing");
const app = root;
let page: Page = "messages";
let menuOpen = false;
let fingerprint = isTauri() ? t("正在读取…") : t("仅桌面应用可读取");
type Candidate = {
  service_name: string;
  addresses: string[];
  nickname: string | null;
  username: string | null;
};
let candidates: Candidate[] = [];
type LanPerson = {
  service_name: string;
  address: string;
  fingerprint: string;
  qbird_id: string;
  nickname: string | null;
  username: string | null;
  known: boolean;
  verified: boolean;
  removed?: boolean;
};
let lanPeople: LanPerson[] = [];
let lanQuery = "";
let lanStatus = isTauri() ? t("正在识别同网段用户…") : t("仅桌面应用支持局域网发现");
let lanLoading = false;
let lanAddBusy = "";
let lanNotice = "";
let lanRefreshedAt = 0;
let discoveryStatus = isTauri() ? t("正在查找…") : t("仅桌面应用支持局域网发现");
let discoveryLoading = false;
type ProbeRequest = { fingerprint: string; remote_ip: string };
type ProbeStatus = { running: boolean; port: number | null; requests: ProbeRequest[] };
let probeStatus: ProbeStatus = { running: false, port: null, requests: [] };
let probePort = "42853";
type NetworkSettings = { default_port: number };
let networkSettings: NetworkSettings = { default_port: 42853 };
let networkNotice = "";
type CloseAction = "ask" | "tray" | "quit";
const CLOSE_ACTION_LABEL: Record<CloseAction, () => string> = {
  ask: () => t("close.optAsk"),
  tray: () => t("close.optTray"),
  quit: () => t("close.optQuit"),
};
let windowSettings: { close_action: CloseAction } = { close_action: "ask" };
let closeActionNotice = "";
let scanCidr = "192.168.1.0/24";
let scanBusy = false;
let scanNotice = "";
type ScanHit = { address: string; fingerprint: string };
let scanHits: ScanHit[] = [];
let scanBlacklist: string[] = [];
let scanBlacklistDraft = "";
let scanBlacklistNotice = "";
let manualAddress = "";
let probeNotice = isTauri() ? t("探测服务未启动") : t("仅桌面应用支持身份探测");
let probeMessage = "";
let remoteFingerprint = "";
let observedAddress = "";
let probeBusy = false;
let selectedFingerprint = "";
type Contact = {
  fingerprint: string;
  display_name: string;
  trust_state: string;
  username: string | null;
  remark: string | null;
  category: string | null;
};
let contactQuery = "";
let contactTab: "direct" | "group" = "direct";
/// Sub-filter chip per tab: direct — active/removed_out/removed_in/hidden;
/// group — active/left/kicked/dissolved/hidden.
let contactChip = "active";
/// Active group filter in the right pane (a category name, "" for all, or
/// UNGROUPED_GROUP) and the collapsed state of the sidebar sections.
const UNGROUPED_GROUP = "__ungrouped__";
let contactGroupFilter = "";
let sidebarGroupsCollapsed = new Set<string>();
/// Removed-contact tombstones (with local history) mirroring the backend
/// listing, used by the chips and retained sections.
let removedContacts: Contact[] = [];
/// Open/closed state of the contacts settings drawer.
let contactSettingsOpen = false;
let contactsCache: Contact[] = [];
/// Best-effort presence keyed by fingerprint; refreshed in the background only.
let presence = new Map<string, boolean>();
let profileNotice = "";
/// Local nickname used for the placeholder initial when no avatar is set.
let myNickname = "";
let avatarUrl: string | null = null;
let avatarNotice = "";
let avatarBusy = false;
type ComposerSettings = { send_shortcut: string; rows: number };
type ExperimentSettings = { group_file_quote: boolean; notes: boolean; tasks: boolean; moments: boolean; qroost: boolean };
let experiments: ExperimentSettings = { group_file_quote: false, notes: true, tasks: false, moments: false, qroost: false };
let experimentNotice = "";
/// Soft red-dot on the moments rail entry (no popup, no sound, no tray).
let momentsBadge = false;
/// Where task/notes live: "inline" shows them as a page inside the main window,
/// "window" opens the existing standalone webview. Loaded from ui_panel_mode.
let panelMode: "inline" | "window" = "window";
let composer: ComposerSettings = { send_shortcut: "enter", rows: 3 };
let composerNotice = "";
type GroupSearchHit = {
  group_id: string;
  name: string;
  owner: string;
  member_count: number;
  reported_by: string;
  owner_known: boolean;
};
type GroupInvitation = {
  id: string;
  group_id: string;
  name: string;
  owner: string;
  owner_name: string | null;
  member_count: number;
  created_at: number;
};
let groupInvites: GroupInvitation[] = [];
let leftGroups: Group[] = [];
type ContactRequest = {
  id: string;
  direction: "in" | "out";
  peer: string;
  nickname: string;
  username: string | null;
  address: string | null;
  created_at: number;
  status: string;
  reason: string | null;
};
type DissolvedGroup = {
  id: string;
  name: string;
  owner: string;
  dissolved_at: number | null;
  last_body: string;
  last_logical: number;
};
let incomingRequests: ContactRequest[] = [];
let outgoingRequests: ContactRequest[] = [];
let dissolvedGroups: DissolvedGroup[] = [];
let requestNotice = "";
let lanVisible = true;
let contactRequestMode: 'ask' | 'auto' = 'ask';
let privacyNotice = '';
type NoticeMode = 'popup' | 'tray' | 'off';
type DmAlert = 'standard' | 'raise';
type NoticeSettings = { mode: NoticeMode; raise_window: boolean; preview: boolean; dm_alert: DmAlert; invite_notice: boolean };
let noticeSettings: NoticeSettings = { mode: 'popup', raise_window: false, preview: true, dm_alert: 'standard', invite_notice: true };
let noticeNotice = '';
/// Mirrors `ui_shake_receive`; absent means enabled. Loaded at startup.
let shakeReceive = true;
let invitesNotice = '';
let autoJoinGroups = false;
let autoAcceptContacts = true;
/// Mirrors the persisted screenshot preference so the settings checkbox can
/// render synchronously; loaded once at startup alongside the chat display prefs.
let captureHideMain = true;
let contactSyncNotice = "";
type JoinRequest = {
  id: string;
  group_id: string;
  group_name: string;
  owner: string;
  applicant: string;
  applicant_name: string;
  created_at: number;
  status: string;
};
let groupSearchHits: GroupSearchHit[] = [];
let groupSearchStatus = "";
let groupSearchBusy = false;
let joinRequests: { incoming: JoinRequest[]; outgoing: JoinRequest[] } = {
  incoming: [],
  outgoing: [],
};
let joinNotice = "";
type FileAcceptSettings = { mode: "always" | "remember" | "auto"; remembered: string[] };
let fileAccept: FileAcceptSettings = { mode: "always", remembered: [] };
type FileRecvSettings = {
  direct: string;
  group: string;
  direct_custom: boolean;
  group_custom: boolean;
  direct_layout: string;
  group_layout: string;
  direct_layout_custom: boolean;
  group_layout_custom: boolean;
};
let fileRecv: FileRecvSettings = {
  direct: "",
  group: "",
  direct_custom: false,
  group_custom: false,
  direct_layout: "",
  group_layout: "",
  direct_layout_custom: false,
  group_layout_custom: false,
};
const ACCEPT_MODE_LABEL: Record<FileAcceptSettings["mode"], () => string> = {
  always: () => t("pr.acceptAlways"),
  remember: () => t("pr.acceptRemember"),
  auto: () => t("pr.acceptAuto"),
};
let fileAcceptNotice = "";
type RecvLayoutPreview = { direct: string; group: string };
let layoutDraftDirect: string | null = null;
let layoutDraftGroup: string | null = null;
let layoutPreviewDirect = "";
let layoutPreviewGroup = "";
let layoutPreviewTimer: ReturnType<typeof setTimeout> | null = null;
let team = { name: "", has_logo: false };
let teamLogoUrl: string | null = null;
let teamNotice = "";
let chatArchiveNotice = "";
let chatArchiveBusy = false;
let imageOpenMode: "lightbox" | "workspace" = "lightbox";
let imageOpenNotice = "";
let fileOpenMode: "workspace" | "system" = "workspace";
let fileOpenNotice = "";
let hover = { show_ip: true, show_mac: false };
let hoverNotice = "";
type PluginView = PluginEntry;
let plugins: PluginView[] = [];
let pluginsMaster = true;
let pluginView: "card" | "list" = "card";
let pluginDetail: string | null = null;
let pluginNotice = "";
let pluginRemovePending = "";
/// Which install button was pressed, held while the safety notice is on screen.
/// Empty means the notice is not showing.
let pluginInstallIntent: '' | 'folder' | 'zip' = '';
const COMMON_EMOJIS = [
  "😀",
  "😁",
  "😂",
  "🤣",
  "😊",
  "😍",
  "😘",
  "😜",
  "🤔",
  "😅",
  "😭",
  "😡",
  "👍",
  "👎",
  "👏",
  "🙏",
  "💪",
  "🎉",
  "❤️",
  "💔",
  "🔥",
  "✨",
  "⭐",
  "🌹",
  "🍀",
  "☕",
  "🍰",
  "🐱",
  "🐶",
  "🌙",
  "☀️",
  "💡",
  "✅",
  "❌",
  "⚠️",
  "📌",
  "📎",
  "🚀",
  "🎯",
  "💬",
  "🙌",
  "🤝",
  "😴",
  "😎",
  "🥳",
  "🤩",
  "😢",
  "😤",
];
let stickers: string[] = [];
let stickersLoaded = false;
const stickerUrls = new Map<string, string>();
let stickerManage = false;
let emojiNotice = "";
let workspaceStickersLoading = false;
type StickerGroup = { id: string; name: string };
let stickerGroups: StickerGroup[] = [{ id: "favorites", name: t("我的收藏") }];
let stickerGroup = "favorites";
const stickerGroupCache = new Map<string, string>();
type Profile = { nickname: string; email: string; username: string };
type OnboardingState = { done: boolean; profile: Profile; qbird_id: string };
let onboardingLoaded = !isTauri();
let onboarding: OnboardingState | null = null;
let onboardingStep = 1;
let onboardingBusy = false;
let onboardingNotice = "";
let onboardingDraft = { nickname: "", username: "", email: "", recvDir: "" };
let qbirdId = "";
let contactNotice = "";
/// Browser-only visual check of the first-run flow (`?demo=1`); desktop builds ignore it.
const demoMode = !isTauri() && new URLSearchParams(location.search).get('demo') === '1';
type Conversation = { id: string; last_body: string; last_logical: number; last_created_at: number; kind: string; unread: number; muted: boolean; pinned: boolean; hidden?: boolean; rel_state?: string };
/// Tombstoned contacts that still have chat history, fetched for the retained-
/// conversation rows (removed_in/removed_out) the active address book no longer
/// includes.
let removedContactsCache: Contact[] = [];
type Group = { id: string; name: string; owner: string; member_count: number; hidden: boolean; is_owner: boolean; last_body: string; last_logical: number; exit_kind?: string | null };
let groups: Group[] = [];
/// Fixtures so the message list can be reviewed in a browser without the desktop shell.
const demoContacts: Contact[] = [
  {
    fingerprint: "a".repeat(64),
    display_name: t("林小满"),
    trust_state: "verified",
    username: "xiaoman",
    remark: null,
    category: null,
  },
  {
    fingerprint: "c".repeat(64),
    display_name: t("周隐"),
    trust_state: "verified",
    username: "zhouyin",
    remark: null,
    category: null,
  },
];
const demoGroupList: Group[] = [
  {
    id: "d".repeat(32),
    name: t("项目组"),
    owner: "a".repeat(64),
    member_count: 4,
    hidden: false,
    is_owner: false,
    last_body: t("周隐：明天十点评审"),
    last_logical: 30,
  },
];
const demoNow = Math.floor(Date.now() / 1000);
const demoConversationList: Conversation[] = [
  { id: 'self', last_body: t('记一下：周三交周报'), last_logical: 40, last_created_at: demoNow - 120, kind: 'self', unread: 0, muted: true, pinned: false },
  { id: 'a'.repeat(64), last_body: t('晚点把接口文档发你'), last_logical: 35, last_created_at: demoNow - 7200, kind: 'direct', unread: 3, muted: false, pinned: false },
  { id: 'd'.repeat(32), last_body: t('周隐：明天十点评审'), last_logical: 30, last_created_at: demoNow - 3 * 86400, kind: 'group', unread: 12, muted: true, pinned: false },
];
type LocalMessage = {
  id: string;
  sender: string;
  body: string;
  logical: number;
  created_at: number;
  recalled_at: number | null;
};
let selfOpen = false;
let selfMessages: LocalMessage[] = [];
let selfHasOlder = false;
let selfBusy = false;
let selfDraft = "";
type StorageUsage = { used: number; quota: number };
let storageInfo: StorageUsage | null = null;
let storageNotice = "";
let storageBusy = false;
type DirectoryUsage = { bytes: number; files: number; dirs: number; truncated: boolean };
type DiskSpace = { free_bytes: number | null; total_bytes: number | null; error: string | null };
type NetworkReport = {
  platform: string;
  hostname: string;
  local_ipv4: string[];
  service_running: boolean;
  chat_enabled: boolean;
  service_port: number | null;
  default_port: number;
  default_port_available: boolean;
  discovery_started: boolean;
  lan_candidates: number;
  contacts: number;
  notes: string[];
};
type RecvDirReport = {
  kind: string;
  path: string;
  custom: boolean;
  exists: boolean;
  usage: DirectoryUsage;
  disk: DiskSpace;
};
type SpaceReport = {
  data_dir: string;
  data_dir_usage: DirectoryUsage;
  data_dir_disk: DiskSpace;
  database_bytes: number;
  attachments_bytes: number;
  attachments_quota: number;
  direct: RecvDirReport;
  group: RecvDirReport;
  notes: string[];
};
type RepairReport = { steps: { step: string; ok: boolean; detail: string }[] };
let networkReport: NetworkReport | null = null;
let spaceReport: SpaceReport | null = null;
let diagnosticsNotice = "";
let diagnosticsLoading = false;
let repairBusy = false;
type BackupInfo = {
  created_at: number;
  include_chat: boolean;
  message_count: number;
  checksum: string;
  exporter?: string | null;
};
type RestoreReport = {
  mode: string;
  inserted: number;
  skipped: number;
  conflicts: number;
  snapshot_path: string | null;
  restored_attachments: number;
};
let backupPassword = "";
let backupPath = "";
let backupInfo: BackupInfo | null = null;
let backupNotice = "";
let backupBusy = false;
type SearchHit = {
  conversation_kind: "self" | "direct" | "group";
  conversation_id: string;
  conversation_name: string;
  message_id: string;
  sender: string;
  sender_name: string;
  body: string;
  created_at: number;
  logical: number;
  kind: string;
};
let searchHits: SearchHit[] = [];
let searchQuery = "";
let searchBusy = false;
let searchError = "";
let searchSeq = 0;
let searchTimer: number | null = null;
let searchOffset = 0;
let searchHasMore = false;
const searchPageSize = 100;
type LockStatus = { has_password: boolean; locked: boolean; idle_minutes: number };
let lockState: LockStatus = { has_password: false, locked: false, idle_minutes: 0 };
let lockNotice = "";
let lockBusy = false;
let lockInitialized = false;
let lastActivity = Date.now();
const direct = new DirectChat(app, () => {
  groupChat.clear();
  selfOpen = false;
  page = "messages";
  menuOpen = false;
  render();
});
const groupChat = new GroupChat(
  app,
  () => {
    direct.clear();
    selfOpen = false;
    page = "messages";
    menuOpen = false;
    render();
  },
  () => myNickname,
);

// The workspace stores only serializable sources; chat modules resolve them back into
// preview content, so the same path works for live opens and restored tabs.
workspace.setResolver(async (source) => {
  if (source.kind === "web") {
    return { title: source.url, loaded: { kind: "error", message: t("网页由 iframe 直接加载") } };
  }
  if (source.kind === "group-file") {
    return {
      title: source.name,
      loaded: await groupChat.loadWorkspaceFile(source),
      actions: {
        systemOpen: () => {
          void groupChat.openSystemById(source.messageId);
        },
        reveal: () => {
          void groupChat.reveal(source.messageId);
        },
      },
    };
  }
  return {
    title: source.name,
    loaded: await direct.loadWorkspaceFile(source),
    actions: {
      systemOpen: () => {
        void direct.openSystemById(source.messageId);
      },
      reveal: () => {
        void direct.reveal(source.messageId);
      },
    },
  };
});

const icons = {
  messages:
    '<path d="M4 5.75A2.75 2.75 0 0 1 6.75 3h10.5A2.75 2.75 0 0 1 20 5.75v7.5A2.75 2.75 0 0 1 17.25 16H10l-4.5 3v-3.25A2.75 2.75 0 0 1 4 13.25z"/>',
  contacts:
    '<circle cx="9" cy="8" r="3"/><path d="M3.5 18c0-3 2.2-5 5.5-5s5.5 2 5.5 5M16 5.5a3 3 0 0 1 0 5.8M16.5 13.5c2.2.3 4 1.9 4 4.5"/>',
  discover: '<circle cx="12" cy="12" r="8.5"/><path d="m15.5 8.5-2.1 4.9-4.9 2.1 2.1-4.9z"/>',
  note: '<path d="M5.6 4.4h9.2l3.6 3.6v11.6H5.6z"/><path d="M14.8 4.4v3.6h3.6"/><path d="M8.4 11h7.2M8.4 14.4h5.4"/>',
  todo: '<rect x="4.4" y="4.4" width="15.2" height="15.2" rx="2.4"/><path d="m7.6 11.4 2.1 2.1 3.9-4.1"/><path d="M7.8 16.6h8.4"/>',
  moments:
    '<rect x="3.6" y="3.6" width="16.8" height="16.8" rx="3"/><circle cx="8.6" cy="9.2" r="1.5"/><path d="m4.6 16.8 4.4-4.4 3.2 3.2 2.4-2.3 4.8 4.4"/>',
  qroost:
    '<path d="M3.8 7.2A2.2 2.2 0 0 1 6 5h3.4l1.9 2H18a2.2 2.2 0 0 1 2.2 2.2v6.6A2.2 2.2 0 0 1 18 18H6a2.2 2.2 0 0 1-2.2-2.2z"/><path d="M9.4 13.6c1.3-2.4 3.9-2.4 5.2 0M10.6 12.3a1 1 0 1 0 0-.1M13.4 12.3a1 1 0 1 0 0-.1"/>',
  momentsBell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  files:
    '<path d="M3.6 7.2a2 2 0 0 1 2-2h3.6l1.8 2.2h7.4a2 2 0 0 1 2 2v8.4a2 2 0 0 1-2 2H5.6a2 2 0 0 1-2-2z"/>',
  momentsRefresh: '<path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6"/>',
  momentsArchive: '<path d="M12 3v12m0 0 4-4m-4 4-4-4M4 19h16"/>',
  lock: '<rect x="5.5" y="10" width="13" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v2.5"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6 18 18M18 6l-1.4 1.4M7.4 16.6 6 18"/>',
  spark:
    '<path d="M12 3.5c.7 4.3 2.2 5.8 6.5 6.5-4.3.7-5.8 2.2-6.5 6.5-.7-4.3-2.2-5.8-6.5-6.5 4.3-.7 5.8-2.2 6.5-6.5ZM18.5 15.5c.3 1.8.9 2.4 2.5 2.5-1.6.2-2.2.8-2.5 2.5-.3-1.7-.9-2.3-2.5-2.5 1.6-.1 2.2-.7 2.5-2.5Z"/>',
} as const;

function icon(name: keyof typeof icons): string {
  return `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icons[name]}</svg>`;
}

async function openSelf(): Promise<void> {
  if (!isTauri() || selfBusy) return;
  try {
    await invoke("v1_open_self");
    direct.clear();
    // The view chain prefers an open group over everything else; leaving the
    // group mounted made clicking the self chat look dead.
    groupChat.clear();
    selfOpen = true;
    page = "messages";
    menuOpen = false;
    selfMessages = [];
    selfHasOlder = false;
    render();
    await loadSelfMessages(false);
  } catch (error) {
    // Surface the failure instead of writing into a hidden status line.
    workspace.notify(`${t("无法打开自聊")}：${displayError(error)}`);
  }
}

async function hideSelf(): Promise<void> {
  if (!isTauri() || selfBusy) return;
  try {
    await invoke("v1_hide_self");
    selfOpen = false;
    render();
  } catch {
    const error = app.querySelector<HTMLElement>("#self-error");
    if (error) error.textContent = t("无法隐藏会话");
  }
}

async function sendSelf(): Promise<void> {
  const input = app.querySelector<HTMLTextAreaElement>("#self-input");
  const error = app.querySelector<HTMLElement>("#self-error");
  const button = app.querySelector<HTMLButtonElement>('button[data-action="self-send"]');
  if (!isTauri() || !input || !error || selfBusy) return;
  const body = input.value;
  if (!body.trim()) {
    error.textContent = t("请输入消息");
    return;
  }
  selfBusy = true;
  if (button) button.disabled = true;
  error.textContent = "";
  try {
    const message = await invoke<LocalMessage>("v1_send_self", { body });
    selfMessages.push(message);
    if (selfDraft === body) selfDraft = "";
    if (input.isConnected && input.value === body) input.value = "";
    paintSelfMessages("bottom");
    void refreshConversations();
  } catch (failure) {
    if (error.isConnected) error.textContent = displayError(failure);
  } finally {
    selfBusy = false;
    if (button?.isConnected) button.disabled = false;
  }
}

function appendConversationTime(button: HTMLButtonElement, conversation: Conversation): void {
  const label = formatConversationTime(conversation.last_created_at, { yesterday: t("昨天") });
  if (!label) return;
  const time = document.createElement("span");
  time.className = "conversation-time";
  time.textContent = label;
  time.setAttribute("aria-label", `${t("最后消息")} ${label}`);
  button.append(time);
}

function appendUnread(button: HTMLButtonElement, count: number, muted = false): void {
  if (count <= 0) return;
  if (muted) {
    // A muted conversation still counts, it just refuses to shout a number.
    const dot = document.createElement("span");
    dot.className = "unread-dot";
    dot.title = t("{n} 条未读（消息免打扰）", { n: count });
    dot.setAttribute("aria-label", t("{n} 条未读消息，已开启免打扰", { n: count }));
    button.append(dot);
    return;
  }
  const badge = document.createElement("span");
  badge.className = "unread-badge";
  badge.textContent = count > 99 ? "99+" : String(count);
  badge.setAttribute("aria-label", t("{n} 条未读消息", { n: count }));
  button.append(badge);
}

/// Small bell with a slash, used only as a hint that a row will not raise a badge.
function muteMark(): HTMLElement {
  const mark = document.createElement("span");
  mark.className = "mute-mark";
  mark.title = t("消息免打扰");
  mark.setAttribute("aria-label", t("消息免打扰"));
  mark.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18.1 14.6a5.6 5.6 0 0 1-1.2-3.4v-1.4a4.9 4.9 0 0 0-3.5-4.7V4.4a1.4 1.4 0 0 0-2.8 0v.7a4.9 4.9 0 0 0-3.5 4.7v1.4c0 1.4-.4 2.4-1.2 3.4-.3.4 0 .9.5.9h3.7m3.2 0h4.3c.5 0 .8-.5.5-.9z"/><path d="M10.3 19.2a1.9 1.9 0 0 0 3.4 0M3.8 3.8l16.4 16.4"/></svg>';
  return mark;
}

function groupMark(): HTMLElement {
  const mark = document.createElement("span");
  mark.className = "group-mark";
  mark.title = t("群聊会话");
  mark.setAttribute("aria-label", t("群聊会话"));
  mark.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 5.4a3 3 0 0 1 0 5.2M17 14.2a5.5 5.5 0 0 1 3.5 4.8"/></svg>';
  return mark;
}

/// Right-click menu for one row of the message list; only local state changes here.
function conversationMenu(event: MouseEvent, conversation: Conversation, label: string): void {
  event.preventDefault();
  const items: ContextItem[] = [];
  if (conversation.kind !== "self") {
    items.push({
      label: conversation.unread > 0 ? t("标为已读") : t("标为未读"),
      run: () => {
        void setConversationUnread(conversation);
      },
    });
  }
  items.push({
    label: conversation.muted ? t("开启消息提醒") : t("消息免打扰"),
    run: () => {
      void setConversationMuted(conversation);
    },
  });
  items.push({
    label: conversation.pinned ? t('取消置顶') : t('置顶会话'),
    run: () => { void setConversationPinned(conversation); },
  });
  if (conversation.kind !== 'self') {
    items.push({ label: t('查看聊天记录'), run: () => { void openRecordsWindow(conversation.kind as 'direct' | 'group', conversation.id); } });
  }
  if (conversation.hidden === true) {
    items.push({ label: t('恢复显示'), run: () => { void unhideConversation(conversation); } });
  } else {
    items.push({
      label: t("不显示该会话"),
      danger: true,
      run: () => {
        void hideConversation(conversation, label);
      },
    });
  }
  showContextMenu(event, items);
}

async function setConversationMuted(conversation: Conversation): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_set_conversation_muted", {
      kind: conversation.kind,
      id: conversation.id,
      muted: !conversation.muted,
    });
    await refreshConversations();
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

async function setConversationPinned(conversation: Conversation): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke('v1_set_conversation_pinned', { kind: conversation.kind, id: conversation.id, pinned: !conversation.pinned });
    await refreshConversations();
  } catch (error) { workspace.notify(displayError(error)); }
}

async function setConversationUnread(conversation: Conversation): Promise<void> {
  if (!isTauri()) return;
  try {
    if (conversation.unread > 0) {
      // Re-opening is the existing way to clear the counter without inventing state.
      if (conversation.kind === "direct") await invoke("v1_open_direct", { peer: conversation.id });
      else await invoke("v1_open_group", { groupId: conversation.id });
    } else {
      await invoke("v1_mark_conversation_unread", { kind: conversation.kind, id: conversation.id });
    }
    await refreshConversations();
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

async function hideConversation(conversation: Conversation, label: string): Promise<void> {
  if (!isTauri()) return;
  try {
    if (conversation.kind === "self") {
      await invoke("v1_hide_self");
      if (selfOpen) {
        selfOpen = false;
        selfMessages = [];
      }
    } else if (conversation.kind === "direct") {
      await invoke("v1_hide_direct", { peer: conversation.id });
      if (direct.peer === conversation.id) direct.clear();
    } else {
      await invoke("v1_hide_group", { groupId: conversation.id });
      if (groupChat.groupId === conversation.id) groupChat.clear();
    }
    // render() repaints the list and the open pane in one pass.
    render();
    workspace.notify(t("已隐藏「{name}」；收到新消息时会重新出现。", { name: label }));
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

/// Clears the hidden flag of a conversation so it returns to the normal list.
/// The rows keep their retained (muted) styling while rel_state stays
/// non-active; hiding only toggles the local visibility preference.
async function unhideConversation(conversation: Conversation): Promise<void> {
  if (!isTauri()) return;
  try {
    if (conversation.kind === "direct") {
      await invoke("v1_open_direct", { peer: conversation.id });
    } else if (conversation.kind === "group") {
      if (conversation.rel_state && conversation.rel_state !== "active") {
        await invoke("v1_set_group_hidden", { groupId: conversation.id, hidden: false });
      } else {
        await invoke("v1_open_group", { groupId: conversation.id });
      }
    } else {
      await invoke("v1_open_self");
    }
    render();
    workspace.notify(t("已恢复显示"));
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

/// The "⋯" button no longer opens a dropdown: it toggles the info sidebar
/// directly (QQ-style). Groups flip between the brief and detail panels;
/// direct/self chats show or hide the sidebar.
function toggleChatSidebar(button: HTMLElement): void {
  const kind = button.dataset.kind as "self" | "direct" | "group";
  if (kind === "group") groupChat.toggleSideMode();
  else if (kind === "direct") direct.toggleInfo();
  else toggleSelfSide();
}

/// The sidebar ＋ opens the QQ-style quick actions instead of jumping pages.
function openSideAddMenu(button: HTMLElement, event: MouseEvent): void {
  showContextMenu(event, [
    { label: t("发起群聊"), run: () => openCreateGroupModal() },
    { label: t("添加朋友"), run: () => openAddFriendModal() },
  ]);
}

/// Opens (or focuses) the standalone chat-records window for the open conversation.
async function openRecordsWindow(
  kind: "self" | "direct" | "group",
  conversationId?: string,
): Promise<void> {
  const id =
    conversationId ?? (kind === "self" ? "" : kind === "direct" ? direct.peer : groupChat.groupId);
  if (kind !== "self" && !id) return;
  if (!isTauri()) {
    workspace.notify(t("聊天记录窗口需要在桌面应用中打开。"));
    return;
  }
  try {
    await invoke("v1_open_records_window", { kind, id });
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

/// Opens (or focuses) the standalone files window: either one conversation or,
/// with no kind, the cross-conversation file manager.
async function openFilesWindow(
  kind?: "self" | "direct" | "group",
  conversationId?: string,
): Promise<void> {
  if (!isTauri()) {
    workspace.notify(t("files.windowHint"));
    return;
  }
  try {
    if (!kind) {
      await invoke("v1_open_files_window", { scope: "all", kind: null, id: null });
      return;
    }
    const id = kind === "self" ? "self" : (conversationId ?? (kind === "direct" ? direct.peer : groupChat.groupId));
    if (!id) return;
    await invoke("v1_open_files_window", { scope: "conversation", kind, id });
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

async function refreshConversations(): Promise<void> {
  const list = app.querySelector<HTMLElement>("#conversation-list");
  if (!list) return;
  if (!isTauri() && !demoMode) {
    list.textContent = t("请在桌面应用中查看会话");
    return;
  }
  try {
    const [conversations, contacts, groupList, removedContacts, leftGroupsNow, dissolvedNow] = demoMode
      ? [demoConversationList, demoContacts, demoGroupList, [], [] as Group[], [] as DissolvedGroup[]]
      : await Promise.all([
          invoke<Conversation[]>("v1_list_conversations"),
          invoke<Contact[]>("v1_list_contacts"),
          invoke<Group[]>("v1_list_groups"),
          invoke<Contact[]>("v1_list_removed_contacts").catch(() => [] as Contact[]),
          invoke<Group[]>("v1_list_left_groups").catch(() => [] as Group[]),
          invoke<DissolvedGroup[]>("v1_list_dissolved_groups").catch(() => [] as DissolvedGroup[]),
        ]);
    removedContactsCache = removedContacts;
    groups = groupList;
    leftGroups = leftGroupsNow;
    dissolvedGroups = dissolvedNow;
    const groupNameById = new Map<string, string>();
    for (const g of groupList) groupNameById.set(g.id, g.name);
    for (const g of leftGroupsNow) groupNameById.set(g.id, g.name);
    for (const g of dissolvedNow) groupNameById.set(g.id, g.name);
    // A peer-side rename (announced via ProfileName) lands in the contacts
    // table; keep the open chat header and avatar in step with it.
    if (direct.peer) {
      const current = contacts.find((item) => item.fingerprint === direct.peer);
      if (current) {
        const name = current.remark || current.display_name;
        if (name && name !== direct.displayName()) {
          direct.setContactName(name);
          invalidatePeerAvatar(direct.peer);
        }
      }
    }
    if (!list.isConnected) return;
    // Keep the list's scroll position across a repaint so a background poll
    // does not yank a user who is reading older conversations back to the top.
    const previousScroll = list.scrollTop;
    list.replaceChildren();
    if (!conversations.length) {
      paintConversationInvites(list);
      if (!list.children.length) list.textContent = t("暂无会话");
      return;
    }
    paintConversationInvites(list);
    // Whatever is on screen counts as read; the backend counter is the source of truth.
    if (direct.peer) {
      const active = conversations.find(
        (item) => item.kind === "direct" && item.id === direct.peer,
      );
      if (active && active.unread > 0) {
        active.unread = 0;
        void invoke("v1_open_direct", { peer: direct.peer }).catch(() => {});
      }
    }
    if (groupChat.groupId) {
      const active = conversations.find(
        (item) => item.kind === "group" && item.id === groupChat.groupId,
      );
      if (active && active.unread > 0) {
        active.unread = 0;
        void invoke("v1_open_group", { groupId: groupChat.groupId }).catch(() => {});
      }
    }
    for (const conversation of conversations) {
      if (conversation.kind === "group") {
        const group = groups.find((item) => item.id === conversation.id);
        const relState = conversation.rel_state || "active";
        const unreachable = relState !== "active";
        if (!group && !unreachable) continue;
        const groupName = groupNameById.get(conversation.id) || t("群聊");
        // Hidden conversations are managed from the contacts page; the message
        // list keeps only visible rows (no hidden fold strip).
        if (conversation.hidden === true) continue;
        const button = document.createElement('button');
        button.className = `conversation-row${groupChat.groupId === conversation.id ? ' selected' : ''}`;
        button.dataset.action = 'open-group'; button.dataset.group = group?.id || conversation.id; button.dataset.name = groupName;
        if (!group || unreachable) button.dataset.relState = relState;
        const name = document.createElement('strong');
        name.classList.add('group-name');
        name.append(groupMark(), document.createTextNode(groupName));
        const preview = document.createElement('span'); preview.textContent = conversation.last_body || group?.name && t("{n} 位成员", { n: group.member_count }) || "";
        if (conversation.muted) button.classList.add('muted');
        if (conversation.pinned) button.classList.add('pinned');
        if (unreachable) button.classList.add('unreachable');
        button.append(name, preview);
        if (unreachable) preview.prepend(retainedBadge(relState));
        if (conversation.muted) preview.prepend(muteMark());
        appendConversationTime(button, conversation);
        appendUnread(button, conversation.unread, conversation.muted);
        button.addEventListener("contextmenu", (event) =>
          conversationMenu(event, conversation, groupName),
        );
        list.append(button);
        continue;
      }
      const contact = contacts.find(item => item.fingerprint === conversation.id && item.trust_state === 'verified');
      const removedContact = removedContactsCache.find(item => item.fingerprint === conversation.id);
      const relState = conversation.rel_state || "active";
      const unreachable = relState !== "active";
      if (conversation.id !== 'self' && !contact && !removedContact) continue;
      // Hidden rows are restored from the contacts page (badge + 恢复显示).
      if (conversation.hidden === true) continue;
      const button = document.createElement('button');
      button.className = `conversation-row${conversation.id === 'self' ? (selfOpen ? ' selected' : '') : (direct.peer === conversation.id ? ' selected' : '')}`;
      button.dataset.action = conversation.id === 'self' ? 'open-self' : 'open-direct';
      if (conversation.muted) button.classList.add('muted');
      if (conversation.pinned) button.classList.add('pinned');
      if (unreachable) button.classList.add('unreachable');
      const contactName = contact?.remark || contact?.display_name || removedContact?.remark || removedContact?.display_name || t('自己');
      if (contact || removedContact) { button.dataset.peer = conversation.id; button.dataset.name = contactName; }
      const name = document.createElement('strong'); name.textContent = contactName;
      const preview = document.createElement('span'); preview.textContent = conversation.last_body;
      button.append(name, preview);
      if (unreachable) preview.prepend(retainedBadge(relState));
      if (conversation.muted) preview.prepend(muteMark());
      appendConversationTime(button, conversation);
      appendUnread(button, conversation.unread, conversation.muted);
      button.addEventListener('contextmenu', (event) => conversationMenu(event, conversation, contactName));
      list.append(button);
    }
    list.scrollTop = previousScroll;
  } catch {
    if (list.isConnected) list.textContent = t("无法读取会话");
  }
}

function paintSelfMessages(scroll: "bottom" | "preserve"): void {
  const history = app.querySelector<HTMLElement>("#self-history");
  const list = app.querySelector<HTMLElement>("#self-messages");
  const older = app.querySelector<HTMLButtonElement>('button[data-action="self-older"]');
  if (!history || !list || !older) return;
  const previousHeight = history.scrollHeight,
    previousTop = history.scrollTop;
  list.replaceChildren();
  let previous: LocalMessage | null = null;
  for (const message of selfMessages) {
    const row = document.createElement("div");
    row.className = "message-row";
    row.dataset.id = message.id;
    if (groupedMessage(previous, message)) row.classList.add("grouped");
    if (message.recalled_at) {
      appendRecallNotice(row, t("你撤回了一条消息"));
      list.append(row);
      previous = message;
      continue;
    }
    const avatar = messageAvatar("self", myNickname || t("我"));
    const column = document.createElement("div");
    column.className = "message-column";
    const body = document.createElement("div");
    body.className = "message-bubble";
    body.append(linkifiedText(message.body));
    const time = document.createElement("small");
    time.className = "message-time";
    time.textContent = formatStamp(message.created_at);
    body.addEventListener("contextmenu", (event) => {
      const items = recallItems(true, Date.now() / 1000 - message.created_at <= 120, () => {
        void recallSelfMessage(message);
      });
      items.push(
        {
          label: t("复制文字"),
          run: () => {
            void navigator.clipboard?.writeText(message.body).catch(() => {});
          },
        },
        {
          label: t("删除"),
          danger: true,
          run: () => {
            void deleteSelfMessage(message.id);
          },
        },
      );
      showContextMenu(event, items);
    });
    column.append(time, body);
    row.append(avatar, column);
    list.append(row);
    previous = message;
  }
  older.hidden = !selfHasOlder;
  history.scrollTop =
    scroll === "bottom"
      ? history.scrollHeight
      : previousTop + history.scrollHeight - previousHeight;
}

async function recallSelfMessage(message: LocalMessage): Promise<void> {
  try {
    const result = await invoke<string>("v1_recall_message", {
      kind: "self",
      id: message.id,
      groupId: null,
    });
    if (result === "recalled" || result === "already") {
      message.recalled_at = Math.floor(Date.now() / 1000);
      message.body = "";
      paintSelfMessages("preserve");
      void refreshConversations();
    } else workspace.notify(result === "too_late" ? t("超过 2 分钟，不能再撤回") : t("撤回失败"));
  } catch (error) {
    workspace.notify(trError(error, t("撤回失败")));
  }
}

async function deleteSelfMessage(messageId: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_delete_messages", { kind: "self", id: "", ids: [messageId] });
    selfMessages = selfMessages.filter((m) => m.id !== messageId);
    paintSelfMessages("preserve");
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

async function loadSelfMessages(older: boolean): Promise<void> {
  if (!isTauri() || selfBusy) return;
  selfBusy = true;
  try {
    const batch = await invoke<LocalMessage[]>("v1_list_self_messages", {
      limit: 200,
      offset: older ? selfMessages.length : 0,
    });
    selfMessages = older ? [...batch.reverse(), ...selfMessages] : batch.reverse();
    selfHasOlder = batch.length === 200;
    paintSelfMessages(older ? "preserve" : "bottom");
  } catch {
    const error = app.querySelector<HTMLElement>("#self-error");
    if (error) error.textContent = t("无法读取自聊记录");
  } finally {
    selfBusy = false;
  }
}

/// The self-chat info sidebar mirrors the QQ-style direct-chat sidebar
/// (identity card, find-in-history row). Session-scoped: it defaults to open.
let selfSideOpen = true;

function applySelfSide(): void {
  const side = app.querySelector<HTMLElement>("#self-side");
  if (side) side.classList.toggle("collapsed", !selfSideOpen);
}

function toggleSelfSide(): void {
  selfSideOpen = !selfSideOpen;
  applySelfSide();
}

function selfChatView(): string {
  return `<section class="self-chat has-info" aria-label="${escapeText(t("自聊"))}">
    <header class="chat-header"><div><strong>自己</strong><small>仅保存在本机</small></div><div class="group-actions"><button class="outline chat-more chat-files" data-action="self-files" aria-label="${escapeText(t("files.open"))}" title="${escapeText(t("files.open"))}">${toolIcon("folder")}</button><button class="outline chat-more" data-action="chat-menu" data-kind="self" aria-label="${escapeText(t("会话菜单"))}" title="${escapeText(t("会话菜单"))}">⋯</button></div></header>
    <div class="chat-columns">
    <div class="chat-main">
    <div class="chat-history" id="self-history" aria-label="${escapeText(t("自聊记录"))}"><button class="load-older" data-action="self-older" hidden>加载更早消息</button><div id="self-messages"></div></div>
    <div class="chat-compose"><label for="self-input">消息</label><textarea id="self-input" rows="3" maxlength="32768" placeholder="${escapeText(t("写点什么…"))}"></textarea>${composerTools("self", "Enter 发送 · Shift+Enter 换行", false)}<p id="self-error" role="status"></p></div>
    </div>
    <aside class="chat-side${selfSideOpen ? "" : " collapsed"}" id="self-side" style="--side-width:280px" aria-label="${escapeText(t("自聊"))}">
      <div class="side-body">
        <section class="side-card">
          <div class="direct-info-identity"><span class="chat-avatar">${t("我")}</span><div><strong>${t("自己")}</strong><small>${t("仅保存在本机")}</small></div></div>
        </section>
        <section class="side-card">
          <button class="detail-row" data-action="self-find"><span>${t("查找聊天内容")}</span><small class="row-chev">›</small></button>
        </section>
      </div>
    </aside>
    </div>
  </section>`;
}

type PlaceholderPage = "messages" | "contacts" | "discover" | "settings" | "about" | "profile" | "tasks" | "notes" | "moments" | "qroost";
const pages: Record<
  PlaceholderPage,
  { title: () => string; eyebrow: string; heading: () => string; copy: () => string }
> = {
  messages: {
    title: () => t("page.messages.title"),
    eyebrow: "MESSAGES",
    heading: () => t("page.messages.heading"),
    copy: () => t("page.messages.copy"),
  },
  contacts: {
    title: () => t("page.contacts.title"),
    eyebrow: "CONTACTS",
    heading: () => t("page.contacts.title"),
    copy: () => t("page.contacts.copy"),
  },
  discover: {
    title: () => t("page.discover.title"),
    eyebrow: "DISCOVERY",
    heading: () => t("page.discover.title"),
    copy: () => t("page.discover.copy"),
  },
  settings: {
    title: () => t("page.settings.title"),
    eyebrow: "PREFERENCES",
    heading: () => t("page.settings.title"),
    copy: () => t("page.settings.copy"),
  },
  about: {
    title: () => t("page.about.title"),
    eyebrow: "ABOUT",
    heading: () => t("page.about.heading"),
    copy: () => t("page.about.copy"),
  },
  profile: {
    title: () => t("page.profile.title"),
    eyebrow: "PROFILE",
    heading: () => t("page.profile.heading"),
    copy: () => t("page.profile.copy"),
  },
  tasks: {
    title: () => t("nav.tasks"),
    eyebrow: "TASKS",
    heading: () => t("nav.tasks"),
    copy: () => t("nav.tasks"),
  },
  notes: {
    title: () => t("nav.notes"),
    eyebrow: "NOTES",
    heading: () => t("nav.notes"),
    copy: () => t("nav.notes"),
  },
  moments: {
    title: () => t("nav.moments"),
    eyebrow: "MOMENTS",
    heading: () => t("nav.moments"),
    copy: () => t("nav.moments"),
  },
  qroost: {
    title: () => t("nav.qroost"),
    eyebrow: "QROOST",
    heading: () => t("nav.qroost"),
    copy: () => t("nav.qroost"),
  },
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return t("未知");
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function profileView(): string {
  return `<section class="card settings-card">
    <span class="eyebrow">${t("PROFILE / 我的资料")}</span><h2>${t("个人资料")}</h2>
    <p>${t("昵称和用户名会用于局域网发现并向同网段设备广播，邮箱只保存在本机；它们都不会改变身份。用户名用于局域网搜索，昵称可以随时修改。")}</p>
    <p class="hint">Qbird ID <code>${shortId(fingerprint)}</code> · ${t("由身份密钥生成，安装后不变")}</p>
    <div class="avatar-row">
      <div class="avatar-preview">${avatarMarkup()}</div>
      <div class="avatar-actions">
        <button class="outline" data-action="choose-avatar" ${avatarBusy ? "disabled" : ""}>${avatarUrl ? t("更换头像…") : t("选择头像…")}</button>
        <button class="outline" data-action="clear-avatar" ${avatarUrl && !avatarBusy ? "" : "disabled"}>${t("移除头像")}</button>
        <small>${t("选择图片后可预览、拖动与缩放，确认后保存为正方形（最大 512 像素）；已验证好友和共同群成员可通过加密连接获取头像。")}</small>
      </div>
    </div>
    <label for="profile-nickname">${t("昵称")}</label>
    <input id="profile-nickname" type="text" maxlength="64" autocomplete="off">
    <label for="profile-username">${t("用户名")}</label>
    <input id="profile-username" type="text" maxlength="20" autocomplete="off" spellcheck="false" placeholder="${escapeText(t("2–20 位英文字母、数字或下划线"))}">
    <p class="hint">${t("只能使用{rule}；用户名用于局域网搜索，不能以数字开头。", { rule: t(USERNAME_HINT) })}</p>
    <label for="profile-email">${t("邮箱（可选）")}</label>
    <input id="profile-email" type="text" maxlength="128" autocomplete="off">
    <div class="probe-row"><button class="outline" data-action="save-profile">${t("保存资料")}</button></div>
    <p id="profile-notice" role="status">${profileNotice}</p>
    <div class="probe-box"><h3>${t("联系人添加")}</h3>
      <p>${t("同一局域网的同事添加你时，会生成一条好友申请；你可以接受或拒绝，接受后双方才能互发消息。")}</p>
      <p><label><input id="auto-accept-contacts" type="checkbox" ${autoAcceptContacts ? "checked" : ""}> ${t("自动接受好友添加（关闭后需要验证信息并由你确认）")}</label></p>
      <p id="contact-sync-notice" class="hint" role="status">${contactSyncNotice}</p>
    </div>
    <div class="probe-box"><h3>${t("联系人悬浮信息")}</h3>
      <p>${t("悬停联系人时显示：")}${hover.show_ip ? t("IP 地址") : t("不显示 IP")}${hover.show_mac ? t("、MAC 地址") : t("、不显示 MAC")}。</p>
      <p><label><input id="hover-show-ip" type="checkbox" ${hover.show_ip ? "checked" : ""}> ${t("显示 IP 地址（来自本机保存的联系人地址）")}</label></p>
      <p><label><input id="hover-show-mac" type="checkbox" ${hover.show_mac ? "checked" : ""}> ${t("显示 MAC 地址（读取本机 ARP 表，取不到时显示“未获取”）")}</label></p>
      <div class="probe-row"><button class="outline" data-action="save-hover-settings">${t("保存悬浮设置")}</button></div>
      <p id="hover-notice" role="status">${hoverNotice}</p>
      <small>${t("IP 与 MAC 只作参考，不构成身份凭证；跨网段或系统未缓存时 MAC 无法获取，界面不会虚构。")}</small>
    </div>
    <p>${t("本机身份指纹（SHA-256）：")}<br><code class="fingerprint">${fingerprint}</code></p>
    <p id="avatar-notice" role="status">${avatarNotice}</p>
  </section>`;
}

async function refreshProfile(): Promise<void> {
  if (!isTauri()) return;
  try {
    const profile = await invoke<Profile>("v1_profile");
    if (profile.nickname !== myNickname) {
      myNickname = profile.nickname;
      paintOwnAvatar();
    }
    try {
      const sync = await invoke<{ auto_accept: boolean }>("v1_contact_sync_settings");
      autoAcceptContacts = sync.auto_accept;
      const toggle = app.querySelector<HTMLInputElement>("#auto-accept-contacts");
      if (toggle) toggle.checked = autoAcceptContacts;
    } catch {
      /* keep the default */
    }
    const nickname = app.querySelector<HTMLInputElement>("#profile-nickname");
    const username = app.querySelector<HTMLInputElement>("#profile-username");
    const email = app.querySelector<HTMLInputElement>("#profile-email");
    if (nickname) nickname.value = profile.nickname;
    if (username) username.value = profile.username;
    if (email) email.value = profile.email;
  } catch {
    profileNotice = t("无法读取个人资料");
  }
}

async function saveProfile(): Promise<void> {
  const nickname = app.querySelector<HTMLInputElement>("#profile-nickname")?.value ?? "";
  const username = app.querySelector<HTMLInputElement>("#profile-username")?.value ?? "";
  const email = app.querySelector<HTMLInputElement>("#profile-email")?.value ?? "";
  const notice = app.querySelector<HTMLElement>("#profile-notice");
  if (!isTauri()) return;
  if (!USERNAME_PATTERN.test(username.trim())) {
    profileNotice = t("用户名须为{rule}", { rule: t(USERNAME_HINT) });
    if (notice) notice.textContent = profileNotice;
    return;
  }
  try {
    await invoke<Profile>("v1_set_profile", { nickname, email });
    await invoke<Profile>("v1_set_username", { username });
    if (nickname.trim() !== myNickname) {
      myNickname = nickname.trim();
      const preview = app.querySelector<HTMLElement>(".avatar-preview");
      if (preview) preview.innerHTML = avatarMarkup();
      paintOwnAvatar();
    }
    // Rebuild the mDNS announcement so peers see the new nickname right away.
    const broadcast = await invoke("v1_refresh_listener")
      .then(() => true)
      .catch(() => false);
    profileNotice = broadcast
      ? t("资料已保存，并已重新广播给同一网段的同事。")
      : t("资料已保存在本机；当前未监听，下次启动应用时会使用新资料广播。");
  } catch (error) {
    profileNotice = trError(error, t("无法保存资料"));
  }
  if (notice) notice.textContent = profileNotice;
}

/// Placeholder shown before any avatar is uploaded: the first character of the
/// nickname (Chinese character or Latin initial), never a fixed brand glyph.
function avatarInitial(name: string): string {
  const first = Array.from(name.trim())[0] ?? "";
  if (!first) return t("青");
  return /^[a-z]$/i.test(first) ? first.toUpperCase() : first;
}

function avatarMarkup(nickname: string = myNickname): string {
  return avatarUrl
    ? `<img src="${escapeText(avatarUrl)}" alt="${escapeText(t("我的头像"))}">`
    : escapeText(avatarInitial(nickname));
}

/// The rail avatar lives outside the profile card, so update it in place
/// instead of re-rendering the whole shell while an input has focus.
function paintOwnAvatar(): void {
  const button = app.querySelector<HTMLElement>('button.profile[data-page="profile"]');
  if (button) button.innerHTML = avatarMarkup();
}

async function refreshOwnNickname(): Promise<void> {
  if (!isTauri()) return;
  try {
    const profile = await invoke<Profile>("v1_profile");
    if (profile.nickname === myNickname) return;
    myNickname = profile.nickname;
    paintOwnAvatar();
  } catch {
    /* keep the neutral placeholder */
  }
}

/// Copies into a fresh ArrayBuffer so Blob accepts it under strict DOM typings.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}
async function refreshAvatar(): Promise<void> {
  if (!isTauri()) return;
  try {
    const bytes = await invoke<number[] | null>("v1_avatar");
    setAvatarImage(bytes && bytes.length ? new Uint8Array(bytes) : null);
  } catch {
    /* 保留占位字符，不阻塞界面 */
  }
}

function setAvatarImage(bytes: Uint8Array | null): void {
  if (avatarUrl) {
    URL.revokeObjectURL(avatarUrl);
    avatarUrl = null;
  }
  avatarUrl =
    bytes && bytes.length
      ? URL.createObjectURL(new Blob([toArrayBuffer(bytes)], { type: "image/png" }))
      : null;
}

/// Centre-crops any picked image into a square PNG so the saved avatar is bounded.
async function cropSquare(source: Uint8Array, edge: number): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([toArrayBuffer(source)]));
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = edge;
  canvas.height = edge;
  const context = canvas.getContext("2d");
  if (!context) throw new Error(t("无法创建画布"));
  context.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    edge,
    edge,
  );
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error(t("无法生成头像"));
  return new Uint8Array(await blob.arrayBuffer());
}

async function chooseAvatar(): Promise<void> {
  if (!isTauri() || avatarBusy) return;
  try {
    const picked = await openFileDialog({
      multiple: false,
      filters: [{ name: t("图片"), extensions: ["png", "jpg", "jpeg"] }],
    });
    if (!picked || typeof picked !== "string") return;
    avatarBusy = true;
    avatarNotice = t("正在读取图片…");
    if (page === "profile") render();
    const source = new Uint8Array(await invoke<number[]>("v1_read_image_file", { path: picked }));
    // Nothing is written until the user confirms the crop.
    const cropped = await cropAvatarInteractively(source, { title: t("调整头像") });
    if (!cropped) {
      avatarNotice = t("已取消，头像未修改。");
      return;
    }
    await invoke("v1_set_avatar", { bytes: Array.from(cropped) });
    setAvatarImage(cropped);
    avatarNotice = t("头像已保存，已验证好友和共同群成员可获取。");
  } catch (error) {
    avatarNotice = displayError(error);
  } finally {
    avatarBusy = false;
    if (page === "profile") render();
  }
}

async function clearAvatar(): Promise<void> {
  if (!isTauri() || avatarBusy) return;
  avatarBusy = true;
  try {
    await invoke("v1_clear_avatar");
    setAvatarImage(null);
    avatarNotice = t("头像已移除。");
  } catch (error) {
    avatarNotice = displayError(error);
  } finally {
    avatarBusy = false;
    if (page === "profile") render();
  }
}

function emojiPanelHtml(): string {
  const grid = COMMON_EMOJIS.map(
    (emoji) =>
      `<button type="button" data-action="pick-emoji" data-emoji="${emoji}">${emoji}</button>`,
  ).join("");
  const groups = stickerGroups
    .map(
      (group) =>
        `<option value="${escapeText(group.id)}"${group.id === stickerGroup ? " selected" : ""}>${escapeText(group.name)}</option>`,
    )
    .join("");
  // Group management lives next to the group switcher: creating and deleting a
  // custom group is a "manage" action, not a sticker import/export one.
  const groupTools = stickerManage
    ? `<div class="sticker-group-tools"><span>${t("自定义分组")}</span><button type="button" class="outline" data-action="create-sticker-group">${t("新建分组")}</button>${
        stickerGroup === "favorites"
          ? `<small>${t("内置分组不能删除。")}</small>`
          : `<button type="button" class="outline sticker-group-remove" data-action="remove-sticker-group">${t("删除当前分组")}</button>`
      }</div>`
    : "";
  return `<div class="emoji-grid">${grid}</div>
    <div class="sticker-head"><strong>${t("我的表情")}</strong><select class="sticker-group-select" data-action="switch-sticker-group" aria-label="${escapeText(t("表情分组"))}">${groups}</select><button type="button" class="outline" data-action="add-sticker">${t("添加…")}</button><button type="button" class="outline" data-action="toggle-sticker-manage">${stickerManage ? t("完成") : t("管理")}</button></div>
    ${groupTools}
    <div class="sticker-list"></div>
    <div class="sticker-tools"><button type="button" class="outline" data-action="import-stickers">${t("导入表情包")}</button><button type="button" class="outline" data-action="export-stickers">${t("导出全部表情")}</button></div>
    <p class="emoji-notice" role="status">${emojiNotice}</p>`;
}

/// The toolbar button is part of each template; this only mounts the shared panel.
function applyEmojiUI(): void {
  for (const compose of app.querySelectorAll<HTMLElement>(".chat-compose")) {
    if (compose.querySelector(".emoji-panel")) continue;
    const panel = document.createElement("div");
    panel.className = "emoji-panel";
    panel.hidden = true;
    panel.innerHTML = emojiPanelHtml();
    compose.append(panel);
  }
}

/// Loads sticker thumbnails only when a panel is opened, never on every render.
async function loadStickers(panel: HTMLElement): Promise<void> {
  if (!isTauri()) return;
  try {
    if (!stickersLoaded) {
      stickers = await invoke<string[]>("v1_list_stickers");
      stickerGroups = await invoke<StickerGroup[]>("v1_sticker_groups");
      const assignments = await invoke<Record<string, string>>("v1_sticker_assignments");
      for (const [name, group] of Object.entries(assignments)) stickerGroupCache.set(name, group);
      if (!stickerGroups.some((group) => group.id === stickerGroup)) stickerGroup = "favorites";
      stickersLoaded = true;
    }
    for (const name of stickers) {
      if (stickerUrls.has(name)) continue;
      const bytes = new Uint8Array(await invoke<number[]>("v1_sticker_bytes", { name }));
      stickerUrls.set(name, URL.createObjectURL(new Blob([toArrayBuffer(bytes)])));
    }
  } catch {
    emojiNotice = t("无法读取表情收藏");
  }
  paintStickers(panel);
}

function paintStickers(panel: HTMLElement): void {
  const list = panel.querySelector<HTMLElement>(".sticker-list");
  const notice = panel.querySelector<HTMLElement>(".emoji-notice");
  if (notice) notice.textContent = emojiNotice;
  if (!list) return;
  const inGroup = stickers.filter(
    (name) => (stickerGroupCache.get(name) ?? "favorites") === stickerGroup,
  );
  list.classList.toggle("manage-mode", stickerManage);
  if (!inGroup.length) {
    list.textContent = stickers.length
      ? t("此分组暂无表情，可在管理模式下移动表情到这里。")
      : t("还没有收藏的表情，点击“添加…”选择 PNG、GIF、JPEG、WebP 或 HEIC（≤512 KiB）。");
    return;
  }
  const options = stickerGroups
    .map((group) => `<option value="${escapeText(group.id)}">${escapeText(group.name)}</option>`)
    .join("");
  list.innerHTML = inGroup
    .map(
      (name) =>
        `<div class="sticker" data-name="${escapeText(name)}"><button type="button" class="sticker-send" data-action="use-sticker" data-name="${escapeText(name)}" title="${escapeText(t("发送此表情"))}"><img src="${stickerUrls.get(name) ?? ""}" alt=""></button>${stickerManage ? `<button type="button" class="sticker-remove" data-action="remove-sticker" data-name="${escapeText(name)}" aria-label="${escapeText(t("删除此表情"))}" title="${escapeText(t("删除此表情"))}">✕</button><select class="sticker-move" data-action="move-sticker" data-name="${escapeText(name)}" aria-label="${escapeText(t("移动到分组"))}">${options}</select>` : ""}</div>`,
    )
    .join("");
  for (const select of list.querySelectorAll<HTMLSelectElement>("select.sticker-move")) {
    select.value = stickerGroupCache.get(select.dataset.name ?? "") ?? "favorites";
  }
}

/// Loads the workspace sticker gallery independently of the composer picker.
/// Thumbnails reuse the same object-URL cache; a refresh re-reads the listing.
async function loadWorkspaceStickers(): Promise<void> {
  const box = app.querySelector<HTMLElement>("#workspace-stickers");
  if (!box || workspaceStickersLoading) return;
  workspaceStickersLoading = true;
  box.textContent = t("正在加载表情收藏…");
  try {
    const names = await invoke<string[]>("v1_list_stickers");
    for (const name of names) {
      if (stickerUrls.has(name)) continue;
      const bytes = new Uint8Array(await invoke<number[]>("v1_sticker_bytes", { name }));
      stickerUrls.set(name, URL.createObjectURL(new Blob([toArrayBuffer(bytes)])));
    }
    if (names.length === 0) {
      box.textContent = t("还没有收藏的表情。");
    } else {
      box.innerHTML = `<p class="ws-sticker-count">${t("共 {count} 个表情", { count: names.length })}</p><div class="ws-sticker-grid">${names
        .map(
          (name) =>
            `<div class="ws-sticker"><img src="${stickerUrls.get(name) ?? ""}" alt="${escapeText(name)}" title="${escapeText(name)}"></div>`,
        )
        .join("")}</div>`;
    }
  } catch {
    box.textContent = t("无法读取表情收藏");
  } finally {
    workspaceStickersLoading = false;
  }
}

function insertAtCursor(input: HTMLTextAreaElement | HTMLElement, text: string): void {
  if (input instanceof HTMLTextAreaElement) {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    input.setRangeText(text, start, end, "end");
  } else {
    input.focus();
    document.execCommand("insertText", false, text);
  }
  input.focus();
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function sendSticker(name: string): Promise<void> {
  if (!isTauri()) return;
  // The open conversation decides the target; the view chain prefers a group,
  // so the same precedence keeps a sticker and its picker in the same chat.
  const inGroup = !!groupChat.groupId;
  if (!inGroup && !direct.peer) {
    emojiNotice = t("请先打开一个单聊或群聊，再发送表情。");
    paintEmojiNotices();
    return;
  }
  try {
    const path = await invoke<string>("v1_sticker_path", { name });
    // Stickers behave like built-in emoji: insert at the caret, can be repeated
    // and interleaved with text, then sent together with the Send button.
    // A dedicated insert method avoids the file-staging path de-duplicating by
    // path (one sticker per chat) and rebuilds the inline node after a page
    // render so the staged entry never outlives its DOM node.
    if (inGroup) await groupChat.insertSticker(path, name);
    else await direct.insertSticker(path, name);
    emojiNotice = t("表情已插入输入框，可继续输入文字或其他表情，点发送一起发出。");
  } catch (error) {
    emojiNotice = displayError(error);
  }
  paintEmojiNotices();
}

async function addSticker(): Promise<void> {
  if (!isTauri()) return;
  const picked = await openFileDialog({
    multiple: false,
    filters: [
      { name: t("表情图片"), extensions: ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"] },
    ],
  });
  if (!picked || typeof picked !== "string") return;
  try {
    const name = await invoke<string>("v1_add_sticker", { path: picked });
    if (stickerGroup !== "favorites") {
      await invoke("v1_set_sticker_group", { name, groupId: stickerGroup });
      stickerGroupCache.set(name, stickerGroup);
    }
    stickersLoaded = true;
    if (!stickers.includes(name)) stickers = [...stickers, name].sort();
    emojiNotice = t("已加入我的表情。");
  } catch (error) {
    emojiNotice = displayError(error);
  }
  const panel = app.querySelector<HTMLElement>(".emoji-panel");
  if (panel) void loadStickers(panel);
}

async function removeSticker(name: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_remove_sticker", { name });
    stickers = stickers.filter((item) => item !== name);
    stickerGroupCache.delete(name);
    const url = stickerUrls.get(name);
    if (url) {
      URL.revokeObjectURL(url);
      stickerUrls.delete(name);
    }
    emojiNotice = t("表情已移除。");
  } catch (error) {
    emojiNotice = displayError(error);
  }
  refreshStickerPanels();
}

/// Repaints every mounted picker (each composer owns one) and refreshes its
/// markup when the group list or buttons changed.
function refreshStickerPanels(rebuild = false): void {
  for (const panel of app.querySelectorAll<HTMLElement>(".emoji-panel")) {
    if (rebuild) panel.innerHTML = emojiPanelHtml();
    paintStickers(panel);
  }
}

async function switchStickerGroup(groupId: string): Promise<void> {
  stickerGroup = groupId;
  refreshStickerPanels(true);
}

async function moveSticker(name: string, groupId: string): Promise<void> {
  try {
    await invoke("v1_set_sticker_group", { name, groupId });
    stickerGroupCache.set(name, groupId);
    emojiNotice = t("表情已移动。");
  } catch (error) {
    emojiNotice = displayError(error);
  }
  refreshStickerPanels();
}

/// One styled modal reused by the sticker right-click menu: both "move to a
/// group" and "delete group" need a choice without leaving the picker.
function stickerDialog(markup: string): {
  backdrop: HTMLElement;
  done: Promise<void>;
  close: () => void;
} {
  const backdrop = document.createElement("div");
  backdrop.className = "close-dialog-backdrop";
  backdrop.innerHTML = `<section class="close-dialog" role="dialog" aria-modal="true">${markup}</section>`;
  document.body.append(backdrop);
  let finish = (): void => {};
  const done = new Promise<void>((resolve) => {
    finish = () => {
      document.removeEventListener("qbird:lock", onLock);
      backdrop.remove();
      resolve();
    };
  });
  const onLock = (): void => finish();
  document.addEventListener("qbird:lock", onLock);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) finish();
  });
  return { backdrop, done, close: finish };
}

/// Personal groups the sticker can still move to; favorites is a valid target
/// only when the sticker currently sits in a custom group.
function askStickerTarget(current: string): Promise<string | null> {
  if (lockState.locked) return Promise.resolve(null);
  const choices = stickerGroups
    .filter((group) => group.id !== current)
    .map(
      (group) =>
        `<button type="button" class="outline sticker-target" data-group="${escapeText(group.id)}">${escapeText(group.name)}</button>`,
    )
    .join("");
  const { backdrop, done, close } = stickerDialog(`<h2>${t("移动到分组")}</h2><p>${t(
    "选择一个分组，表情会立刻移动过去。",
  )}</p><div class="sticker-target-list">${
    choices || `<small>${t("还没有其他分组，先在管理模式下新建一个。")}</small>`
  }</div><div class="close-dialog-actions"><button class="outline" data-cancel>${t("取消")}</button></div>`);
  let picked: string | null = null;
  for (const button of backdrop.querySelectorAll<HTMLButtonElement>("button[data-group]")) {
    button.addEventListener("click", () => {
      picked = button.dataset.group ?? null;
      close();
    });
  }
  backdrop.querySelector<HTMLButtonElement>("[data-cancel]")?.addEventListener("click", close);
  return done.then(() => picked);
}

async function askStickerMove(name: string): Promise<void> {
  const current = stickerGroupCache.get(name) ?? "favorites";
  const target = await askStickerTarget(current);
  if (target) await moveSticker(name, target);
}

/// Deleting a custom group sends its stickers back to favorites, which is worth
/// one confirmation; the built-in favorites group never reaches this dialog.
async function confirmRemoveStickerGroup(): Promise<boolean> {
  if (lockState.locked) return false;
  const label = stickerGroups.find((group) => group.id === stickerGroup)?.name ?? "";
  const { backdrop, done, close } = stickerDialog(`<h2>${t("删除分组")}</h2><p>${t(
    "删除「{name}」后，组内表情会回到「我的收藏」，表情本身不会被删除。",
    { name: label },
  )}</p><div class="close-dialog-actions"><button class="outline" data-cancel>${t(
    "取消",
  )}</button><button class="outline sticker-danger" data-confirm>${t("删除分组")}</button></div>`);
  let confirmed = false;
  backdrop.querySelector<HTMLButtonElement>("[data-confirm]")?.addEventListener("click", () => {
    confirmed = true;
    close();
  });
  backdrop.querySelector<HTMLButtonElement>("[data-cancel]")?.addEventListener("click", close);
  await done;
  return confirmed;
}

function askStickerGroupName(): Promise<string | null> {
  if (lockState.locked) return Promise.resolve(null);
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "close-dialog-backdrop";
    backdrop.innerHTML = `<section class="close-dialog" role="dialog" aria-modal="true" aria-labelledby="sticker-group-title">
      <h2 id="sticker-group-title">${t("新建表情分组")}</h2><p>${t("给分组起一个名字，最多 24 个字符。")}</p>
      <input id="sticker-group-input" type="text" maxlength="24" aria-label="${t("分组名称")}" style="width:100%;margin-top:14px">
      <p id="sticker-group-error" role="alert"></p><div class="close-dialog-actions"><button class="outline" data-cancel>${t("取消")}</button><button class="outline" data-submit>${t("创建")}</button></div></section>`;
    document.body.append(backdrop);
    const input = backdrop.querySelector<HTMLInputElement>("#sticker-group-input")!;
    const close = (value: string | null): void => {
      document.removeEventListener("qbird:lock", onLock);
      backdrop.remove();
      resolve(value);
    };
    const onLock = (): void => close(null);
    document.addEventListener("qbird:lock", onLock);
    backdrop.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = () => close(null);
    const submit = (): void => {
      const value = input.value.trim();
      if (!value || value.length > 24) {
        backdrop.querySelector<HTMLElement>("#sticker-group-error")!.textContent = t("请输入有效的分组名称。");
        return;
      }
      close(value);
    };
    backdrop.querySelector<HTMLButtonElement>("[data-submit]")!.onclick = submit;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submit();
      if (event.key === "Escape") close(null);
    });
    input.focus();
  });
}

async function createStickerGroup(): Promise<void> {
  const name = await askStickerGroupName();
  if (!name) return;
  try {
    const group = await invoke<StickerGroup>("v1_create_sticker_group", { name });
    stickerGroups = await invoke<StickerGroup[]>("v1_sticker_groups");
    stickerGroup = group.id;
    emojiNotice = t("分组已创建。");
  } catch (error) {
    emojiNotice = displayError(error);
  }
  refreshStickerPanels(true);
}

async function removeStickerGroup(): Promise<void> {
  if (stickerGroup === "favorites") {
    emojiNotice = t("内置分组不能删除。");
    refreshStickerPanels();
    return;
  }
  if (!(await confirmRemoveStickerGroup())) return;
  const removed = stickerGroup;
  try {
    await invoke("v1_remove_sticker_group", { groupId: removed });
    stickerGroups = await invoke<StickerGroup[]>("v1_sticker_groups");
    stickerGroup = "favorites";
    for (const [name, group] of stickerGroupCache) {
      if (group === removed) stickerGroupCache.delete(name);
    }
    emojiNotice = t("分组已删除，表情已移回我的收藏。");
  } catch (error) {
    emojiNotice = displayError(error);
  }
  refreshStickerPanels(true);
}

async function importStickers(): Promise<void> {
  const picked = await openFileDialog({
    multiple: false,
    filters: [{ name: t("表情包"), extensions: ["qstickers"] }],
  });
  if (!picked || typeof picked !== "string") return;
  try {
    const [added, skipped] = await invoke<[number, number]>("v1_import_stickers", { path: picked });
    stickersLoaded = false;
    stickerGroupCache.clear();
    emojiNotice = t("已导入 {added} 个表情，跳过 {skipped} 个。", { added, skipped });
    const panel = app.querySelector<HTMLElement>(".emoji-panel");
    if (panel) void loadStickers(panel);
  } catch (error) {
    emojiNotice = displayError(error);
  }
  refreshStickerPanels();
}

async function exportStickers(): Promise<void> {
  const date = new Date();
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  const target = await saveFileDialog({
    title: t("导出表情包"),
    defaultPath: `qbird-stickers-${stamp}.qstickers`,
    filters: [{ name: t("表情包"), extensions: ["qstickers"] }],
  }).catch(() => null);
  if (!target || typeof target !== "string") return;
  try {
    await invoke("v1_export_stickers", { path: target });
    emojiNotice = t("表情包已导出。");
  } catch (error) {
    emojiNotice = displayError(error);
  }
  refreshStickerPanels();
}

function paintEmojiNotices(): void {
  for (const notice of app.querySelectorAll<HTMLElement>(".emoji-notice"))
    notice.textContent = emojiNotice;
}

function sendHint(): string {
  return composer.send_shortcut === "ctrl+enter"
    ? t("Ctrl+Enter 发送 · Enter 换行")
    : t("Enter 发送 · Shift+Enter 换行");
}

function isSendKey(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || event.isComposing) return false;
  if (composer.send_shortcut === "ctrl+enter")
    return event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
  return !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

/// Applies composer preferences to the current DOM without a full re-render.
function applyComposerSettings(): void {
  // direct/group composers are contenteditable; only the self textarea uses rows.
  const self = app.querySelector<HTMLTextAreaElement>("#self-input");
  if (self) self.rows = composer.rows;
  for (const editor of app.querySelectorAll<HTMLElement>(".compose-editor"))
    editor.style.minHeight = `${composer.rows * 1.5 + 2}em`;
  for (const hint of app.querySelectorAll<HTMLElement>(".compose-footer > span"))
    hint.textContent = sendHint();
}

async function refreshScanState(): Promise<void> {
  if (!isTauri()) return;
  try {
    scanBlacklist = await invoke<string[]>("v1_scan_blacklist");
    scanBlacklistDraft = scanBlacklist.join(", ");
  } catch {
    scanBlacklistNotice = t("无法读取扫描黑名单");
  }
}

async function startScan(): Promise<void> {
  if (!isTauri() || scanBusy) return;
  const input = app.querySelector<HTMLInputElement>("#scan-cidr");
  const cidr = (input?.value ?? scanCidr).trim();
  scanCidr = cidr;
  const port = Number(probePort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    scanNotice = t("请先在发现页设置 1–65535 的监听端口");
    render();
    return;
  }
  scanBusy = true;
  scanNotice = t("正在扫描…");
  scanHits = [];
  render();
  try {
    scanHits = await invoke<ScanHit[]>("v1_scan_range", { cidr, port });
    scanNotice = scanHits.length
      ? t("发现 {n} 个候选，请用独立渠道核对完整指纹。", { n: scanHits.length })
      : t("本次未发现候选；端口未开放或对方未启动服务。");
  } catch (error) {
    scanNotice = displayError(error);
  } finally {
    scanBusy = false;
    if (page === "discover") render();
  }
}

async function saveScanBlacklist(): Promise<void> {
  if (!isTauri()) return;
  const raw = app.querySelector<HTMLInputElement>("#scan-block")?.value ?? scanBlacklistDraft;
  const entries = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  try {
    scanBlacklist = await invoke<string[]>("v1_set_scan_blacklist", { entries });
    scanBlacklistDraft = scanBlacklist.join(", ");
    scanBlacklistNotice = t("黑名单已保存。");
  } catch (error) {
    scanBlacklistNotice = displayError(error);
  }
  if (page === "discover") render();
}

async function refreshOnboarding(): Promise<void> {
  if (!isTauri()) {
    onboardingLoaded = true;
    if (demoMode) {
      qbirdId = "QB-2F91-8C3D";
      onboarding = {
        done: false,
        profile: { nickname: "Alex", email: "", username: "alex_demo" },
        qbird_id: qbirdId,
      };
      onboardingDraft = { nickname: "Alex", username: "alex_demo", email: "", recvDir: "" };
      lanPeople = [
        {
          service_name: "a",
          address: "192.168.1.23:42853",
          fingerprint: "a".repeat(64),
          qbird_id: "QB-AAAA-1111",
          nickname: t("林小满"),
          username: "xiaoman",
          known: true,
          verified: true,
        },
        {
          service_name: "b",
          address: "192.168.1.41:42853",
          fingerprint: "b".repeat(64),
          qbird_id: "QB-BBBB-2222",
          nickname: t("周隐"),
          username: "zhouyin",
          known: false,
          verified: false,
        },
        {
          service_name: "c",
          address: "192.168.1.77:42853",
          fingerprint: "c".repeat(64),
          qbird_id: "QB-CCCC-3333",
          nickname: t("陈默"),
          username: "chenmo",
          known: false,
          verified: false,
        },
      ];
      lanStatus = t("发现 3 位用户");
      lanRefreshedAt = Date.now();
      page = "discover";
    }
    return;
  }
  try {
    onboarding = await invoke<OnboardingState>("v1_onboarding_state");
    qbirdId = onboarding.qbird_id || shortId(fingerprint);
    if (!onboarding.done) {
      onboardingDraft.nickname = onboarding.profile.nickname || "";
      onboardingDraft.username = onboarding.profile.username || suggestUsername();
      onboardingDraft.email = onboarding.profile.email || "";
      page = "discover";
    }
  } catch {
    // A broken profile must not trap the user in the setup screen.
    onboarding = {
      done: true,
      profile: { nickname: "", email: "", username: "" },
      qbird_id: shortId(fingerprint),
    };
  }
  onboardingLoaded = true;
  render();
}

async function refreshNetwork(): Promise<void> {
  if (!isTauri()) return;
  try {
    networkSettings = await invoke<NetworkSettings>("v1_network_settings");
    probePort = String(networkSettings.default_port);
  } catch {
    networkNotice = t("status.portReadErr");
  }
}

async function saveListenPort(): Promise<void> {
  if (!isTauri()) return;
  const port = Number(app.querySelector<HTMLInputElement>("#listen-port")?.value ?? "0");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    networkNotice = t("status.portRange");
    if (page === "settings") render();
    return;
  }
  try {
    networkSettings = await invoke<NetworkSettings>("v1_set_network_settings", { port });
    probePort = String(networkSettings.default_port);
    networkNotice = t("status.portSavedMsg");
  } catch (error) {
    networkNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function refreshWindowSettings(): Promise<void> {
  if (!isTauri()) return;
  try {
    windowSettings = await invoke<{ close_action: CloseAction }>("v1_window_settings");
  } catch {
    closeActionNotice = t("status.closeReadErr2");
  }
}

async function saveCloseAction(): Promise<void> {
  if (!isTauri()) return;
  const value = app.querySelector<HTMLSelectElement>("#close-action")?.value;
  if (value !== "ask" && value !== "tray" && value !== "quit") return;
  try {
    windowSettings = await invoke<{ close_action: CloseAction }>("v1_set_window_settings", {
      closeAction: value,
    });
    closeActionNotice = t("status.closeSaved");
  } catch (error) {
    closeActionNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function refreshComposer(): Promise<void> {
  if (!isTauri()) return;
  try {
    composer = await invoke<ComposerSettings>("v1_composer_settings");
  } catch {
    composerNotice = t("status.composerReadErr");
  }
}

async function saveComposer(): Promise<void> {
  if (!isTauri()) return;
  const sendShortcut = app.querySelector<HTMLSelectElement>("#send-shortcut")?.value ?? "enter";
  const rows = Number(app.querySelector<HTMLInputElement>("#composer-rows")?.value ?? "3");
  if (!Number.isInteger(rows) || rows < 2 || rows > 12) {
    composerNotice = t("status.rowsRange");
    if (page === "settings") render();
    return;
  }
  try {
    composer = await invoke<ComposerSettings>("v1_set_composer_settings", { sendShortcut, rows });
    composerNotice = t("status.composerSaved");
  } catch (error) {
    composerNotice = displayError(error);
  }
  if (page === "settings") render();
}

type SettingsTab = "general" | "privacy" | "backup" | "workspace" | "plugins" | "experimental" | "debug";
let settingsTab: SettingsTab = "general";
let updateState: UpdateState = loadCachedReleases();
let updateDialog: ReleaseInfo | null = null;
let updateSourcePref: UpdateSourcePref = "auto";
const UPDATE_SOURCE_STORAGE_KEY = "ui_update_source";
const UPDATE_SOURCE_PAGES = {
  cnb: "https://cnb.cool/TamKingsley/Qbird/-/releases",
  github: "https://github.com/TamKingsley/Qbird/releases",
} as const;

function updateSourceLabel(source: "cnb" | "github"): string {
  return source === "cnb" ? "CNB" : "GitHub";
}

async function refreshUpdateSource(): Promise<void> {
  const stored = parseUpdateSourcePref(await readUiPref(UPDATE_SOURCE_STORAGE_KEY));
  updateSourcePref = stored;
  updateState = loadCachedReleases(updateSourcePref);
  if (page === "about" && !lockState.locked) render();
}

function aboutView(): string {
  const latest = latestRelease(updateState.releases);
  const newest = latest ? isNewer(latest.tag, appVersion) : false;
  const sourceOptions = (
    [
      ["auto", t("about.updateSourceAuto")],
      ["cnb", "CNB"],
      ["github", "GitHub"],
    ] as const
  )
    .map(
      ([value, label]) =>
        `<option value="${value}" ${updateSourcePref === value ? "selected" : ""}>${escapeText(label)}</option>`,
    )
    .join("");
  const from = updateState.source
    ? `<a class="upd-source-link" href="${UPDATE_SOURCE_PAGES[updateState.source]}" target="_blank" rel="noreferrer">${t("about.updateFrom")} ${updateSourceLabel(updateState.source)} ↗</a>`
    : "";
  const badge = updateState.loading
    ? `<span class="upd-badge checking">${t("about.updateChecking")}</span>`
    : updateState.error
      ? `<span class="upd-badge failed">${t("about.updateFailed")}</span>`
      : !latest
        ? `<span class="upd-badge muted">${t("about.updateIdle")}</span>`
        : newest
          ? `<span class="upd-badge found">${t("about.updateFound")}</span>`
          : `<span class="upd-badge current">${t("about.updateLatest")}</span>`;
  const detail = latest
    ? `<div class="upd-latest"><div class="upd-latest-head"><strong>${escapeText(latest.tag)}</strong><small>${t("about.updatePublished")} ${formatReleaseDate(latest.published_at)}</small></div><p>${escapeText(releaseSummary(latest.body) || t("about.updateNone"))}</p><button class="outline" data-action="update-detail">${t("about.updateView")}</button></div>`
    : `<p class="upd-empty">${escapeText(updateState.error || t("about.updateIdle"))}</p>`;
  return `<section class="card about"><span class="eyebrow">${t("about.eyebrow")}</span><h2>${t("page.about.heading")}</h2><p>${t("about.tagline")}</p><dl><div><dt>${t("about.stage")}</dt><dd>${t("about.stageValue")} ${appVersion}</dd></div><div><dt>${t("about.license")}</dt><dd>Apache License 2.0</dd></div><div><dt>${t("about.platform")}</dt><dd>${t("about.platformValue")}</dd></div><div><dt>${t("about.thirdParty")}</dt><dd><button type="button" class="about-link" data-action="third-party-open">${t("about.thirdPartyHint")}</button></dd></div></dl>
    <div class="upd-panel"><div class="upd-head"><strong>${t("about.update")}</strong>${badge}</div><div class="upd-source-row"><label for="update-source">${t("about.updateSource")}</label><select id="update-source">${sourceOptions}</select>${from}</div>${detail}<div class="upd-foot"><button class="outline" data-action="update-check">${t("about.updateRetry")}</button><small>${t("about.updateHint")}</small></div></div>
    </section>${updateDialog ? updateDialogHtml(updateDialog, newest) : ''}`;
}

function updateDialogHtml(release: ReleaseInfo, newest: boolean): string {
  const notes = release.body.trim() || t("about.updateNone");
  const files = release.assets.filter((asset) => /\.(exe|zip)$/i.test(asset.name));
  const filesHtml = files.length
    ? `<div class="upd-files"><div class="upd-notes-title">${t("about.updateFiles")}</div><p class="upd-files-hint">${t("about.updateFilesHint")}</p><ul>${files
        .map(
          (asset) =>
            `<li><div class="upd-file-head"><a class="upd-file-name" href="${escapeText(asset.url)}" target="_blank" rel="noreferrer">${escapeText(asset.name)}</a>${asset.sha256 ? `<button class="outline upd-copy" data-action="update-copy-hash" data-hash="${escapeText(asset.sha256)}">${t("about.updateCopy")}</button>` : ""}</div>${asset.sha256 ? `<code class="upd-hash">${escapeText(asset.sha256)}</code>` : ""}</li>`,
        )
        .join("")}</ul></div>`
    : `<div class="upd-files"><div class="upd-notes-title">${t("about.updateFiles")}</div><p class="upd-files-hint">${t("about.updateNoFiles")}</p></div>`;
  return `<div class="close-dialog-backdrop"><div class="close-dialog upd-dialog" role="dialog" aria-modal="true" aria-label="${t("about.updateDetail")}">
    <button class="upd-close" data-action="update-close" aria-label="${t("关闭")}">×</button>
    <span class="eyebrow">${t("about.updateDetail")}</span>
    <h2>${escapeText(release.tag)}</h2>
    <p class="upd-dialog-state ${newest ? "ok" : "old"}">${newest ? t("about.updateFound") : t("about.updateLatest")} · ${t("about.updateCurrent")} ${appVersion}</p>
    <p class="upd-dialog-date">${t("about.updatePublished")} ${formatReleaseDate(release.published_at)}</p>
    <div class="upd-notes-title">${t("about.updateNotes")}</div>
    <div class="upd-notes">${escapeText(notes)}</div>
    ${filesHtml}
    <div class="close-dialog-actions"><button class="outline" data-action="update-close">${t("关闭")}</button><a class="upd-link" href="${escapeText(release.html_url)}" target="_blank" rel="noreferrer">${t("about.updateOpen")} ↗</a></div>
  </div></div>`;
}

let updateBusy = false;
async function refreshUpdates(): Promise<void> {
  if (updateBusy) return;
  // Only called from the explicit "check" button; never on page load.
  updateBusy = true;
  updateState = { ...updateState, loading: true, error: null };
  if (page === "about") render();
  try {
    const { releases, source } = await fetchReleases(updateSourcePref, getLang());
    updateState = { loading: false, error: null, releases, source, checkedAt: saveCachedReleases(releases, source) };
  } catch (error) {
    updateState = { loading: false, error: trError(error, t("about.updateFailed")), releases: updateState.releases, checkedAt: updateState.checkedAt, source: updateState.source };
  } finally {
    updateBusy = false;
    if (page === "about") render();
  }
}

const SETTINGS_TABS: { id: SettingsTab; label: () => string }[] = [
  { id: "general", label: () => t("tab.general") },
  { id: "privacy", label: () => t("tab.privacy") },
  { id: "backup", label: () => t("tab.backup") },
  { id: "workspace", label: () => t("tab.workspace") },
  { id: "plugins", label: () => t("tab.plugins") },
  { id: "experimental", label: () => t("tab.experimental") },
  { id: "debug", label: () => t("tab.debug") },
];

function settingsView(): string {
  const tab = SETTINGS_TABS.find((item) => item.id === settingsTab) ?? SETTINGS_TABS[0];
  return `<section class="card settings-card">
    <span class="eyebrow">${t('settings.eyebrow')}</span><h2>${tab.label()}</h2>
    ${settingsTab === 'privacy' ? privacySettingsHtml() : settingsTab === 'backup' ? backupSettingsHtml() : settingsTab === 'workspace' ? workspaceSettingsHtml() : settingsTab === 'plugins' ? pluginsPageHtml() : settingsTab === 'experimental' ? experimentalSettingsHtml() : settingsTab === 'debug' ? debugSettingsHtml() : generalSettingsHtml()}
  </section>${uaDialogOpen ? userArchiveDialogHtml() : ''}`;
}

function generalSettingsHtml(): string {
  const used = storageInfo ? formatBytes(storageInfo.used) : t("读取中…");
  const quota = storageInfo ? formatBytes(storageInfo.quota) : t("读取中…");
  const quotaMib = storageInfo ? Math.round(storageInfo.quota / (1024 * 1024)) : "";
  const langs = (Object.keys(LANG_LABEL) as Lang[])
    .map(
      (id) =>
        `<option value="${id}" ${getLang() === id ? "selected" : ""}>${LANG_LABEL[id]}</option>`,
    )
    .join("");
  return `<p>${t("general.open")}</p>
    <div class="probe-box"><h3>${t("settings.language")}</h3>
      <label for="app-language">${t("settings.language")}</label>
      <div class="probe-row"><select id="app-language">${langs}</select></div>
      <small>${t("settings.languageHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("settings.appearance")}</h3>
      <label for="theme-palette">${t("settings.themePalette")}</label>
      <div class="probe-row"><select id="theme-palette">
        <option value="classic" ${getPalette() === "classic" ? "selected" : ""}>${t("settings.themeClassic")}</option>
        <option value="blush" ${getPalette() === "blush" ? "selected" : ""}>${t("settings.themeBlush")}</option>
      </select></div>
      <label for="theme-mode">${t("settings.themeMode")}</label>
      <div class="probe-row"><select id="theme-mode">
        <option value="system" ${getAppearance() === "system" ? "selected" : ""}>${t("settings.modeSystem")}</option>
        <option value="light" ${getAppearance() === "light" ? "selected" : ""}>${t("settings.modeLight")}</option>
        <option value="dark" ${getAppearance() === "dark" ? "selected" : ""}>${t("settings.modeDark")}</option>
      </select></div>
      <small>${t("settings.appearanceHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("settings.chatDisplay")}</h3>
      <p><label><input id="chat-show-seconds" type="checkbox" ${getShowSeconds() ? "checked" : ""}> ${t("settings.showSeconds")}</label></p>
      <small>${t("settings.showSecondsHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("general.shake")}</h3>
      <p><label><input id="shake-receive" type="checkbox" ${shakeReceive ? "checked" : ""}> ${t("general.shakeReceive")}</label></p>
      <small>${t("general.shakeHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("settings.capture")}</h3>
      <p><label><input id="capture-hide-main" type="checkbox" ${captureHideMain ? "checked" : ""}> ${t("settings.captureHideMain")}</label></p>
      <small>${t("settings.captureHideMainHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("general.storage")}</h3>
      <p>${t("general.storageUsed")} <strong id="storage-used">${used}</strong>，${t("general.quotaLimit")} <strong id="storage-quota">${quota}</strong>。</p>
      <label for="storage-quota-mib">${t("general.quotaLabel")}</label>
      <div class="probe-row"><input id="storage-quota-mib" type="number" min="256" max="65536" value="${quotaMib}" ${storageBusy ? "disabled" : ""}><button class="outline" data-action="save-storage-quota" ${storageBusy ? "disabled" : ""}>${t("general.saveQuota")}</button></div>
      <p id="storage-notice" role="status">${storageNotice}</p>
      <small>${t("general.storageHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("general.port")}</h3>
      <p>${t("general.portCurrent")} <strong>${networkSettings.default_port}</strong>，${t("general.portDesc")}</p>
      <label for="listen-port">${t("general.portLabel")}</label>
      <div class="probe-row"><input id="listen-port" type="number" min="1024" max="65535" value="${networkSettings.default_port}"><button class="outline" data-action="save-listen-port">${t("general.savePort")}</button></div>
      <p id="network-notice" role="status">${networkNotice}</p>
      <small>${t("general.portHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("general.notice")}</h3>
      <p>${t("general.noticeCurrent")}：<strong>${noticeSettings.mode === "popup" ? t("general.noticePopup") : noticeSettings.mode === "tray" ? t("general.noticeTray") : t("general.noticeOff")}</strong></p>
      <label for="notice-mode">${t("general.noticeWhen")}</label>
      <select id="notice-mode">
        <option value="popup" ${noticeSettings.mode === "popup" ? "selected" : ""}>${t("general.noticePopup")}</option>
        <option value="tray" ${noticeSettings.mode === "tray" ? "selected" : ""}>${t("general.noticeTray")}</option>
        <option value="off" ${noticeSettings.mode === "off" ? "selected" : ""}>${t("general.noticeOff")}</option>
      </select>
      <p><label><input id="notice-raise" type="checkbox" ${noticeSettings.raise_window ? 'checked' : ''}> ${t('general.noticeRaise')}</label></p>
      <p><label><input id="notice-preview" type="checkbox" ${noticeSettings.preview ? 'checked' : ''}> ${t('general.noticePreview')}</label></p>
      <label for="notice-dm-alert">${t('general.noticeDmLabel')}</label>
      <div class="probe-row"><select id="notice-dm-alert">
        <option value="standard" ${noticeSettings.dm_alert === 'standard' ? 'selected' : ''}>${t('general.noticeDmStandard')}</option>
        <option value="raise" ${noticeSettings.dm_alert === 'raise' ? 'selected' : ''}>${t('general.noticeDmRaise')}</option>
      </select></div>
      <small>${t('general.noticeDmHint')}</small>
      <p><label><input id="notice-invite" type="checkbox" ${noticeSettings.invite_notice ? 'checked' : ''}> ${t('general.noticeInvite')}</label></p>
      <small>${t('general.noticeInviteHint')}</small>
      <div class="probe-row"><button class="outline" data-action="save-notice-settings">${t('general.saveNotice')}</button></div>
      <p id="notice-settings-status" role="status">${noticeNotice}</p>
      <small>${t("浮窗只在本机显示，不上传任何内容；应用锁生效时浮窗不显示消息摘要。")}</small>
    </div>
    <p>${t("本机身份指纹（SHA-256）：")}<br><code class="fingerprint">${fingerprint}</code></p>
    <div class="probe-box"><h3>${t("close.section")}</h3>
      <p>${t("close.current")}：<strong>${CLOSE_ACTION_LABEL[windowSettings.close_action]()}</strong></p>
      <label for="close-action">${t("close.whenClick")}</label>
      <select id="close-action">
        <option value="ask" ${windowSettings.close_action === "ask" ? "selected" : ""}>${t("close.optAsk")}</option>
        <option value="tray" ${windowSettings.close_action === "tray" ? "selected" : ""}>${t("close.optTray")}</option>
        <option value="quit" ${windowSettings.close_action === "quit" ? "selected" : ""}>${t("close.optQuit")}</option>
      </select>
      <div class="probe-row"><button class="outline" data-action="save-close-action">${t("close.save")}</button></div>
      <p id="close-action-notice" role="status">${closeActionNotice}</p>
      <small>${t("close.hint")}</small>
    </div>
    <button data-page="about" class="outline">${t("about.aboutQbird")}</button>`;
}

type ExportTarget = { kind: string; target: string; name: string };
let exportTargets: ExportTarget[] = [];
let exportTargetsLoaded = false;
let exportTargetsLoading = false;
const exportSelected = new Set<string>();
let exportIncludeText = true;
let exportIncludeImages = true;
let exportIncludeFiles = true;
let exportBusy = false;
let exportWizardOpen = false;

function exportKey(item: ExportTarget): string {
  return `${item.kind}|${item.target}`;
}

async function loadExportTargets(): Promise<void> {
  if (!isTauri() || exportTargetsLoaded || exportTargetsLoading) return;
  exportTargetsLoading = true;
  try {
    exportTargets = await invoke<ExportTarget[]>("v1_list_export_targets");
    exportTargetsLoaded = true;
  } catch (error) {
    exportTargets = [];
    workspace.notify(displayError(error));
  } finally {
    exportTargetsLoading = false;
  }
  if ((page === "settings" && settingsTab === "backup") || page === "messages") render();
}

/// Runs the export wizard: one .qchat file per selected conversation in the
/// chosen directory, encrypted with the archive password.
async function runExportWizard(): Promise<void> {
  if (!isTauri() || exportBusy) return;
  const password = app.querySelector<HTMLInputElement>("#chat-archive-password")?.value ?? "";
  if (password.length < 8) {
    chatArchiveNotice = t("聊天记录密码至少 8 个字符");
    render();
    return;
  }
  if (!exportSelected.size) {
    chatArchiveNotice = t("请先选择要导出的会话");
    render();
    return;
  }
  if (!exportIncludeText && !exportIncludeImages && !exportIncludeFiles) {
    chatArchiveNotice = t("至少选择一种导出内容");
    render();
    return;
  }
  const picked = await openFileDialog({
    multiple: false,
    directory: true,
    title: t("选择导出目录"),
  }).catch(() => null);
  if (!picked || typeof picked !== "string") return;
  const selections = exportTargets
    .filter((item) => exportSelected.has(exportKey(item)))
    .map((item) => ({ kind: item.kind, target: item.target }));
  exportBusy = true;
  chatArchiveNotice = t("正在导出…");
  render();
  try {
    const report = await invoke<{ exported: number; skipped: string[]; dir: string }>(
      "v1_export_chat_archives",
      {
        selections,
        password,
        dir: picked,
        includeText: exportIncludeText,
        includeImages: exportIncludeImages,
        includeFiles: exportIncludeFiles,
      },
    );
    chatArchiveNotice = report.skipped.length
      ? t("archive.exportedWithSkipped", { exported: report.exported, dir: report.dir, failed: report.skipped.length, list: report.skipped.join(t("；")) })
      : t("archive.exportedTo", { n: report.exported, dir: report.dir });
  } catch (error) {
    chatArchiveNotice = displayError(error);
  } finally {
    exportBusy = false;
    if (page === "settings") render();
  }
}

function backupSettingsHtml(): string {
  const backupOwner = backupInfo?.exporter ? ` · ${t("archive.boundTo", { id: shortId(backupInfo.exporter) })}` : "";
  const backupSummary = backupInfo
    ? t("pr.verifiedBackup", {
        n: backupInfo.message_count,
        time: new Date(backupInfo.created_at * 1000).toLocaleString(),
        chat: backupInfo.include_chat ? t("pr.withChat") : t("pr.noChat"),
      }) + backupOwner
    : t("pr.noBackupYet");
  const targetRows = exportTargets
    .map((item) => {
      const key = exportKey(item);
      const checked = exportSelected.has(key) ? "checked" : "";
      const kindLabel =
        item.kind === "self" ? t("自聊") : item.kind === "direct" ? t("单聊") : t("群聊");
      return `<label class="export-target"><input type="checkbox" data-export-target="${escapeText(key)}" ${checked}> <span>${escapeText(item.name)}</span><small>${kindLabel}</small></label>`;
    })
    .join("");
  return `<div class="backup-center-intro">
      <p>${t("backupCenter.intro")}</p>
      <p class="hint">${t("backupCenter.introHint")}</p>
    </div>
    <div class="backup-section-title">${t("backupCenter.sectionMigration")}</div>
    ${userArchiveSettingsHtml()}
    <div class="backup-section-title">${t("backupCenter.sectionChat")}</div>
    <div class="probe-box"><h3>${t("pr.backup")}</h3>
      <p>${t("pr.backupIntro")}${backupSummary}</p>
      <p class="hint">${t("archive.qbirdIdentityHint")}</p>
      <label for="backup-password">${t("pr.backupPassword")}</label>
      <input id="backup-password" type="password" maxlength="256" autocomplete="new-password" value="${backupPassword.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}">
      <p><label><input id="backup-include-chat" type="checkbox" checked> ${t("pr.includeChat")}</label></p>
      <div class="probe-row"><button class="outline" data-action="backup-export" ${backupBusy ? "disabled" : ""}>${t("pr.exportBackup")}</button><button class="outline" data-action="backup-choose" ${backupBusy ? "disabled" : ""}>${t("pr.chooseBackup")}</button><button class="outline" data-action="backup-inspect" ${backupBusy || !backupPath ? "disabled" : ""}>${t("pr.inspect")}</button></div>
      <p id="backup-path">${backupPath ? t("pr.currentFile", { path: backupPath }) : t("pr.mergeNote")}</p>
      <div class="probe-row"><button class="outline" data-action="backup-restore-merge" ${backupBusy || !backupPath ? "disabled" : ""}>${t("pr.merge")}</button><button class="outline danger" data-action="backup-restore-overwrite" ${backupBusy || !backupPath ? "disabled" : ""}>${t("pr.overwrite")}</button></div>
      <p id="backup-notice" role="status">${backupNotice}</p>
      <small>${t('pr.backupHint')}</small>
      <p class="hint">${t('pr.noIdentityNotice')}</p>
    </div>
    <div class="probe-box"><h3>${t("导出会话")}</h3>
      <p>${t("按联系人（单聊/群聊/自聊）选择会话，导出全部聊天记录；每个会话分别生成加密的 .qchat 文件。")}</p>
      <p class="hint">${t("archive.chatIdentityHint")}</p>
      <label for="chat-archive-password">${t("pr.archivePassword")}</label>
      <input id="chat-archive-password" type="password" maxlength="256" autocomplete="new-password">
      <div class="probe-row">
        <button class="outline" data-action="toggle-export-wizard">${exportWizardOpen ? t("收起会话列表") : t("选择要导出的会话…")}</button>
      </div>
      ${
        exportWizardOpen
          ? `<div class="export-wizard">
        <div class="export-targets">${exportTargetsLoaded ? targetRows || `<p>${t("暂无可导出的会话")}</p>` : t("读取中…")}</div>
        <label class="export-target"><input type="checkbox" id="export-select-all"> ${t("全选")}</label>
        <div class="probe-row export-content-options">
          <label><input type="checkbox" id="export-include-text" ${exportIncludeText ? "checked" : ""}> ${t("文字消息")}</label>
          <label><input type="checkbox" id="export-include-images" ${exportIncludeImages ? "checked" : ""}> ${t("图片")}</label>
          <label><input type="checkbox" id="export-include-files" ${exportIncludeFiles ? "checked" : ""}> ${t("其他文件")}</label>
        </div>
        <div class="probe-row"><button class="outline" data-action="export-chat-archives" ${exportBusy ? "disabled" : ""}>${t("导出所选会话")}</button></div>
      </div>`
          : ""
      }
      <p id="chat-archive-notice" role="status">${chatArchiveNotice}</p>
      <small>${t("聊天记录密码至少 8 个字符")}</small>
    </div>
    <div class="probe-box"><h3>${t("导入聊天记录")}</h3>
      <p>${t("pr.archiveIntro")}</p>
      <p class="hint">${t("archive.chatImportHint")}</p>
      <label for="chat-archive-import-password">${t("请输入导出时使用的密码")}</label>
      <input id="chat-archive-import-password" type="password" maxlength="256" autocomplete="off">
      <div class="probe-row"><button class="outline" data-action="import-chat-archive" ${chatArchiveBusy ? "disabled" : ""}>${t("pr.importArchive")}</button></div>
      <p id="chat-archive-import-notice" role="status">${chatArchiveNotice}</p>
      <small>${t('pr.archiveHint')}</small>
    </div>
    <div class="backup-section-title">${t("backupCenter.sectionOthers")}</div>
    <div class="probe-box"><h3>${t("backupCenter.othersTitle")}</h3>
      <p>${t("backupCenter.othersHint")}</p>
    </div>`;
}

function privacySettingsHtml(): string {
  const idle = lockState.idle_minutes
    ? t("pr.idleMinutes", { n: lockState.idle_minutes })
    : t("pr.off");
  const remembered = fileAccept.remembered.length
    ? t("pr.remembered", { n: fileAccept.remembered.length })
    : t("pr.noneRemembered");
  const backupOwner = backupInfo?.exporter ? ` · ${t("archive.boundTo", { id: shortId(backupInfo.exporter) })}` : "";
  const backupSummary = backupInfo
    ? t("pr.verifiedBackup", {
        n: backupInfo.message_count,
        time: new Date(backupInfo.created_at * 1000).toLocaleString(),
        chat: backupInfo.include_chat ? t("pr.withChat") : t("pr.noChat"),
      }) + backupOwner
    : t("pr.noBackupYet");
  return `<div class="probe-box"><h3>${t("pr.requests")}</h3>
      <p>${t("pr.currentPolicy")}：<strong>${contactRequestMode === "auto" ? t("pr.autoAccept") : t("pr.needConfirm")}</strong>；${t("pr.lanVisibility")}：<strong>${lanVisible ? t("pr.visible") : t("pr.hidden")}</strong>。</p>
      <select id="contact-request-mode">
        <option value="ask" ${contactRequestMode === "ask" ? "selected" : ""}>${t("pr.optAsk")}</option>
        <option value="auto" ${contactRequestMode === "auto" ? "selected" : ""}>${t("pr.optAuto")}</option>
      </select>
      <p><label><input id="lan-visible" type="checkbox" ${lanVisible ? "checked" : ""}> ${t("pr.lanVisible")}</label></p>
      <div class="probe-row"><button class="outline" data-action="save-contact-privacy">${t("pr.save")}</button></div>
      <p id="contact-privacy-status" role="status">${privacyNotice}</p>
      <small>${t("pr.hint")}</small>
    </div>
    <div class="probe-box"><h3>${t("pr.appLock")}</h3>
      <p>${t("pr.appLockState")}：<strong>${lockState.has_password ? t("pr.hasPassword") : t("pr.noPassword")}</strong>；${t("pr.idleAuto")}：${idle}。</p>
      <label for="lock-current">${t("pr.currentPassword")}${lockState.has_password ? "" : t("pr.noPasswordYet")}</label>
      <input id="lock-current" type="password" maxlength="128" autocomplete="current-password">
      <label for="lock-new">${t("pr.newPassword")}</label>
      <input id="lock-new" type="password" maxlength="128" autocomplete="new-password">
      <div class="probe-row"><button class="outline" data-action="save-lock-password" ${lockBusy ? "disabled" : ""}>${t("pr.saveLockPassword")}</button></div>
      <label for="lock-idle">${t("pr.idleLabel")}</label>
      <div class="probe-row"><input id="lock-idle" type="number" min="0" max="240" value="${lockState.idle_minutes}" ${lockBusy ? "disabled" : ""}><button class="outline" data-action="save-lock-idle" ${lockBusy ? "disabled" : ""}>${t("pr.saveIdle")}</button></div>
      <p id="lock-notice" role="status">${lockNotice}</p>
      <small>${t("pr.lockHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("pr.fileRecv")}</h3>
      <p>${t("pr.currentPolicy")}：<strong>${ACCEPT_MODE_LABEL[fileAccept.mode]()}</strong>；${remembered}。</p>
      <label for="file-accept-mode">${t("pr.acceptModeLabel")}</label>
      <select id="file-accept-mode">
        <option value="always" ${fileAccept.mode === "always" ? "selected" : ""}>${t("pr.acceptAlways")}</option>
        <option value="remember" ${fileAccept.mode === "remember" ? "selected" : ""}>${t("pr.acceptRemember")}</option>
        <option value="auto" ${fileAccept.mode === "auto" ? "selected" : ""}>${t("pr.acceptAuto")}</option>
      </select>
      <div class="probe-row"><button class="outline" data-action="save-file-accept">${t("pr.saveAccept")}</button><button class="outline" data-action="forget-file-sources" ${fileAccept.remembered.length ? "" : "disabled"}>${t("pr.forget")}</button></div>
      <label>${t("pr.directDir")}</label>
      <p><code class="recv-dir">${escapeText(fileRecv.direct || t("side.reading"))}</code>${fileRecv.direct_custom ? t("pr.custom") : t("pr.default")}</p>
      <div class="probe-row"><button class="outline" data-action="choose-recv-direct">${t("pr.changeDirect")}</button><button class="outline" data-action="reset-recv-direct" ${fileRecv.direct_custom ? "" : "disabled"}>${t("ob.resetDefault")}</button></div>
      <label>${t("pr.groupDir")}</label>
      <p><code class="recv-dir">${escapeText(fileRecv.group || t("side.reading"))}</code>${fileRecv.group_custom ? t("pr.custom") : t("pr.default")}</p>
      <div class="probe-row"><button class="outline" data-action="choose-recv-group">${t("pr.changeGroup")}</button><button class="outline" data-action="reset-recv-group" ${fileRecv.group_custom ? "" : "disabled"}>${t("ob.resetDefault")}</button></div>
      <div class="recv-layout">
        <h4>${t("pr.layoutTitle")}</h4>
        <label for="recv-layout-direct">${t("pr.layoutDirect")}</label>
        <div class="recv-layout-row">
          <input id="recv-layout-direct" class="recv-layout-input" type="text" value="${escapeText(layoutDraftDirect ?? fileRecv.direct_layout)}" placeholder="${t("pr.layoutPlaceholder")}">
          ${layoutVarChips("recv-layout-direct")}
        </div>
        <label for="recv-layout-group">${t("pr.layoutGroup")}</label>
        <div class="recv-layout-row">
          <input id="recv-layout-group" class="recv-layout-input" type="text" value="${escapeText(layoutDraftGroup ?? fileRecv.group_layout)}" placeholder="${t("pr.layoutPlaceholder")}">
          ${layoutVarChips("recv-layout-group")}
        </div>
        <p class="recv-layout-preview-title">${t("pr.layoutPreview")}</p>
        <div class="recv-layout-preview" id="recv-layout-preview">
          <code>${escapeText(layoutPreviewDirect || t("pr.layoutPreviewPending"))}</code>
          <code>${escapeText(layoutPreviewGroup || t("pr.layoutPreviewPending"))}</code>
        </div>
        <div class="probe-row">
          <button class="outline" data-action="save-recv-layout">${t("pr.saveLayout")}</button>
          <button class="outline" data-action="reset-recv-layout">${t("pr.resetLayout")}</button>
        </div>
        <small>${t("pr.layoutHint")}</small>
      </div>
      <p id="file-accept-notice" role="status">${fileAcceptNotice}</p>
      <small>${t("pr.recvHint")}</small>
    </div>
`;
}

function workspaceSettingsHtml(): string {
  return `<div class="probe-box"><h3>${t("ws.input")}</h3>
      <label for="send-shortcut">${t("ws.sendMethod")}</label>
      <select id="send-shortcut">
        <option value="enter" ${composer.send_shortcut === "enter" ? "selected" : ""}>${t("ws.enterSend")}</option>
        <option value="ctrl+enter" ${composer.send_shortcut === "ctrl+enter" ? "selected" : ""}>${t("ws.ctrlEnterSend")}</option>
      </select>
      <label for="composer-rows">${t("ws.rowsLabel")}</label>
      <div class="probe-row"><input id="composer-rows" type="number" min="2" max="12" value="${composer.rows}"><button class="outline" data-action="save-composer">${t("ws.saveComposer")}</button></div>
      <p id="composer-notice" role="status">${composerNotice}</p>
      <small>${t("ws.inputHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("ws.team")}</h3>
      <p>${t("ws.teamName")} ${team.name ? `<strong>${escapeText(team.name)}</strong>` : t("ws.unset")}；${t("ws.teamLogo")}：${team.has_logo ? t("ws.set") : t("ws.unsetShort")}。</p>
      <label for="team-name">${t("ws.teamNameLabel")}</label>
      <div class="probe-row"><input id="team-name" type="text" maxlength="64" value="${escapeText(team.name)}"><button class="outline" data-action="save-team-name">${t("ws.saveName")}</button></div>
      <div class="probe-row"><button class="outline" data-action="choose-team-logo">${t("ws.chooseLogo")}</button><button class="outline" data-action="clear-team-logo" ${team.has_logo ? "" : "disabled"}>${t("ws.removeLogo")}</button></div>
      <p id="team-notice" role="status">${teamNotice}</p>
      <small>${t("ws.teamHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("ws.rightPanel")}</h3>
      <p>${t("ws.imageMode")}：${imageOpenMode === "workspace" ? t("ws.inWorkspace") : t("ws.inLightbox")}；${t("ws.fileMode")}：${fileOpenMode === "system" ? t("ws.withSystem") : t("ws.inWorkspace")}。</p>
      <label for="image-open-mode">${t("ws.whenImage")}</label>
      <select id="image-open-mode">
        <option value="lightbox" ${imageOpenMode === "lightbox" ? "selected" : ""}>${t("ws.lightboxOpt")}</option>
        <option value="workspace" ${imageOpenMode === "workspace" ? "selected" : ""}>${t("ws.workspaceOpt")}</option>
      </select>
      <div class="probe-row"><button class="outline" data-action="save-image-open-mode">${t("ws.saveImageMode")}</button></div>
      <p id="image-open-notice" role="status">${imageOpenNotice}</p>
      <label for="file-open-mode">${t("ws.whenFile")}</label>
      <select id="file-open-mode">
        <option value="workspace" ${fileOpenMode === "workspace" ? "selected" : ""}>${t("ws.inWorkspace")}</option>
        <option value="system" ${fileOpenMode === "system" ? "selected" : ""}>${t("ws.withSystem")}</option>
      </select>
      <div class="probe-row"><button class="outline" data-action="save-file-open-mode">${t("ws.saveFileMode")}</button></div>
      <p id="file-open-notice" role="status">${fileOpenNotice}</p>
      <p>${t("ws.panelDesc")}</p>
      <small>${t("ws.panelHint")}</small>
    </div>
    <div class="probe-box"><h3>${t("ws.emoji")}</h3>
      <p>${t("ws.emojiDesc")}</p>
      <div id="workspace-stickers" class="ws-stickers">${workspaceStickersLoading ? t("读取中…") : t("正在加载表情收藏…")}</div>
      <div class="probe-row"><button class="outline" data-action="refresh-workspace-stickers">${t("刷新表情收藏")}</button><button class="outline" data-action="reveal-stickers-dir">${t("打开表情目录")}</button></div>
      <small>${t("ws.emojiHint")}</small>
    </div>
`;
}

function experimentalSettingsHtml(): string {
  return `<div class="probe-box"><h3>${t("exp.title")}</h3>
      <p><label><input id="experiment-group-file-quote" type="checkbox" ${experiments.group_file_quote ? "checked" : ""}> ${t("exp.groupQuote")}</label></p>
      <p>${t("exp.groupQuoteDesc")}</p>
      <p><label><input id="experiment-notes" type="checkbox" ${experiments.notes ? "checked" : ""}> ${t("exp.notesRail")}</label></p>
      <p><label><input id="experiment-tasks" type="checkbox" ${experiments.tasks ? "checked" : ""}> ${t("exp.tasksRail")}</label></p>
      <p>${t("exp.tasksDesc")}</p>
      <p><label><input id="experiment-moments" type="checkbox" ${experiments.moments ? "checked" : ""}> ${t("exp.momentsRail")}</label></p>
      <p>${t("exp.momentsDesc")}</p>
      <p><label><input id="experiment-qroost" type="checkbox" ${experiments.qroost ? "checked" : ""}> ${t("exp.qroostRail")}</label></p>
      <p>${t("exp.qroostDesc")}</p>
      <p><label for="experiment-panel-mode">${t("exp.panelMode")}</label></p>
      <p><select id="experiment-panel-mode">
        <option value="inline" ${panelMode === "inline" ? "selected" : ""}>${t("exp.panelMode.inline")}</option>
        <option value="window" ${panelMode === "window" ? "selected" : ""}>${t("exp.panelMode.window")}</option>
      </select></p>
      <p>${t("exp.panelModeDesc")}</p>
      <div class="probe-row exp-center-buttons">
        <button class="outline" data-action="open-notes-exp">${t("exp.notesOpen")}</button>
        <button class="outline" data-action="open-tasks-exp">${t("exp.tasksOpen")}</button>
        <button class="outline" data-action="open-moments-exp">${t("exp.momentsOpen")}</button>
        <button class="outline" data-action="open-qroost-exp">${t("exp.qroostOpen")}</button>
        <button class="outline" data-action="save-experiment">${t("exp.save")}</button>
      </div>
      <p id="experiment-notice" role="status">${experimentNotice}</p>
      <small>${t("exp.agentNote")}</small>
    </div>`;
}

/// The plugins tab is its own settings section; the renderer lives in
/// plugin_settings.ts so the layout can be unit tested without a DOM.
function pluginsPageHtml(): string {
  return pluginSettingsHtml({
    masterEnabled: pluginsMaster,
    plugins,
    notice: pluginNotice,
    view: pluginView,
    detail: pluginDetail,
    removePending: pluginRemovePending,
    safety: pluginInstallIntent,
  }, t);
}

function diagLine(label: string, value: string, tone: "ok" | "warn" | "muted" = "muted"): string {
  return `<div class="diag-row"><span class="diag-label">${escapeText(label)}</span><span class="diag-value ${tone}">${escapeText(value)}</span></div>`;
}

function diskText(disk: DiskSpace): string {
  if (disk.free_bytes === null || disk.total_bytes === null)
    return `${t("未获取")}${disk.error ? `${t("：")}${disk.error}` : ""}`;
  return `${t("可用")} ${formatBytes(disk.free_bytes)} / ${t("共")} ${formatBytes(disk.total_bytes)}`;
}

function networkReportHtml(): string {
  if (!networkReport)
    return `<p class="hint">${t("尚未检测。点击“重新检测”读取本机网络状态。")}</p>`;
  const report = networkReport;
  const service = report.service_running
    ? `${t("运行中 · 端口")} ${report.service_port ?? t("未知")}`
    : t("未启动");
  const chat = report.service_running
    ? report.chat_enabled
      ? t("已启用（可接收消息和文件）")
      : t("未启用（仅身份探测）")
    : t("不可用（服务未启动）");
  const portOk =
    report.default_port_available ||
    (report.service_running && report.service_port === report.default_port);
  const port = `${report.default_port} · ${report.default_port_available ? t("空闲") : portOk ? t("由本机监听占用") : t("被其他程序占用")}`;
  const discovery = report.discovery_started
    ? t("diag.candidates", { n: report.lan_candidates })
    : t("未启动");
  return `<div class="diag-grid">
      ${diagLine(t("平台 / 主机"), `${report.platform} · ${report.hostname}`)}
      ${diagLine(t("本机 IPv4"), report.local_ipv4.length ? report.local_ipv4.join("、") : t("未获取"), report.local_ipv4.length ? "ok" : "warn")}
      ${diagLine(t("监听服务"), service, report.service_running ? "ok" : "warn")}
      ${diagLine(t("聊天接收"), chat, report.chat_enabled ? "ok" : "warn")}
      ${diagLine(t("默认端口"), port, portOk ? "ok" : "warn")}
      ${diagLine(t("局域网发现"), discovery, report.lan_candidates > 0 ? "ok" : "muted")}
      ${diagLine(t("已确认联系人"), String(report.contacts))}
    </div>
    ${report.notes.length ? `<ul class="diag-notes">${report.notes.map((note) => `<li>${escapeText(note)}</li>`).join("")}</ul>` : `<p class="diag-ok">${t("未发现明显网络异常。")}</p>`}`;
}

function recvDirLine(label: string, dir: RecvDirReport): string {
  const suffix = dir.custom ? t("（自定义）") : t("（默认）");
  const usage = dir.exists ? formatBytes(dir.usage.bytes) : t("目录不存在");
  return diagLine(
    label,
    `${dir.path}${suffix} · ${usage} · ${diskText(dir.disk)}`,
    dir.exists ? "muted" : "warn",
  );
}

function spaceReportHtml(): string {
  if (!spaceReport)
    return `<p class="hint">${t("尚未检测。点击“重新检测空间”读取本地占用与磁盘余量。")}</p>`;
  const report = spaceReport;
  const percent =
    report.attachments_quota > 0
      ? Math.min(100, Math.round((report.attachments_bytes / report.attachments_quota) * 100))
      : 0;
  return `<div class="diag-grid">
      ${diagLine(t("应用数据目录"), `${report.data_dir}（${formatBytes(report.data_dir_usage.bytes)}）`)}
      ${diagLine(t("数据目录磁盘"), diskText(report.data_dir_disk))}
      ${diagLine(t("数据库文件"), formatBytes(report.database_bytes))}
      ${diagLine(t("附件占用"), `${formatBytes(report.attachments_bytes)} / ${formatBytes(report.attachments_quota)}（${percent}%）`)}
      <progress max="100" value="${percent}"></progress>
      ${recvDirLine(t("单聊接收目录"), report.direct)}
      ${recvDirLine(t("群聊接收目录"), report.group)}
    </div>
    ${report.notes.length ? `<ul class="diag-notes">${report.notes.map((note) => `<li>${escapeText(note)}</li>`).join("")}</ul>` : `<p class="diag-ok">${t("空间状态正常。")}</p>`}`;
}

let logText = "";
let logVisible = false;

function debugSettingsHtml(): string {
  return `<p>${t("用于排查“看不到同事、收不到消息或文件”的本机自检。检测只读取本机状态，不上传任何内容。")}</p>
    <div class="probe-box"><h3>${t("网络检测与修复")}</h3>
      <div class="probe-row">
        <button class="outline" data-action="debug-scan" ${diagnosticsLoading ? "disabled" : ""}>${t("重新检测")}</button>
        <button class="outline" data-action="debug-repair" data-mode="restart" ${repairBusy ? "disabled" : ""}>${t("重启聊天服务")}</button>
        <button class="outline" data-action="debug-repair" data-mode="rediscover" ${repairBusy ? "disabled" : ""}>${t("重建局域网发现")}</button>
        <button class="outline" data-action="debug-repair" data-mode="all" ${repairBusy ? "disabled" : ""}>${t("一键修复")}</button>
      </div>
      <p id="debug-network-notice" role="status">${escapeText(diagnosticsNotice)}</p>
      <div id="debug-network-report">${networkReportHtml()}</div>
      <small>${t("“重启聊天服务”会短暂断开监听后按原端口恢复，原端口不可用时改用默认端口；“重建局域网发现”只刷新广播浏览。两者都不会改动身份、联系人和聊天记录。")}</small>
    </div>
    <div class="probe-box"><h3>${t("日志")}</h3>
      <div class="probe-row">
        <button class="outline" data-action="debug-log-view">${t("查看最新日志")}</button>
        <button class="outline" data-action="debug-log-dir">${t("打开日志目录")}</button>
      </div>
      <pre id="debug-log-view" class="debug-log" hidden></pre>
      <small>${t("日志保存在本机数据目录的 logs 文件夹，仅用于排查问题；提交问题反馈时可附上日志，但请注意其中可能包含本机路径等信息。")}</small>
    </div>
    <div class="probe-box"><h3>${t("空间检测")}</h3>
      <div class="probe-row"><button class="outline" data-action="debug-space" ${diagnosticsLoading ? "disabled" : ""}>${t("重新检测空间")}</button></div>
      <div id="debug-space-report">${spaceReportHtml()}</div>
      <small>${t("统计为本地文件实际占用。自定义接收目录位于应用数据目录之外时不受存储配额限制，但同样受磁盘容量限制；空间不足通常是“对方发送失败”或“接收失败”的原因之一。")}</small>
    </div>`;
}

async function loadDebugData(): Promise<void> {
  const [network, space] = await Promise.all([
    invoke<NetworkReport>("v1_network_diagnostics"),
    invoke<SpaceReport>("v1_space_diagnostics"),
  ]);
  networkReport = network;
  spaceReport = space;
  try {
    logText = await invoke<string>("v1_read_logs");
  } catch {
    logText = "";
  }
}

async function refreshDebugReports(notice?: string): Promise<void> {
  if (!isTauri() || diagnosticsLoading) return;
  diagnosticsLoading = true;
  paintDebugReports();
  try {
    await loadDebugData();
    diagnosticsNotice = notice ?? "";
  } catch (error) {
    diagnosticsNotice = displayError(error);
  } finally {
    diagnosticsLoading = false;
    paintDebugReports();
  }
}

function paintDebugReports(): void {
  if (page !== "settings" || settingsTab !== "debug") return;
  const network = app.querySelector<HTMLElement>("#debug-network-report");
  if (network) network.innerHTML = networkReportHtml();
  const space = app.querySelector<HTMLElement>("#debug-space-report");
  if (space) space.innerHTML = spaceReportHtml();
  const notice = app.querySelector<HTMLElement>("#debug-network-notice");
  if (notice) notice.textContent = diagnosticsNotice;
  const logBox = app.querySelector<HTMLElement>("#debug-log-view");
  if (logBox) {
    logBox.hidden = !logVisible;
    logBox.textContent = logText || t("暂无日志。");
  }
}

async function runNetworkRepair(mode: "restart" | "rediscover" | "all"): Promise<void> {
  if (!isTauri() || repairBusy) return;
  repairBusy = true;
  diagnosticsNotice = t("正在执行修复…");
  paintDebugReports();
  try {
    const report = await invoke<RepairReport>("v1_network_repair", { action: mode });
    const summary = report.steps
      .map((step) => `${step.ok ? "✓" : "✗"} ${step.step}${t("：")}${step.detail}`)
      .join(t("；"));
    diagnosticsNotice = `${t("修复完成：")}${summary}`;
    try {
      await loadDebugData();
    } catch {
      diagnosticsNotice += t("；修复后重新检测失败，请手动重新检测。");
    }
  } catch (error) {
    diagnosticsNotice = `${t("修复失败：")}${displayError(error)}`;
  } finally {
    repairBusy = false;
    paintDebugReports();
  }
}

async function takeScreenshot(hideOverride?: boolean): Promise<void> {
  if (!isTauri()) return;
  if (!direct.peer && !groupChat.groupId) {
    groupChat.notify(t("请先打开一个单聊或群聊再截图。"));
    return;
  }
  try {
    // The split-button menu picks the mode explicitly; the plain button follows
    // the persisted setting.
    const hideMain = hideOverride ?? (await readCaptureHideMain());
    await invoke("v1_begin_capture", { hideMain });
  } catch (error) {
    groupChat.notify(displayError(error));
  }
}

/// The screenshot split-button dropdown is plain overlay UI: it toggles in
/// place instead of going through render(), and any click elsewhere closes it.
function closeScreenshotMenus(): void {
  for (const menu of document.querySelectorAll<HTMLElement>(".split-menu")) menu.hidden = true;
  for (const caret of document.querySelectorAll<HTMLButtonElement>('[data-action="toggle-screenshot-menu"]')) {
    caret.setAttribute("aria-expanded", "false");
  }
}

function toggleScreenshotMenu(caret: HTMLElement): void {
  const menu = caret.closest(".tool-btn-split")?.querySelector<HTMLElement>(".split-menu");
  if (!menu) return;
  const open = menu.hidden;
  closeScreenshotMenus();
  menu.hidden = !open;
  caret.setAttribute("aria-expanded", open ? "true" : "false");
}

/// Images pasted from the clipboard (for example a third-party screenshot tool)
/// are saved as a temp file and staged, exactly like a dropped file.
async function handleImagePaste(event: ClipboardEvent): Promise<void> {
  if (!isTauri()) return;
  const target = event.target as HTMLElement | null;
  if (!target?.closest(".chat-compose")) return;
  const items = Array.from(event.clipboardData?.items ?? []);
  const item = items.find((entry) => entry.kind === "file" && entry.type.startsWith("image/"));
  if (!item) return;
  const file = item.getAsFile();
  if (!file) return;
  event.preventDefault();
  const extension = file.type === "image/bmp" ? "bmp" : file.type === "image/png" ? "png" : "";
  if (!extension) {
    groupChat.notify(t("仅支持粘贴 PNG/BMP 图片；JPG 请先另存为文件再拖入。"));
    return;
  }
  try {
    const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
    if (!bytes.length || bytes.length > 16 * 1024 * 1024) {
      groupChat.notify(t("粘贴的图片过大（上限 16 MiB）"));
      return;
    }
    const path = await invoke<string>("v1_save_temp_image", { bytes, extension });
    if (direct.peer) await direct.stagePaths([path]);
    else if (groupChat.groupId) await groupChat.stagePaths([path]);
  } catch (error) {
    groupChat.notify(displayError(error));
  }
}

async function refreshFileAccept(): Promise<void> {
  if (!isTauri()) return;
  try {
    fileAccept = await invoke<FileAcceptSettings>("v1_file_accept_settings");
  } catch {
    fileAcceptNotice = t("status.fileAcceptReadErr");
  }
  try {
    fileRecv = await invoke<FileRecvSettings>("v1_file_recv_settings");
    void refreshLayoutPreview();
  } catch {
    fileAcceptNotice = t("status.recvDirReadErr");
  }
}

async function saveFileAccept(): Promise<void> {
  if (!isTauri()) return;
  const mode = app.querySelector<HTMLSelectElement>("#file-accept-mode")?.value ?? "always";
  try {
    fileAccept = await invoke<FileAcceptSettings>("v1_set_file_accept_policy", { mode });
    fileAcceptNotice = `${t("pr.acceptSaved")}${ACCEPT_MODE_LABEL[fileAccept.mode]()}。`;
  } catch (error) {
    fileAcceptNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function forgetFileSources(): Promise<void> {
  if (!isTauri()) return;
  try {
    fileAccept = await invoke<FileAcceptSettings>("v1_forget_file_sources");
    fileAcceptNotice = t("status.forgotSources");
  } catch (error) {
    fileAcceptNotice = displayError(error);
  }
  if (page === "settings") render();
}

function layoutVarChips(target: string): string {
  return `<span class="recv-layout-vars">${["name", "group", "sender", "date"]
    .map(
      (name) =>
        `<button type="button" class="recv-layout-chip" data-action="insert-layout-var" data-target="${target}" data-var="{${name}}">{${name}}</button>`,
    )
    .join("")}</span>`;
}

/** Mirror of the backend rules so the settings page can explain rejections in
 * the active language before the template reaches Rust. */
function validateLayoutTemplate(template: string): string | null {
  if (template.length > 200) return t("pr.layoutErrTooLong");
  if (/[\u0000-\u001f]/.test(template)) return t("pr.layoutErrControl");
  for (const match of template.matchAll(/\{([^{}]*)\}/g)) {
    if (!["name", "group", "sender", "date"].includes(match[1])) return t("pr.layoutErrUnknownVar");
  }
  if (/[{}]/.test(template.replace(/\{[^{}]*\}/g, ""))) return t("pr.layoutErrBraces");
  const depth = template.split(/[/\\]/).filter((part) => part.trim().length > 0).length;
  if (depth > 4) return t("pr.layoutErrDepth");
  return null;
}

function scheduleLayoutPreview(): void {
  if (layoutPreviewTimer !== null) clearTimeout(layoutPreviewTimer);
  layoutPreviewTimer = setTimeout(() => {
    layoutPreviewTimer = null;
    void refreshLayoutPreview();
  }, 200);
}

async function refreshLayoutPreview(): Promise<void> {
  if (!isTauri()) return;
  try {
    const preview = await invoke<RecvLayoutPreview>("v1_recv_layout_preview", {
      direct: layoutDraftDirect ?? fileRecv.direct_layout,
      group: layoutDraftGroup ?? fileRecv.group_layout,
      nameLabel: t("pr.layoutSampleName"),
      groupLabel: t("pr.layoutSampleGroup"),
      senderLabel: t("pr.layoutSampleSender"),
    });
    layoutPreviewDirect = preview.direct;
    layoutPreviewGroup = preview.group;
  } catch {
    return;
  }
  const rows = app.querySelectorAll<HTMLElement>("#recv-layout-preview code");
  if (rows[0]) rows[0].textContent = layoutPreviewDirect;
  if (rows[1]) rows[1].textContent = layoutPreviewGroup;
}

function insertLayoutVar(target: HTMLElement): void {
  const input = app.querySelector<HTMLInputElement>(`#${target.dataset.target ?? ""}`);
  const variable = target.dataset.var ?? "";
  if (!input || !variable) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.value = input.value.slice(0, start) + variable + input.value.slice(end);
  const caret = start + variable.length;
  input.setSelectionRange(caret, caret);
  input.focus();
  if (input.id === "recv-layout-direct") layoutDraftDirect = input.value;
  else layoutDraftGroup = input.value;
  scheduleLayoutPreview();
}

async function saveRecvLayout(): Promise<void> {
  if (!isTauri()) return;
  const direct = (layoutDraftDirect ?? fileRecv.direct_layout).trim();
  const group = (layoutDraftGroup ?? fileRecv.group_layout).trim();
  const invalid = validateLayoutTemplate(direct) ?? validateLayoutTemplate(group);
  if (invalid) {
    fileAcceptNotice = invalid;
    if (page === "settings") render();
    return;
  }
  try {
    fileRecv = await invoke<FileRecvSettings>("v1_set_file_recv_layout", { kind: "direct", template: direct });
    fileRecv = await invoke<FileRecvSettings>("v1_set_file_recv_layout", { kind: "group", template: group });
    layoutDraftDirect = null;
    layoutDraftGroup = null;
    fileAcceptNotice = t("pr.layoutSaved");
  } catch (error) {
    fileAcceptNotice = displayError(error);
  }
  void refreshLayoutPreview();
  if (page === "settings") render();
}

async function resetRecvLayout(): Promise<void> {
  if (!isTauri()) return;
  try {
    fileRecv = await invoke<FileRecvSettings>("v1_set_file_recv_layout", { kind: "direct", template: null });
    fileRecv = await invoke<FileRecvSettings>("v1_set_file_recv_layout", { kind: "group", template: null });
    layoutDraftDirect = null;
    layoutDraftGroup = null;
    fileAcceptNotice = t("pr.layoutReset");
  } catch (error) {
    fileAcceptNotice = displayError(error);
  }
  void refreshLayoutPreview();
  if (page === "settings") render();
}

async function chooseRecvDir(kind: "direct" | "group"): Promise<void> {
  if (!isTauri()) return;
  try {
    const picked = await openFileDialog({
      directory: true,
      multiple: false,
      title: kind === "direct" ? t("选择单聊文件接收目录") : t("选择群聊文件接收目录"),
    });
    if (typeof picked !== "string") return;
    fileRecv = await invoke<FileRecvSettings>("v1_set_file_recv_dir", { kind, path: picked });
    fileAcceptNotice = t("status.recvDirUpdated", {
      kind: kind === "direct" ? t("status.kindDirect") : t("status.kindGroup"),
    });
  } catch (error) {
    fileAcceptNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function resetRecvDir(kind: "direct" | "group"): Promise<void> {
  if (!isTauri()) return;
  try {
    fileRecv = await invoke<FileRecvSettings>("v1_set_file_recv_dir", { kind, path: null });
    fileAcceptNotice = t("status.recvDirReset", {
      kind: kind === "direct" ? t("status.kindDirect") : t("status.kindGroup"),
    });
  } catch (error) {
    fileAcceptNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function refreshExperiments(): Promise<void> {
  if (!isTauri()) return;
  try {
    experiments = await invoke<ExperimentSettings>("v1_experiment_settings");
    setNotesExperimentEnabled(experiments.notes);
    setMomentsExperimentEnabled(experiments.moments);
    setQroostExperimentEnabled(experiments.qroost);
    const mode = await invoke<string | null>("v1_ui_pref", { key: "ui_panel_mode" });
    panelMode = mode === "inline" ? "inline" : "window";
  } catch {
    experimentNotice = t("status.expReadErr");
  }
}

async function saveExperiments(): Promise<void> {
  if (!isTauri()) return;
  const enabled =
    app.querySelector<HTMLInputElement>("#experiment-group-file-quote")?.checked ?? false;
  const notesEnabled =
    app.querySelector<HTMLInputElement>("#experiment-notes")?.checked ?? experiments.notes;
  const tasksEnabled =
    app.querySelector<HTMLInputElement>("#experiment-tasks")?.checked ?? experiments.tasks;
  const momentsEnabled =
    app.querySelector<HTMLInputElement>("#experiment-moments")?.checked ?? experiments.moments;
  const qroostEnabled =
    app.querySelector<HTMLInputElement>("#experiment-qroost")?.checked ?? experiments.qroost;
  const modeSel = app.querySelector<HTMLSelectElement>("#experiment-panel-mode")?.value;
  try {
    experiments = await invoke<ExperimentSettings>("v1_set_experiment_settings", {
      groupFileQuote: enabled,
      notes: notesEnabled,
      tasks: tasksEnabled,
      moments: momentsEnabled,
      qroost: qroostEnabled,
    });
    setNotesExperimentEnabled(experiments.notes);
    setMomentsExperimentEnabled(experiments.moments);
    setQroostExperimentEnabled(experiments.qroost);
    panelMode = modeSel === "inline" ? "inline" : "window";
    await invoke("v1_set_ui_pref", { key: "ui_panel_mode", value: panelMode });
    experimentNotice = t("status.expSaved");
  } catch (error) {
    experimentNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function refreshStorage(): Promise<void> {
  if (!isTauri()) return;
  try {
    const usage = await invoke<StorageUsage>("v1_storage_usage");
    storageInfo = usage;
    if (page === "settings") {
      const used = app.querySelector<HTMLElement>("#storage-used");
      const quota = app.querySelector<HTMLElement>("#storage-quota");
      const input = app.querySelector<HTMLInputElement>("#storage-quota-mib");
      if (used) used.textContent = formatBytes(usage.used);
      if (quota) quota.textContent = formatBytes(usage.quota);
      if (input && document.activeElement !== input)
        input.value = String(Math.round(usage.quota / (1024 * 1024)));
    }
  } catch {
    if (page === "settings") storageNotice = t("status.storageReadErr");
  }
}

async function saveQuota(): Promise<void> {
  const input = app.querySelector<HTMLInputElement>("#storage-quota-mib");
  const notice = app.querySelector<HTMLElement>("#storage-notice");
  if (!isTauri() || !input || storageBusy) return;
  const mib = Number(input.value);
  if (!Number.isInteger(mib) || mib < 256 || mib > 65536) {
    if (notice) notice.textContent = t("请输入 256–65536 之间的整数（MiB）");
    return;
  }
  storageBusy = true;
  if (notice) notice.textContent = t("正在保存…");
  try {
    storageInfo = await invoke<StorageUsage>("v1_set_storage_quota", { bytes: mib * 1024 * 1024 });
    storageNotice = t("status.quotaSavedMsg");
  } catch (error) {
    storageNotice = trError(error, t("无法保存配额"));
  } finally {
    storageBusy = false;
    if (page === "settings") {
      render();
    }
  }
}

async function importChatArchive(): Promise<void> {
  if (!isTauri() || chatArchiveBusy) return;
  const password =
    app.querySelector<HTMLInputElement>("#chat-archive-import-password")?.value ?? "";
  if (password.length < 8) {
    chatArchiveNotice = t("请输入导出时使用的密码");
    render();
    return;
  }
  const picked = await openFileDialog({
    multiple: false,
    filters: [{ name: t("Qbird 聊天记录"), extensions: ["qchat"] }],
  }).catch(() => null);
  if (!picked || typeof picked !== "string") return;
  chatArchiveBusy = true;
  chatArchiveNotice = t("正在导入…");
  render();
  try {
    const report = await invoke<{
      kind: string;
      name: string;
      inserted: number;
      skipped: number;
      conflicts: number;
      restored_attachments: number;
    }>("v1_import_chat_archive", { password, path: picked });
    chatArchiveNotice = report.conflicts
      ? t("archive.importedConflicts", { name: report.name, inserted: report.inserted, skipped: report.skipped, restored: report.restored_attachments, conflicts: report.conflicts })
      : t("archive.imported", { name: report.name, inserted: report.inserted, skipped: report.skipped, restored: report.restored_attachments });
    if (groupChat.groupId) void groupChat.load(false, true);
    if (direct.peer) void direct.load(false, true);
  } catch (error) {
    chatArchiveNotice = displayError(error);
  } finally {
    chatArchiveBusy = false;
    if (page === "settings") render();
  }
}

async function exportBackup(): Promise<void> {
  if (!isTauri() || backupBusy) return;
  if (backupPassword.length < 8) {
    backupNotice = t("status.backupPwShort");
    if (page === "settings") render();
    return;
  }
  const includeChat = app.querySelector<HTMLInputElement>("#backup-include-chat")?.checked ?? true;
  const date = new Date();
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  const target = await saveFileDialog({
    title: t("导出 Qbird 备份"),
    defaultPath: `qbird-backup-${stamp}.qbird`,
    filters: [{ name: t("Qbird 备份"), extensions: ["qbird"] }],
  }).catch(() => null);
  if (!target) return;
  backupBusy = true;
  backupNotice = t("status.backupGenerating");
  try {
    const info = await invoke<BackupInfo>("v1_create_backup", {
      password: backupPassword,
      path: target,
      includeChat,
    });
    backupInfo = info;
    backupPath = target;
    backupNotice = t("status.backupGenerated", {
      n: info.message_count,
      id: shortId(info.exporter || fingerprint),
    });
  } catch (error) {
    backupNotice = trError(error, t("status.backupExportErr"));
  } finally {
    backupBusy = false;
    if (page === "settings") render();
  }
}

async function chooseBackup(): Promise<void> {
  if (!isTauri() || backupBusy) return;
  const selected = await openFileDialog({
    title: t("选择 Qbird 备份"),
    multiple: false,
    filters: [{ name: t("Qbird 备份"), extensions: ["qbird"] }],
  }).catch(() => null);
  if (!selected || Array.isArray(selected)) return;
  backupPath = selected;
  backupInfo = null;
  backupNotice = t("已选择备份文件；输入密码后可校验或恢复。");
  if (page === "settings") render();
}

async function inspectBackup(): Promise<void> {
  if (!isTauri() || backupBusy || !backupPath) return;
  backupBusy = true;
  backupNotice = t("正在校验…");
  try {
    backupInfo = await invoke<BackupInfo>("v1_inspect_backup", {
      password: backupPassword,
      path: backupPath,
    });
    backupNotice = t("archive.inspectBound", {
      id: shortId(backupInfo.exporter || fingerprint),
    });
  } catch (error) {
    backupInfo = null;
    backupNotice = trError(error, t("校验失败"));
  } finally {
    backupBusy = false;
    if (page === "settings") render();
  }
}

async function restoreBackup(overwrite: boolean): Promise<void> {
  if (!isTauri() || backupBusy || !backupPath) return;
  if (
    overwrite &&
    !(await showConfirm(t("覆盖恢复会先保存一份恢复前快照，然后用备份替换联系人与聊天数据。确认继续？")))
  )
    return;
  backupBusy = true;
  backupNotice = overwrite ? t("正在覆盖恢复…") : t("正在合并恢复…");
  try {
    const report = await invoke<RestoreReport>("v1_restore_backup", {
      password: backupPassword,
      path: backupPath,
      overwrite,
    });
    backupNotice =
      report.conflicts > 0
        ? t("archive.restoreConflicts", { conflicts: report.conflicts })
        : t("archive.restored", {
            mode: report.mode === "overwrite" ? t("覆盖") : t("合并"),
            inserted: report.inserted,
            extra: [
              report.skipped ? t("，跳过 {n} 条已有消息", { n: report.skipped }) : "",
              report.restored_attachments ? t("，恢复附件 {n} 个文件", { n: report.restored_attachments }) : "",
            ].join(""),
            snapshot: report.snapshot_path ? t("恢复前快照已保存在本机数据目录。") : "",
          });
    await refreshConversations();
  } catch (error) {
    backupNotice = trError(error, t("恢复失败，现有数据未被修改"));
  } finally {
    backupBusy = false;
    if (page === "settings") render();
  }
}

/* ---------- user archive: identity and data migration ---------- */

type UserArchiveManifest = {
  format: number; exported_at: number; fingerprint: string; qbird_id: string;
  nickname: string; username: string; message_count: number; conversation_count: number;
  contact_count: number; group_count: number;
  attachment_count: number; sticker_count: number; include_chat: boolean;
};

let uaDialogOpen = false;
let uaPath = '';
let uaPassword = '';
let uaManifest: UserArchiveManifest | null = null;
let uaBusy = false;
let uaNotice = '';
let uaExportNotice = '';

function userArchiveDialogHtml(): string {
  const preview = uaManifest;
  const rows = preview ? `<dl class="ua-preview">
      <div><dt>${t('ua.qbid')}</dt><dd>${escapeText(preview.qbird_id)}</dd></div>
      <div><dt>${t('ua.fingerprint')}</dt><dd>${escapeText(preview.fingerprint.slice(0, 8).toUpperCase())}</dd></div>
      <div><dt>${t('ua.nickname')}</dt><dd>${escapeText(preview.nickname)}${preview.username ? ` · @${escapeText(preview.username)}` : ''}</dd></div>
      <div><dt>${t('ua.conversations')}</dt><dd>${preview.conversation_count}${preview.include_chat ? ` · ${t('ua.messages', { n: preview.message_count })}` : ''}</dd></div>
      <div><dt>${t('ua.contacts', { n: preview.contact_count ?? 0 })}</dt><dd>${preview.contact_count ?? 0} · ${t('ua.groups', { n: preview.group_count ?? 0 })}</dd></div>
      <div><dt>${t('ua.exportedAt')}</dt><dd>${new Date(preview.exported_at * 1000).toLocaleString()}</dd></div>
    </dl>` : '';
  return `<div class="close-dialog-backdrop">
    <section class="close-dialog ua-dialog" role="dialog" aria-modal="true" aria-labelledby="ua-title">
      <span class="eyebrow">${t('ua.eyebrow')}</span>
      <h2 id="ua-title">${t('ua.title')}</h2>
      <p>${t('ua.intro')}</p>
      <p class="hint">${t('ua.hint')}</p>
      <div class="probe-row"><button class="outline" data-action="ua-pick" ${uaBusy ? 'disabled' : ''}>${uaPath ? t('ua.changeFile') : t('ua.pickFile')}</button></div>
      <p class="ua-path">${uaPath ? escapeText(uaPath) : t('ua.noFile')}</p>
      <label for="ua-password">${t('ua.password')}</label>
      <div class="ua-verify-row">
        <input id="ua-password" type="password" maxlength="256" autocomplete="off" spellcheck="false" placeholder="${t('ua.password')}" value="${escapeText(uaPassword)}">
        <button class="outline" data-action="ua-verify" ${uaBusy || !uaPath ? 'disabled' : ''}>${t('ua.verify')}</button>
      </div>
      ${rows}
      <p class="ua-notice" role="status">${escapeText(uaNotice)}</p>
      <small>${t('ua.warning')}</small>
      <div class="close-dialog-actions">
        <button class="outline" data-action="ua-close">${t('取消')}</button>
        <button class="outline danger" data-action="ua-import" ${uaBusy || !preview ? 'disabled' : ''}>${t('ua.import')}</button>
      </div>
    </section>
  </div>`;
}

function userArchiveSettingsHtml(): string {
  return `<div class="probe-box"><h3>${t('ua.section')}</h3>
      <p>${t('ua.sectionIntro')}</p>
      <label for="ua-export-password">${t('ua.password')}</label>
      <input id="ua-export-password" type="password" maxlength="256" autocomplete="new-password">
      <p><label><input id="ua-include-chat" type="checkbox" checked> ${t('pr.includeChat')}</label></p>
      <div class="probe-row"><button class="outline" data-action="ua-export" ${uaBusy ? 'disabled' : ''}>${t('ua.export')}</button><button class="outline" data-action="ua-open" ${uaBusy ? 'disabled' : ''}>${t('ua.importEntry')}</button></div>
      <p id="ua-export-notice" role="status">${escapeText(uaExportNotice)}</p>
      <small>${t('ua.sectionHint')}</small>
    </div>`;
}

function openUserArchiveDialog(): void {
  uaDialogOpen = true;
  uaNotice = '';
  uaManifest = null;
  uaPassword = '';
  uaPath = '';
  render();
}

async function pickUserArchive(): Promise<void> {
  if (!isTauri() || uaBusy) return;
  const picked = await openFileDialog({
    title: t('ua.pickTitle'),
    multiple: false,
    filters: [{ name: t('ua.fileFilter'), extensions: ['quser'] }],
  }).catch(() => null);
  if (!picked || Array.isArray(picked)) return;
  // The previous preview belonged to the previous file, so it must not stay visible.
  uaPath = picked;
  uaManifest = null;
  uaNotice = '';
  render();
}

async function verifyUserArchive(): Promise<void> {
  if (!isTauri() || uaBusy || !uaPath) return;
  if (uaPassword.length < 8) { uaNotice = t('ua.passwordShort'); render(); return; }
  uaBusy = true; uaNotice = t('ua.verifying'); uaManifest = null;
  render();
  try {
    uaManifest = await invoke<UserArchiveManifest>('v1_inspect_user_archive', { password: uaPassword, path: uaPath });
    uaNotice = t('ua.verified');
  } catch (error) { uaManifest = null; uaNotice = trError(error, t('ua.verifyFailed')); }
  finally { uaBusy = false; render(); }
}

async function importUserArchive(): Promise<void> {
  if (!isTauri() || uaBusy || !uaManifest) return;
  if (!(await showConfirm(t('ua.confirm', { name: uaManifest.nickname, id: uaManifest.qbird_id })))) return;
  uaBusy = true;
  uaNotice = t('ua.importing');
  render();
  try {
    await invoke('v1_import_user_archive', { password: uaPassword, path: uaPath });
    // The backend restarts the app so the restored identity takes effect; the reply
    // usually arrives just before the process goes away.
    uaNotice = t('ua.restarting');
  } catch (error) {
    uaBusy = false;
    uaNotice = trError(error, t('ua.importFailed'));
  }
  render();
}

async function exportUserArchive(): Promise<void> {
  if (!isTauri() || uaBusy) return;
  const password = app.querySelector<HTMLInputElement>('#ua-export-password')?.value ?? '';
  if (password.length < 8) { uaExportNotice = t('ua.passwordShort'); if (page === 'settings') render(); return; }
  const includeChat = app.querySelector<HTMLInputElement>('#ua-include-chat')?.checked ?? true;
  const date = new Date();
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  const target = await saveFileDialog({
    title: t('ua.exportTitle'),
    defaultPath: `qbird-user-${stamp}.quser`,
    filters: [{ name: t('ua.fileFilter'), extensions: ['quser'] }],
  }).catch(() => null);
  if (!target) return;
  uaBusy = true; uaExportNotice = t('ua.exporting');
  if (page === 'settings') render();
  try {
    const manifest = await invoke<UserArchiveManifest>('v1_export_user_archive', { password, path: target, includeChat });
    uaExportNotice = t('ua.exported', { id: manifest.qbird_id, n: manifest.conversation_count });
  } catch (error) { uaExportNotice = trError(error, t('ua.exportFailed')); }
  finally { uaBusy = false; if (page === 'settings') render(); }
}

function shortId(value: string): string {
  const upper = (value || "").toUpperCase();
  return upper.length >= 8 ? `QB-${upper.slice(0, 4)}-${upper.slice(4, 8)}` : "QB-0000-0000";
}

const USERNAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{1,19}$/;
const USERNAME_HINT = "2–20 位英文字母、数字或下划线，不能以数字开头";

/// A random, rule-compliant suggestion. The nickname is deliberately not used
/// here: two colleagues called "Alex" would otherwise end up with the same
/// searchable username on one LAN.
function suggestUsername(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const random = new Uint32Array(6);
  crypto.getRandomValues(random);
  const tail = Array.from(random, (value) => alphabet[value % alphabet.length]).join("");
  return `qbird_${tail}`;
}

/* ---------- first run ---------- */

function onboardingSteps(): string {
  const steps = [
    [1, t("ob.step"), t("ob.stepSub1")],
    [2, t("ob.step2"), t("ob.stepSub2")],
    [3, t("ob.step3"), t("ob.stepSub3")],
  ] as const;
  return steps
    .map(
      ([step, title, sub]) => `
    <li class="${onboardingStep === step ? "current" : ""} ${onboardingStep > step ? "done" : ""}">
      <span>0${step}</span><strong>${title}</strong><small>${sub}</small>
    </li>`,
    )
    .join("");
}

function onboardingBrand(): string {
  return `<aside class="ob-brand">
    <div class="ob-brand-top"><span class="ob-logo">Q</span><div><strong>${t("page.about.heading")}</strong><small>${t("ob.brandSub")}</small></div></div>
    <div class="ob-brand-copy">
      <p class="ob-quote">${t("ob.quote1")}<br>${t("ob.quote2")}</p>
      <p class="ob-desc">${t("ob.desc")}</p>
    </div>
    <ol class="ob-steps">${onboardingSteps()}</ol>
    <p class="ob-brand-foot">${t("ob.foot")}</p>
  </aside>`;
}

function onboardingView(): string {
  const draft = onboardingDraft;
  const step = onboardingStep;
  const dir = draft.recvDir || fileRecv.direct;
  return `<div class="onboard">
    ${onboardingBrand()}
    <div class="ob-main">
      ${
        step === 1
          ? `
      <div class="ob-page">
        <p class="eyebrow">STEP 1 / 3</p>
        <h1>${t("ob.s1.h1")}</h1>
        <p class="lede">${t("ob.s1.lede")}</p>
        <div class="ob-avatar-row">
          <div class="ob-avatar">${avatarMarkup(draft.nickname || onboarding?.profile.nickname || myNickname)}</div>
          <div><strong class="ob-avatar-name">${escapeText(draft.nickname || t("ob.s1.avatar"))}</strong><p class="hint">${t("ob.s1.avatarHint")}</p></div>
          <span class="ob-id">${qbirdId || "QB-…"}</span>
        </div>
        <div class="field"><label for="ob-nickname">${t("ob.nickname")} <span class="req">${t("ob.required")}</span></label>
          <input id="ob-nickname" type="text" maxlength="24" autocomplete="off" value="${escapeText(draft.nickname)}" placeholder="${escapeText(t("例如：Alex"))}">
          <p class="hint">${t("ob.nicknameHint")}</p></div>
        <div class="field"><label for="ob-username">${t("ob.username")} <span class="req">${t("ob.required")}</span></label>
          <div class="input-prefix"><span>@</span><input id="ob-username" type="text" maxlength="20" autocomplete="off" spellcheck="false" value="${escapeText(draft.username)}"></div>
          <p class="hint">局域网内用来搜索你：${USERNAME_HINT}，不能以数字开头。 <span id="ob-username-state" class="${USERNAME_PATTERN.test(draft.username) ? "ok" : "warn"}">${USERNAME_PATTERN.test(draft.username) ? t("可用") : t("待填写")}</span></p></div>
        <div class="field"><label for="ob-email">${t("ob.email")} <span class="opt">${t("ob.optional")}</span></label>
          <input id="ob-email" type="email" maxlength="128" autocomplete="off" value="${escapeText(draft.email)}" placeholder="${t("ob.emailPlaceholder")}"></div>
        <div class="ob-actions"><span class="hint">${t("ob.s1.actionsHint")}</span>
          <button class="ob-primary" data-action="ob-next" data-step="2">${t("ob.next")}</button></div>
      </div>`
          : step === 2
            ? `
      <div class="ob-page">
        <p class="eyebrow">STEP 2 / 3</p>
        <h1>${t("ob.s2.h1")}</h1>
        <p class="lede">${t("ob.s2.lede")} <code>data</code>${t("ob.s2.ledeTail")}</p>
        <div class="field"><label for="ob-path">${t("ob.s2.pathLabel")}</label>
          <div class="ob-path-row"><input id="ob-path" type="text" readonly value="${escapeText(dir || t("读取中…"))}"><button class="ob-ghost" data-action="ob-pick-dir">${t("ob.change")}</button><button class="ob-text" data-action="ob-reset-dir">${t("ob.resetDefault")}</button></div>
          <p class="hint">${draft.recvDir ? t("ob.s2.customPrefix") : ""}${t("ob.s2.pathHint")}</p></div>
        <div class="ob-callout"><strong>${t("ob.s2.callout")}</strong><p>${t("ob.s2.calloutBody")}</p></div>
        <div class="ob-actions"><button class="ob-text" data-action="ob-back">${t("ob.back")}</button><button class="ob-primary" data-action="ob-next" data-step="3">${t("ob.next")}</button></div>
      </div>`
            : `
      <div class="ob-page">
        <p class="eyebrow">STEP 3 / 3</p>
        <h1>${t("ob.s3.h1")}</h1>
        <p class="lede">${t("ob.s3.lede")}</p>
        <div class="ob-scan"><span class="pulse"></span><span id="ob-lan-status">${escapeText(lanStatus)}</span><span class="demo-tag">${t("ob.s3.unverified")}</span></div>
        <ul class="people" id="ob-people">${lanPeople.length ? "" : `<li class="people-empty">${lanLoading ? t("ob.s3.scanning") : t("ob.s3.none")}</li>`}</ul>
        <p class="hint">${t("ob.s3.hint")}</p>
        <p id="ob-lan-notice" class="hint" role="status">${escapeText(lanNotice)}</p>
        <p class="ob-notice" role="status">${escapeText(onboardingNotice)}</p>
        <div class="ob-actions"><button class="ob-text" data-action="ob-finish">${t("ob.later")}</button>
          <button class="ob-primary" data-action="ob-finish" ${onboardingBusy ? "disabled" : ""}>${onboardingBusy ? t("ob.finishing") : t("ob.finish")}</button></div>
      </div>`
      }
    </div>
    <button class="ob-import" data-action="ua-open">${t('ua.entry')}</button>
    ${uaDialogOpen ? userArchiveDialogHtml() : ''}
  </div>`;
}

function paintOnboardingAvatar(): void {
  const box = app.querySelector<HTMLElement>(".ob-avatar");
  if (box) box.innerHTML = avatarMarkup(onboardingDraft.nickname);
}

function paintOnboarding(): void {
  if (page !== "discover") page = "discover";
  setAppMarkup(onboardingView());
  if (onboardingStep === 3)
    paintLanPeopleList(app.querySelector<HTMLUListElement>("#ob-people"), false);
  const status = app.querySelector<HTMLElement>("#ob-lan-status");
  if (status) status.textContent = lanStatus;
}

function syncOnboardingDraft(): void {
  const nickname = app.querySelector<HTMLInputElement>("#ob-nickname");
  const username = app.querySelector<HTMLInputElement>("#ob-username");
  const email = app.querySelector<HTMLInputElement>("#ob-email");
  if (nickname) onboardingDraft.nickname = nickname.value;
  if (username) onboardingDraft.username = username.value.trim();
  if (email) onboardingDraft.email = email.value;
}

function paintUsernameState(): void {
  const input = app.querySelector<HTMLInputElement>("#ob-username");
  const state = app.querySelector<HTMLElement>("#ob-username-state");
  if (!input || !state) return;
  const value = input.value.trim();
  const valid = USERNAME_PATTERN.test(value);
  state.textContent = valid ? t("可用") : value ? t("格式不正确：{rule}", { rule: t(USERNAME_HINT) }) : t("待填写");
  state.className = valid ? "ok" : "warn";
}

async function submitOnboarding(): Promise<void> {
  syncOnboardingDraft();
  const draft = onboardingDraft;
  const nickname = draft.nickname.trim();
  const username = draft.username.trim();
  if (!nickname) {
    onboardingNotice = t("请先填写昵称");
    paintOnboarding();
    return;
  }
  if (!USERNAME_PATTERN.test(username)) {
    onboardingNotice = t("用户名须为{rule}", { rule: t(USERNAME_HINT) });
    paintOnboarding();
    return;
  }
  onboardingBusy = true;
  onboardingNotice = "";
  paintOnboarding();
  try {
    const profile = await invoke<Profile>("v1_complete_onboarding", {
      nickname,
      username,
      email: draft.email.trim(),
      recvDir: draft.recvDir || null,
    });
    onboarding = { done: true, profile, qbird_id: qbirdId || shortId(fingerprint) };
    myNickname = profile.nickname;
    let listenNotice = "";
    try {
      // Launch-time auto listening is already running; refresh it so the new profile
      // is broadcast instead of the empty one from startup.
      try {
        await invoke("v1_refresh_listener");
      } catch {
        await invoke("v1_start_chat_service", { port: networkSettings.default_port });
      }
      listenNotice = t("已开始监听局域网，同事可以发现你。");
    } catch {
      listenNotice = t("监听未启动：端口可能被占用，可在局域网用户页重试。");
    }
    onboardingBusy = false;
    page = "contacts";
    contactNotice = listenNotice;
    render();
    void refreshContacts();
    void refreshProbeStatus();
  } catch (error) {
    onboardingBusy = false;
    onboardingNotice = displayError(error);
    paintOnboarding();
  }
}

/* ---------- LAN people ---------- */

function lanPersonRow(person: LanPerson, allowOpen = true): string {
  const name = person.nickname || person.username || t("Qbird 用户 {id}", { id: person.qbird_id.slice(-4) });
  const initial = escapeText(name.slice(0, 1).toUpperCase());
  const handle = person.username
    ? `<span class="p-user">@${escapeText(person.username)}</span>`
    : `<span class="p-user">${person.qbird_id}</span>`;
  // IP discovery and friendship are independent: a seen node is labelled by its
  // fingerprint. A removed fingerprint stays visible as a node but is marked as
  // removed and offers re-add, never shown as a stranger or an active friend.
  const relation = person.verified
    ? t("好友")
    : person.removed
      ? t("已删除")
      : t("非好友");
  const relationClass = person.removed ? " p-relation-removed" : person.verified ? " p-relation-friend" : "";
  const meta = `<span>${escapeText(person.address)}</span><span class="sep">·</span><span class="p-relation${relationClass}">${relation}</span>`;
  const addButton = `<button class="btn-add" data-action="lan-add" data-address="${person.address}" data-fingerprint="${person.fingerprint}" data-name="${escapeText(name)}" data-username="${person.username ? escapeText(person.username) : ""}" ${lanAddBusy === person.fingerprint ? "disabled" : ""}>${lanAddBusy === person.fingerprint ? t("添加中…") : person.removed ? t("重新添加") : t("添加")}</button>`;
  return `<li data-fingerprint="${person.fingerprint}" class="${person.verified ? "is-added" : person.removed ? "is-removed" : ""}">
    <span class="av av-40">${initial}</span>
    <div class="p-body"><div class="p-name"><strong>${escapeText(name)}</strong>${handle}</div><div class="p-meta">${meta}</div></div>
    ${
      person.verified
        ? allowOpen
          ? `<button class="btn-add is-added" data-action="open-direct" data-peer="${person.fingerprint}" data-name="${escapeText(person.nickname || name)}">${t("发消息")}</button>`
          : `<span class="btn-add is-added" role="status">${t("已添加")}</span>`
        : addButton
    }
  </li>`;
}

function paintLanPeopleList(list: HTMLUListElement | null, allowOpen = true): void {
  if (!list) return;
  const query = lanQuery.trim().toLowerCase();
  const rows = lanPeople.filter(
    (person) =>
      !query ||
      (person.nickname || "").toLowerCase().includes(query) ||
      (person.username || "").toLowerCase().includes(query) ||
      person.qbird_id.toLowerCase().includes(query),
  );
  list.innerHTML = rows.length
    ? rows.map((person) => lanPersonRow(person, allowOpen)).join("")
    : `<li class="people-empty">${lanLoading ? t("正在识别同网段用户…") : lanPeople.length ? t("没有匹配的用户") : t("暂未发现其他用户。请确认对方已启动 Qbird，且与本机在同一网段。")}</li>`;
}

function discoveryView(): string {
  const since = lanRefreshedAt
    ? t("{n} 秒前刷新", { n: Math.max(1, Math.round((Date.now() - lanRefreshedAt) / 1000)) })
    : t("尚未刷新");
  const subnet = lanPeople[0]?.address.replace(/\.\d+:\d+$/, ".0/24") || t("同网段");
  return `<section class="lan-page">
    <header class="lan-head">
      <div><span class="eyebrow">${t("DISCOVERY / 局域网")}</span><h2>${t("局域网用户")}</h2>
        <p>${t("他们正在使用 Qbird，并且和你在同一个网络。")}</p></div>
      <span class="pill ${probeStatus.running ? "pill-live" : ""}">${probeStatus.running ? `<span class="pulse"></span>${t("监听中 · {port}", { port: probeStatus.port ?? "" })}` : t("未监听")}</span>
    </header>
    <div class="lan-bar">
      <span class="lan-net">${t("网段")} <code>${escapeText(subnet)}</code></span>
      <input id="lan-search" type="search" maxlength="64" placeholder="${escapeText(t("搜索昵称或用户名"))}" aria-label="${escapeText(t("搜索局域网用户"))}" value="${escapeText(lanQuery)}">
      <button class="outline" data-action="lan-refresh" ${lanLoading ? "disabled" : ""}>${lanLoading ? t("刷新中…") : t("立即刷新")}</button>
      ${
        probeStatus.running
          ? `<button class="outline" data-action="lan-stop">${t("停止监听")}</button>`
          : `<button class="outline" data-action="lan-start">${t("开始监听")}</button>`
      }
    </div>
    <p id="lan-status" class="lan-status" role="status">${escapeText(lanStatus)} · ${since}</p>
    <ul id="lan-list" class="people lan-list"></ul>

    <details class="lan-advanced">
      <summary>${t("其他网段与手动地址")}</summary>
      <div class="lan-advanced-body">
        <div class="field"><label for="lan-manual">${t("手动添加地址")}</label>
          <div class="probe-row"><input id="lan-manual" type="text" placeholder="192.168.2.8:42853"><input id="lan-manual-name" type="text" maxlength="24" placeholder="${escapeText(t("对方昵称（可选）"))}"><button class="outline" data-action="lan-manual-add">${t("探测并添加")}</button></div>
          <p class="hint">${t("适用于跨 VLAN、VPN 或已知 IP 的同事。添加前会探测地址，确认对方身份与列表一致。")}</p></div>
        <div class="field"><label for="scan-cidr">${t("扫描指定网段")}</label>
          <div class="probe-row"><input id="scan-cidr" type="text" maxlength="24" spellcheck="false" placeholder="192.168.2.0/24" value="${escapeText(scanCidr)}"><button class="outline" data-action="scan-start" ${scanBusy ? "disabled" : ""}>${scanBusy ? t("扫描中…") : t("开始扫描")}</button></div>
          <p class="hint">${t("限速扫描（4 并发、单地址 400 毫秒），只用于发现候选。结果仍需点「添加」并探测确认。")}</p>
          <p id="scan-status" class="hint" role="status">${escapeText(scanNotice)}</p>
          <ul class="people">${scanHits.map((hit) => `<li><span class="av av-40">?</span><div class="p-body"><div class="p-name"><strong>${escapeText(hit.address)}</strong></div><div class="p-meta"><span>${t("扫描候选 · {id}", { id: escapeText(hit.fingerprint.slice(0, 8)) })}…</span></div></div><button class="btn-add" data-action="lan-add" data-address="${escapeText(hit.address)}" data-fingerprint="${hit.fingerprint}" data-name="${t("Qbird 用户 {id}", { id: escapeText(hit.fingerprint.slice(0, 4)) })}">${t("添加")}</button></li>`).join("")}</ul>
          <label for="scan-block">${t("黑名单（IP 或 CIDR，逗号分隔）")}</label>
          <div class="probe-row"><input id="scan-block" type="text" maxlength="512" spellcheck="false" value="${escapeText(scanBlacklistDraft)}"><button class="outline" data-action="save-scan-blacklist">${t("保存")}</button></div>
          <p class="hint" role="status">${escapeText(scanBlacklistNotice)}</p></div>
      </div>
    </details>

    <div class="lan-identity">
      <span class="lan-shield">${icon("lock")}</span>
      <div><strong>${t("关于身份")}</strong><p>${t("添加时以 Qbird ID 识别用户，昵称和用户名可以随时修改，ID 不变。需要更强确认时，可以核对完整身份指纹。")}</p></div>
      <button class="outline" data-action="lan-identity">${t("查看我的身份")}</button>
    </div>
    <p id="lan-notice" class="hint" role="status">${escapeText(lanNotice)}</p>
  </section>`;
}

function paintLan(): void {
  paintLanPeopleList(app.querySelector<HTMLUListElement>("#lan-list"));
  paintLanPeopleList(app.querySelector<HTMLUListElement>("#ob-people"), false);
  for (const selector of ["#lan-notice", "#ob-lan-notice"]) {
    const notice = app.querySelector<HTMLElement>(selector);
    if (notice) notice.textContent = lanNotice;
  }
  const status = app.querySelector<HTMLElement>("#lan-status");
  if (status) {
    const since = lanRefreshedAt
      ? t("{n} 秒前刷新", { n: Math.max(1, Math.round((Date.now() - lanRefreshedAt) / 1000)) })
      : t("尚未刷新");
    status.textContent = `${lanStatus} · ${since}`;
  }
}

async function refreshLanPeople(force = false): Promise<void> {
  if (!isTauri() || lanLoading) return;
  if (!force && lanRefreshedAt && Date.now() - lanRefreshedAt < 25_000) return;
  lanLoading = true;
  lanStatus = t("正在识别同网段用户…");
  if (page === "discover") paintLan();
  if (!onboarding?.done && onboardingStep === 3) paintOnboarding();
  try {
    lanPeople = await invoke<LanPerson[]>("v1_lan_people");
    lanRefreshedAt = Date.now();
    lanStatus = lanPeople.length ? t("发现 {n} 位用户", { n: lanPeople.length }) : t("暂未发现其他用户");
  } catch {
    lanPeople = [];
    lanStatus = t("局域网发现不可用，请检查网络和防火墙");
  } finally {
    lanLoading = false;
    if (page === "discover") paintLan();
    if (!onboarding?.done && onboardingStep === 3) paintOnboarding();
  }
}

type AddContactArgs = {
  address: string;
  fingerprint: string;
  displayName: string;
  username: string | null;
  senderNickname: string | null;
  senderUsername: string | null;
};

function askContactReason(): Promise<string | null> {
  if (lockState.locked) return Promise.resolve(null);
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "close-dialog-backdrop";
    backdrop.innerHTML = `<section class="close-dialog" role="dialog" aria-modal="true" aria-labelledby="contact-reason-title">
      <h2 id="contact-reason-title">${t("填写验证信息")}</h2><p>${t("对方开启了好友验证，请告诉对方你是谁。")}</p>
      <input id="contact-reason-input" type="text" maxlength="200" aria-label="${escapeText(t("验证信息"))}" style="width:100%;margin-top:14px">
      <p id="contact-reason-error" role="alert"></p><div class="close-dialog-actions"><button class="outline" data-cancel>${t("取消")}</button><button class="outline" data-submit>${t("发送申请")}</button></div></section>`;
    document.body.append(backdrop);
    const input = backdrop.querySelector<HTMLInputElement>("#contact-reason-input")!;
    const close = (value: string | null): void => {
      document.removeEventListener("qbird:lock", onLock);
      backdrop.remove();
      resolve(value);
    };
    const onLock = (): void => close(null);
    document.addEventListener("qbird:lock", onLock);
    backdrop.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = () => close(null);
    const submit = (): void => {
      const value = input.value.trim();
      if (
        !value ||
        new TextEncoder().encode(value).length > 600 ||
        /[\u0000-\u001f\u007f]/.test(value)
      ) {
        backdrop.querySelector<HTMLElement>("#contact-reason-error")!.textContent =
          t("请输入有效的验证信息，最长 600 字节。");
        return;
      }
      close(value);
    };
    backdrop.querySelector<HTMLButtonElement>("[data-submit]")!.onclick = submit;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submit();
      if (event.key === "Escape") close(null);
    });
    input.focus();
  });
}

async function addContactWithVerification(
  args: AddContactArgs,
): Promise<"accepted" | "pending" | "cancelled"> {
  let result = await invoke<string>("v1_add_contact", { ...args, reason: null });
  if (result === "verify_required") {
    const reason = await askContactReason();
    if (reason === null) return "cancelled";
    result = await invoke<string>("v1_add_contact", { ...args, reason });
  }
  if (result === "accepted" || result === "pending") return result;
  throw new Error(t("对方设置已变化，请重试添加。"));
}

async function addLanPerson(button: HTMLButtonElement): Promise<void> {
  if (!isTauri() || lanAddBusy) return;
  const { address, fingerprint, name, username } = button.dataset;
  if (!address || !fingerprint) return;
  lanAddBusy = fingerprint;
  lanNotice = "";
  paintLan();
  try {
    const args = {
      address,
      fingerprint,
      displayName: name || `Qbird ${fingerprint.slice(0, 8)}`,
      username: username || null,
      senderNickname: onboarding && !onboarding.done ? onboardingDraft.nickname : null,
      senderUsername: onboarding && !onboarding.done ? onboardingDraft.username : null,
    };
    const result = await addContactWithVerification(args);
    if (result === "accepted") {
      const person = lanPeople.find((item) => item.fingerprint === fingerprint);
      if (person) {
        person.known = true;
        person.verified = true;
      }
      lanNotice = t("已添加「{name}」。", { name: name || t("Qbird 用户") });
    } else if (result === "pending") lanNotice = t("好友申请已发送，等待对方确认。");
    else lanNotice = t("已取消好友申请。");
  } catch (error) {
    lanNotice = displayError(error);
  } finally {
    lanAddBusy = "";
    paintLan();
    void refreshContacts();
  }
}

/// Re-add a peer that removed us, launched from the chat-page banner. Uses the
/// same verified handshake as discovery; on success the removed marker clears
/// (backend revive path) and the existing local history continues from there.
async function readdFromChat(button: HTMLButtonElement): Promise<void> {
  if (!isTauri()) return;
  const { address, fingerprint, name } = button.dataset;
  if (!fingerprint) return;
  if (!address) {
    workspace.notify(t("无法重新添加：请先到「发现」页找到对方并添加。"));
    return;
  }
  button.setAttribute("disabled", "");
  try {
    const result = await addContactWithVerification({
      address,
      fingerprint,
      displayName: name || `Qbird ${fingerprint.slice(0, 8)}`,
      username: null,
      senderNickname: null,
      senderUsername: null,
    });
    if (result === "accepted") {
      workspace.notify(t("已重新添加「{name}」，聊天记录已续存。", { name: name || t("对方") }));
      // Re-open the conversation so the banner and composer reflect the new trust.
      void direct.open(fingerprint, name || t("对方"));
    } else if (result === "pending") {
      workspace.notify(t("好友申请已发送，等待对方确认。"));
      void direct.open(fingerprint, name || t("对方"));
    }
  } catch (error) {
    workspace.notify(displayError(error));
  } finally {
    button.removeAttribute("disabled");
    void refreshContacts();
  }
}

/// Re-adds a removed contact from the contacts page (tombstone rows in the
/// 已删除 / 被删除 chips). Uses the saved address when known, otherwise tells
/// the user to add from the discovery page, matching readdFromChat.
async function readdContact(fingerprint: string, name: string): Promise<void> {
  if (!isTauri()) return;
  const address = await invoke<string | null>("v1_contact_address", { peer: fingerprint }).catch(() => null);
  if (!address) {
    workspace.notify(t("无法重新添加：请先到「发现」页找到对方并添加。"));
    return;
  }
  try {
    const result = await addContactWithVerification({
      address,
      fingerprint,
      displayName: name || `Qbird ${fingerprint.slice(0, 8)}`,
      username: null,
      senderNickname: null,
      senderUsername: null,
    });
    if (result === "accepted") workspace.notify(t("已重新添加「{name}」，聊天记录已续存。", { name: name || t("对方") }));
    else if (result === "pending") workspace.notify(t("好友申请已发送，等待对方确认。"));
  } catch (error) {
    workspace.notify(displayError(error));
  } finally {
    await refreshContacts();
  }
}

async function saveContactSyncSettings(): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_set_contact_sync", { autoAccept: autoAcceptContacts });
    workspace.notify(t("好友验证设置已保存。"));
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

async function saveGroupSettings(): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_set_group_auto_join", { autoJoin: autoJoinGroups });
    workspace.notify(t("群设置已保存。"));
  } catch (error) {
    workspace.notify(displayError(error));
  }
}

/// Minimal text prompt dialog used by the contacts page (e.g. new group name).
function askTextInput(title: string, label: string, initial = ""): Promise<string | null> {
  if (lockState.locked) return Promise.resolve(null);
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "close-dialog-backdrop";
    backdrop.innerHTML = `<section class="close-dialog" role="dialog" aria-modal="true" aria-labelledby="text-input-title">
      <h2 id="text-input-title">${escapeText(title)}</h2>
      <input id="text-input-field" type="text" maxlength="64" aria-label="${escapeText(label)}" value="${escapeText(initial)}" style="width:100%;margin-top:14px">
      <p id="text-input-error" role="alert"></p><div class="close-dialog-actions"><button class="outline" data-cancel>${t("取消")}</button><button class="outline" data-submit>${t("确定")}</button></div></section>`;
    document.body.append(backdrop);
    const input = backdrop.querySelector<HTMLInputElement>("#text-input-field")!;
    const close = (value: string | null): void => {
      document.removeEventListener("qbird:lock", onLock);
      backdrop.remove();
      resolve(value);
    };
    const onLock = (): void => close(null);
    document.addEventListener("qbird:lock", onLock);
    backdrop.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = () => close(null);
    const submit = (): void => {
      const value = input.value.trim();
      if (!value || value.length > 64) {
        backdrop.querySelector<HTMLElement>("#text-input-error")!.textContent = t("请输入 1-64 个字符。");
        return;
      }
      close(value);
    };
    backdrop.querySelector<HTMLButtonElement>("[data-submit]")!.onclick = submit;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submit();
      if (event.key === "Escape") close(null);
    });
    input.focus();
  });
}

async function pickOnboardingDir(): Promise<void> {
  if (!isTauri()) return;
  const picked = await openFileDialog({
    directory: true,
    multiple: false,
    title: t("选择接收文件保存位置"),
  }).catch(() => null);
  if (!picked || typeof picked !== "string") return;
  onboardingDraft.recvDir = picked;
  paintOnboarding();
}

async function toggleLanListener(start: boolean): Promise<void> {
  if (!isTauri()) return;
  lanNotice = start ? t("正在启动监听…") : t("正在停止监听…");
  paintLan();
  try {
    if (start) await invoke("v1_start_chat_service", { port: networkSettings.default_port });
    else await invoke("v1_stop_probe_service");
    await refreshProbeStatus();
    lanNotice = start
      ? t("已开始监听，同事可以发现你。")
      : t("已停止监听，本次运行不再自动重启；待发消息仍保存在本机。");
  } catch (error) {
    lanNotice = displayError(error);
  }
  paintLan();
}

async function addManualLan(): Promise<void> {
  const address = app.querySelector<HTMLInputElement>("#lan-manual")?.value.trim() || "";
  const name = app.querySelector<HTMLInputElement>("#lan-manual-name")?.value.trim() || "";
  if (!address) {
    lanNotice = t("请输入对方的 IP 和端口，例如 192.168.2.8:42853");
    paintLan();
    return;
  }
  lanNotice = t("正在探测该地址…");
  paintLan();
  try {
    const fingerprint = await invoke<string>("v1_probe_peer", { address });
    const result = await addContactWithVerification({
      address,
      fingerprint,
      displayName: name || `Qbird ${fingerprint.slice(0, 8)}`,
      username: null,
      senderNickname: null,
      senderUsername: null,
    });
    lanNotice =
      result === "accepted"
        ? t("已添加 {name} 到联系人。", { name: name || address })
        : result === "pending"
          ? t("好友申请已发送，等待对方确认。")
          : t("已取消好友申请。");
    await refreshLanPeople(true);
  } catch (error) {
    lanNotice = displayError(error);
  }
  paintLan();
  void refreshContacts();
}

function selectFingerprint(value: string): void {
  selectedFingerprint = value;
  for (const id of ["checked-fingerprint", "contact-name"]) {
    const input = app.querySelector<HTMLInputElement>(`#${id}`);
    if (input) input.value = "";
  }
  const checkbox = app.querySelector<HTMLInputElement>("#checked-independent");
  if (checkbox) checkbox.checked = false;
  const message = app.querySelector<HTMLElement>("#confirm-message");
  if (message) message.textContent = "";
  paintDiscovery();
}

async function confirmContact(): Promise<void> {
  const message = app.querySelector<HTMLElement>("#confirm-message");
  const checked = app.querySelector<HTMLInputElement>("#checked-fingerprint")?.value.trim() || "";
  const name = app.querySelector<HTMLInputElement>("#contact-name")?.value.trim() || "";
  const independent = app.querySelector<HTMLInputElement>("#checked-independent")?.checked;
  if (!message || !isTauri()) return;
  if (!selectedFingerprint || checked !== selectedFingerprint || !independent || !name) {
    message.textContent = t("请选择探测结果，填写名称和独立渠道取得的完整匹配指纹，并勾选确认。");
    return;
  }
  const button = app.querySelector<HTMLButtonElement>('button[data-action="confirm-contact"]');
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    await invoke("v1_confirm_contact", {
      fingerprint: selectedFingerprint,
      checkedFingerprint: checked,
      displayName: name,
    });
    message.textContent = t("联系人已在本机确认；对方仍须单独确认你的指纹。");
  } catch (error) {
    message.textContent = displayError(error);
  } finally {
    if (button) button.disabled = false;
  }
}

async function saveContactProfile(peer: string): Promise<void> {
  const remark =
    app.querySelector<HTMLInputElement>(`input[data-remark-for="${peer}"]`)?.value ?? "";
  const category =
    app.querySelector<HTMLInputElement>(`input[data-category-for="${peer}"]`)?.value ?? "";
  const status = app.querySelector<HTMLElement>("#contacts-status");
  if (!isTauri()) return;
  try {
    await invoke("v1_set_contact_profile", { peer, remark, category });
    contactNotice = t("备注与分组已保存（仅本机可见，不影响信任）。");
    // Release the inline editor before repainting so the poll is allowed to
    // redraw the card with the saved values.
    (document.activeElement as HTMLElement | null)?.blur?.();
    const card = app.querySelector<HTMLElement>(`.contact-card[data-fingerprint="${peer}"]`);
    card?.querySelector("details.contact-card-more")?.removeAttribute("open");
    await refreshContacts();
  } catch (error) {
    if (status) status.textContent = trError(error, t("无法保存备注或分组"));
  }
}

async function loadGroupAvatarIcon(groupId: string, icon: HTMLImageElement): Promise<void> {
  try {
    const bytes = await invoke<number[] | null>("v1_group_avatar", { groupId });
    if (bytes && bytes.length)
      icon.src = URL.createObjectURL(
        new Blob([toArrayBuffer(new Uint8Array(bytes))], { type: "image/png" }),
      );
    else icon.hidden = true;
  } catch {
    icon.hidden = true;
  }
}

async function refreshPlugins(): Promise<void> {
  if (!isTauri()) return;
  try {
    plugins = await invoke<PluginView[]>("v1_list_plugins");
    pluginsMaster = await invoke<boolean>("v1_plugins_master");
  } catch {
    pluginNotice = t("无法读取插件列表");
  }
}

/// Card/list is a per-device layout preference: it lives with the other UI
/// preferences so it survives a reinstall that keeps the data directory.
async function loadPluginView(): Promise<void> {
  pluginView = (await readUiPref("plugins.view")) === "list" ? "list" : "card";
}

async function selectPluginView(view: "card" | "list"): Promise<void> {
  pluginView = view;
  await writeUiPref("plugins.view", view);
  render();
}

function togglePluginDetail(id: string): void {
  pluginDetail = pluginDetail === id ? null : id;
  pluginRemovePending = "";
  render();
}

async function setPluginsMaster(enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_set_plugins_master", { enabled });
    pluginNotice = enabled ? t("plg.masterOn") : t("plg.masterOffNotice");
  } catch (error) {
    pluginNotice = displayError(error);
  }
  await refreshPlugins();
  render();
}

async function togglePluginExtension(id: string, extension: string, enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_set_plugin_extension_enabled", { id, extension, enabled });
    pluginNotice = enabled
      ? t("plg.extOn")
      : t("plg.extOff");
  } catch (error) {
    pluginNotice = displayError(error);
  }
  await refreshPlugins();
  render();
}

/// Picks a plugin folder or a plugin archive; the dialog plugin cannot offer
/// both in one prompt, so the two sources get their own entry points.
async function pickPluginSource(archive: boolean): Promise<string | null> {
  const picked = archive
    ? await openFileDialog({
        directory: false,
        multiple: false,
        title: t("选择插件 zip 压缩包"),
        filters: [{ name: "zip", extensions: ["zip"] }],
      }).catch(() => null)
    : await openFileDialog({
        directory: true,
        multiple: false,
        title: t("选择包含 plugin.json 的插件文件夹"),
      }).catch(() => null);
  return typeof picked === "string" && picked ? picked : null;
}

async function installPlugin(archive = false): Promise<void> {
  if (!isTauri()) return;
  const picked = await pickPluginSource(archive);
  if (!picked) return;
  pluginNotice = t("正在安装…");
  try {
    const view = await invoke<PluginView>("v1_install_plugin", { path: picked });
    pluginNotice = `已安装「${view.name}」，可预览：${view.extensions.join("、") || t("无")}`;
  } catch (error) {
    pluginNotice = displayError(error);
  }
  await refreshPlugins();
  render();
}

async function togglePlugin(id: string, enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_set_plugin_enabled", { id, enabled });
    pluginNotice = enabled ? t("插件已启用。") : t("插件已停用。");
  } catch (error) {
    pluginNotice = displayError(error);
  }
  await refreshPlugins();
  render();
}

/// Two clicks: the first arms the removal so a stray click cannot delete a plugin.
async function removePlugin(id: string): Promise<void> {
  if (!isTauri()) return;
  if (pluginRemovePending !== id) {
    pluginRemovePending = id;
    pluginNotice = t("再次点击“确认移除”会删除该插件目录。");
    render();
    return;
  }
  pluginRemovePending = "";
  try {
    await invoke("v1_remove_plugin", { id });
    pluginNotice = t("插件已移除。");
  } catch (error) {
    pluginNotice = displayError(error);
  }
  await refreshPlugins();
  render();
}

async function refreshHover(): Promise<void> {
  if (!isTauri()) return;
  try {
    hover = await invoke<{ show_ip: boolean; show_mac: boolean }>("v1_hover_settings");
  } catch {
    hoverNotice = t("status.hoverReadErr");
  }
}

async function saveHover(): Promise<void> {
  if (!isTauri()) return;
  const showIp = app.querySelector<HTMLInputElement>("#hover-show-ip")?.checked ?? true;
  const showMac = app.querySelector<HTMLInputElement>("#hover-show-mac")?.checked ?? false;
  try {
    hover = await invoke<{ show_ip: boolean; show_mac: boolean }>("v1_set_hover_settings", {
      showIp,
      showMac,
    });
    hoverNotice = t("status.hoverSaved");
  } catch (error) {
    hoverNotice = displayError(error);
  }
  render();
}

async function refreshImageOpenMode(): Promise<void> {
  if (!isTauri()) return;
  try {
    const mode = await invoke<"lightbox" | "workspace">("v1_image_open_mode");
    applyImageOpenMode(mode);
  } catch {
    imageOpenNotice = t("status.imageModeReadErr");
  }
}

function applyImageOpenMode(mode: "lightbox" | "workspace"): void {
  imageOpenMode = mode;
  direct.imageOpenMode = mode;
  groupChat.imageOpenMode = mode;
}

async function saveImageOpenMode(): Promise<void> {
  if (!isTauri()) return;
  const mode =
    app.querySelector<HTMLSelectElement>("#image-open-mode")?.value === "workspace"
      ? "workspace"
      : "lightbox";
  try {
    applyImageOpenMode(await invoke<"lightbox" | "workspace">("v1_set_image_open_mode", { mode }));
    imageOpenNotice =
      mode === "workspace" ? t("已改为在右侧工作区打开图片。") : t("已改为灯箱查看图片。");
  } catch (error) {
    imageOpenNotice = displayError(error);
  }
  render();
}

async function refreshFileOpenMode(): Promise<void> {
  if (!isTauri()) return;
  try {
    applyFileOpenMode(await invoke<"workspace" | "system">("v1_file_open_mode"));
  } catch {
    fileOpenNotice = t("status.fileModeReadErr");
  }
}

function applyFileOpenMode(mode: "workspace" | "system"): void {
  fileOpenMode = mode;
  direct.fileOpenMode = mode;
  groupChat.fileOpenMode = mode;
}

async function saveFileOpenMode(): Promise<void> {
  if (!isTauri()) return;
  const mode =
    app.querySelector<HTMLSelectElement>("#file-open-mode")?.value === "system"
      ? "system"
      : "workspace";
  try {
    applyFileOpenMode(await invoke<"workspace" | "system">("v1_set_file_open_mode", { mode }));
    fileOpenNotice =
      mode === "system" ? t("已改为用默认程序打开附件。") : t("已改为在右侧工作区预览附件。");
  } catch (error) {
    fileOpenNotice = displayError(error);
  }
  render();
}

let workspaceRestored = false;

/// Restores the persisted tab layout once, and only while the app is unlocked so the
/// panel cannot appear over the lock screen.
async function restoreWorkspace(): Promise<void> {
  if (workspaceRestored || !isTauri() || lockState.locked) return;
  workspaceRestored = true;
  await workspace.restore();
}

async function refreshTeam(): Promise<void> {
  if (!isTauri()) return;
  try {
    team = await invoke<{ name: string; has_logo: boolean }>("v1_team_profile");
  } catch {
    teamNotice = t("status.teamReadErr");
    return;
  }
  try {
    const bytes = await invoke<number[] | null>("v1_team_logo");
    setTeamLogo(bytes && bytes.length ? new Uint8Array(bytes) : null);
  } catch {
    setTeamLogo(null);
  }
}

function setTeamLogo(bytes: Uint8Array | null): void {
  if (teamLogoUrl) {
    URL.revokeObjectURL(teamLogoUrl);
    teamLogoUrl = null;
  }
  teamLogoUrl =
    bytes && bytes.length
      ? URL.createObjectURL(new Blob([toArrayBuffer(bytes)], { type: "image/png" }))
      : null;
}

async function saveTeamName(): Promise<void> {
  if (!isTauri()) return;
  const name = app.querySelector<HTMLInputElement>("#team-name")?.value ?? "";
  try {
    team = await invoke<{ name: string; has_logo: boolean }>("v1_set_team_name", { name });
    teamNotice = team.name ? t("团队名称已保存。") : t("已恢复默认名称。");
  } catch (error) {
    teamNotice = displayError(error);
  }
  render();
}

async function chooseTeamLogo(): Promise<void> {
  if (!isTauri()) return;
  try {
    const picked = await openFileDialog({
      multiple: false,
      filters: [{ name: t("图片"), extensions: ["png", "jpg", "jpeg"] }],
    });
    if (!picked || typeof picked !== "string") return;
    const source = new Uint8Array(await invoke<number[]>("v1_read_image_file", { path: picked }));
    const cropped = await cropSquare(source, 256);
    await invoke("v1_set_team_logo", { bytes: Array.from(cropped) });
    team.has_logo = true;
    setTeamLogo(cropped);
    teamNotice = t("团队 Logo 已保存。");
  } catch (error) {
    teamNotice = displayError(error);
  }
  render();
}

async function clearTeamLogo(): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_clear_team_logo");
    team.has_logo = false;
    setTeamLogo(null);
    teamNotice = t("团队 Logo 已移除。");
  } catch (error) {
    teamNotice = displayError(error);
  }
  render();
}

/// Owner-only; the crop keeps the PNG small enough for the 96 KiB wire and storage cap.
async function chooseGroupAvatar(): Promise<void> {
  if (!isTauri() || !groupChat.groupId) return;
  try {
    const picked = await openFileDialog({
      multiple: false,
      filters: [{ name: t("图片"), extensions: ["png", "jpg", "jpeg"] }],
    });
    if (!picked || typeof picked !== "string") return;
    const source = new Uint8Array(await invoke<number[]>("v1_read_image_file", { path: picked }));
    const cropped = await cropAvatarInteractively(source, {
      title: t("调整群头像"),
      hint: t("拖动图片调整位置，滚轮或滑块缩放；群头像会压缩到 96 KiB 以内再发送。"),
      maxBytes: 96 * 1024,
    });
    if (!cropped) return;
    await invoke("v1_set_group_avatar", { groupId: groupChat.groupId, bytes: Array.from(cropped) });
    await groupChat.loadAvatar();
  } catch (error) {
    groupChat.notify(displayError(error));
  }
}

async function clearGroupAvatar(): Promise<void> {
  if (!isTauri() || !groupChat.groupId) return;
  try {
    await invoke("v1_set_group_avatar", { groupId: groupChat.groupId, bytes: [] });
    await groupChat.loadAvatar();
  } catch (error) {
    groupChat.notify(displayError(error));
  }
}

async function searchGroups(): Promise<void> {
  if (!isTauri()) return;
  const query = app.querySelector<HTMLInputElement>("#group-search-name")?.value.trim() ?? "";
  if (!query) {
    groupSearchStatus = t("请输入群名关键词");
    groupSearchHits = [];
    paintGroupSearch();
    return;
  }
  groupSearchBusy = true;
  groupSearchHits = [];
  groupSearchStatus = t("正在向已确认联系人查询…");
  paintGroupSearch();
  try {
    groupSearchHits = await invoke<GroupSearchHit[]>("v1_search_groups", { query });
    groupSearchStatus = groupSearchHits.length
      ? t("找到 {n} 个群", { n: groupSearchHits.length })
      : t("没有找到匹配的群；需要联系人同时在线。");
  } catch (error) {
    groupSearchStatus = displayError(error);
  }
  groupSearchBusy = false;
  paintGroupSearch();
}

async function requestJoin(groupId: string, name: string, owner: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_request_join_group", { groupId, name, owner });
    joinNotice = t("已向群主提交加入「{name}」的申请。", { name });
  } catch (error) {
    joinNotice = displayError(error);
  }
  await refreshJoinRequests();
}

async function refreshJoinRequests(): Promise<void> {
  if (!isTauri()) return;
  try {
    joinRequests = await invoke<{ incoming: JoinRequest[]; outgoing: JoinRequest[] }>(
      "v1_join_requests",
      {},
    );
  } catch {
    joinNotice = t("无法读取入群申请");
  }
  paintJoinRequests();
}

async function resolveJoin(id: string, accept: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_resolve_join_request", { id, accept });
    joinNotice = accept ? t("已同意加入，正在通知群成员。") : t("已拒绝该申请。");
  } catch (error) {
    joinNotice = displayError(error);
  }
  await refreshJoinRequests();
  await refreshContacts();
}

function paintJoinRequests(): void {
  const box = app.querySelector<HTMLElement>("#join-requests");
  if (!box) return;
  box.replaceChildren();
  if (!joinRequests.incoming.length && !joinRequests.outgoing.length && !joinNotice) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const heading = (text: string): HTMLElement => {
    const node = document.createElement("p");
    node.className = "file-meta";
    node.textContent = text;
    return node;
  };
  if (joinRequests.incoming.length) {
    box.append(heading(t("待处理的入群申请")));
    for (const request of joinRequests.incoming) {
      const row = document.createElement("div");
      row.className = "offer-card";
      const text = document.createElement("div");
      text.className = "offer-text";
      const title = document.createElement("div");
      title.className = "file-title";
      title.textContent = t("{name} 申请加入「{group}」", { name: request.applicant_name || request.applicant.slice(0, 12), group: request.group_name });
      const meta = document.createElement("small");
      meta.className = "file-meta";
      meta.textContent = new Date(request.created_at * 1000).toLocaleString();
      text.append(title, meta);
      const actions = document.createElement("div");
      actions.className = "file-actions";
      const accept = document.createElement("button");
      accept.className = "outline";
      accept.textContent = t("同意");
      accept.dataset.action = "accept-join";
      accept.dataset.id = request.id;
      const reject = document.createElement("button");
      reject.className = "linkish";
      reject.textContent = t("拒绝");
      reject.dataset.action = "reject-join";
      reject.dataset.id = request.id;
      actions.append(accept, reject);
      row.append(text, actions);
      box.append(row);
    }
  }
  if (joinRequests.outgoing.length) {
    box.append(heading(t("我提交的申请")));
    for (const request of joinRequests.outgoing) {
      const row = document.createElement("div");
      row.className = "offer-card";
      const title = document.createElement("div");
      title.className = "file-title";
      title.textContent = t("{group} · 等待群主处理", { group: request.group_name });
      row.append(title);
      box.append(row);
    }
  }
  if (joinNotice) {
    const note = document.createElement("p");
    note.setAttribute("role", "status");
    note.textContent = joinNotice;
    box.append(note);
  }
}

function paintGroupSearch(): void {
  const status = app.querySelector<HTMLElement>("#group-search-status");
  const list = app.querySelector<HTMLUListElement>("#group-search-results");
  if (status) status.textContent = groupSearchStatus;
  if (!list) return;
  list.replaceChildren();
  for (const hit of groupSearchHits) {
    const item = document.createElement("li");
    const title = document.createElement("span");
    title.className = "contact-title";
    title.textContent = t("{name} · {n} 人 · 群主 {owner}…", { name: hit.name, n: hit.member_count, owner: hit.owner.slice(0, 12) });
    item.append(title);
    const actions = document.createElement("div");
    actions.className = "contact-actions";
    const button = document.createElement("button");
    button.className = "outline";
    button.textContent = t("申请加入");
    button.dataset.action = "join-group";
    button.dataset.group = hit.group_id;
    button.dataset.name = hit.name;
    button.dataset.owner = hit.owner;
    button.disabled = !hit.owner_known;
    button.title = hit.owner_known
      ? t("向群主发送加入申请")
      : t("群主不在本机已确认联系人中，无法直接申请");
    actions.append(button);
    item.append(actions);
    list.append(item);
  }
}

/* ---------- contacts page: sidebar sections + card lists ---------- */

function presenceDot(fingerprint: string, label = true): string {
  const online = presence.get(fingerprint) === true;
  return (
    `<span class="presence-dot ${online ? "online" : ""}" title="${online ? t("在线：局域网可见或地址可连接") : t("离线：当前不可达")}" aria-label="${online ? t("在线") : t("离线")}"></span>` +
    (label ? `<span class="presence-text">${online ? t("在线") : t("离线")}</span>` : "")
  );
}

function contactInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : "?";
}

function sideContactRow(contact: Contact): string {
  const name = contact.remark || contact.display_name;
  const sub = contact.username ? `@${contact.username}` : shortId(contact.fingerprint);
  return `<li><button class="side-row" data-action="open-direct" data-peer="${contact.fingerprint}" data-name="${escapeText(name)}" title="${escapeText(name)}">
    <span class="av av-32">${escapeText(contactInitial(name))}</span>
    <span class="side-row-body"><strong>${escapeText(name)}${contact.trust_state === "verified" ? presenceDot(contact.fingerprint, false) : ""}</strong><small>${escapeText(sub)}${contact.trust_state === "verified" ? "" : t(" · 待确认")}</small></span>
  </button></li>`;
}

/// Sidebar actions for the moments page (方案 C): no top-bar buttons; reminder
/// settings and archive live at the bottom of the sidebar and are forwarded to
/// the embedded moments iframe through postMessage.
function momentsSidebarView(): string {
  return `<div class="moments-side-actions">
    <button data-action="moments-remind" title="${t("提醒设置")}">${icon("momentsBell")}<span>${t("提醒设置")}</span></button>
    <button data-action="moments-refresh" title="${t("刷新")}">${icon("momentsRefresh")}<span>${t("刷新")}</span></button>
    <button data-action="moments-archive" title="${t("归档")}">${icon("momentsArchive")}<span>${t("归档")}</span></button>
  </div>`;
}

function sideGroupRow(group: Group): string {
  return `<li><button class="side-row" data-action="open-group" data-group="${group.id}" data-name="${escapeText(group.name)}" title="${escapeText(group.name)}">
    <span class="av av-32 av-group">${t("群")}</span>
    <span class="side-row-body"><strong>${escapeText(group.name)}</strong><small>${t("{n} 位成员", { n: group.member_count })}</small></span>
  </button></li>`;
}

function sideContactsInner(): string {
  const friends = contactsCache.length
    ? contactsCache.map(sideContactRow).join("")
    : `<li class="side-list-empty">${t("还没有好友，去「添加联系人」发现同网段同事。")}</li>`;
  // Grouping lives in the right pane (filter chips + card badges); the
  // sidebar keeps only the flat friend list so it stays calm.
  return `<li><button class="side-row" data-action="open-self"><span class="av av-32">${t("我")}</span><span class="side-row-body"><strong>${t("自己")}</strong><small>${t("本地自聊")}</small></span></button></li>${friends}`;
}

function contactSidebarView(): string {
  const verified = contactsCache.filter((contact) => contact.trust_state === "verified");
  const groupsHtml = groups.length
    ? groups.map(sideGroupRow).join("")
    : `<li class="side-list-empty">${t("还没有群聊。")}</li>`;
  const requests = incomingRequests.length
    ? `<div class="side-section" id="side-requests">
      <div class="side-section-head"><span>${t("待处理申请")}</span><small>${incomingRequests.length}</small></div>
      <ul class="side-list">${incomingRequests
        .map(
          (request) => `<li class="side-row request-row" data-id="${request.id}">
        <span class="av av-32">${escapeText(contactInitial(request.nickname || request.peer.slice(0, 4)))}</span>
        <span class="side-row-body"><strong>${escapeText(request.nickname || request.peer.slice(0, 8))}</strong><small>${escapeText(request.reason || t("请求添加好友"))}</small></span>
        <span class="request-actions"><button class="outline" data-action="accept-request" data-id="${request.id}">${t("接受")}</button><button class="linkish" data-action="reject-request" data-id="${request.id}">${t("拒绝")}</button></span>
      </li>`,
        )
        .join("")}</ul>
    </div>`
    : "";
  const folded = (key: string) => sidebarGroupsCollapsed.has(key);
  return `${requests}<div class="side-section">
      <div class="side-section-head"><button class="side-section-toggle" data-action="toggle-sidebar-group" data-group="friends" aria-expanded="${!folded("friends")}">${folded("friends") ? "▸" : "▾"} ${t("好友")}</button><small id="side-contact-count">${verified.length}</small></div>
      <ul id="side-contacts" class="side-list" ${folded("friends") ? "hidden" : ""}>
        ${sideContactsInner()}
      </ul>
    </div>
    <div class="side-section">
      <div class="side-section-head"><button class="side-section-toggle" data-action="toggle-sidebar-group" data-group="groups" aria-expanded="${!folded("groups")}">${folded("groups") ? "▸" : "▾"} ${t("群聊")}</button><small id="side-group-count">${groups.length}</small></div>
      <ul id="side-groups" class="side-list" ${folded("groups") ? "hidden" : ""}>${groupsHtml}</ul>
    </div>`;
}

function contactCardRow(contact: Contact, removedView = false): string {
  const name = contact.remark || contact.display_name;
  const verified = contact.trust_state === "verified";
  const meta = [
    contact.username ? `@${contact.username}` : null,
    `QBird ID ${shortId(contact.fingerprint)}`,
    contact.category ? t("分组 {name}", { name: contact.category }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const hidden = hiddenConversationIds("direct").has(contact.fingerprint);
  const chipLabel = hidden ? t("已隐藏") : removedView ? (contactChip === "removed_in" ? t("被删除") : t("已删除")) : "";
  return `<li class="contact-card contact-row${removedView || hidden ? " unreachable" : ""}" draggable="true" data-fingerprint="${escapeText(contact.fingerprint)}" data-name="${escapeText(contact.display_name)}" data-trust="${escapeText(contact.trust_state)}" title="${escapeText(t("拖到「群聊」里的群可邀请入群"))}">
    <span class="av av-44">${escapeText(contactInitial(name))}</span>
    <div class="contact-card-body">
      <div class="contact-card-title"><strong>${escapeText(name)}</strong>${verified ? presenceDot(contact.fingerprint) : ""}${chipLabel ? `<span class="chip">${chipLabel}</span>` : `<span class="chip ${verified ? "chip-ok" : "chip-warn"}">${verified ? t("已添加") : t("待确认")}</span>`}</div>
      ${contact.remark && contact.remark !== contact.display_name ? `<div class="contact-card-sub">${t("昵称 {name}", { name: escapeText(contact.display_name) })}</div>` : ""}
      <div class="contact-card-sub">${escapeText(meta)}</div>
      <details class="contact-card-more"><summary>${t("备注与分组")}</summary>
        <div class="probe-row">
          <input type="text" maxlength="64" placeholder="${escapeText(t("备注"))}" value="${escapeText(contact.remark ?? "")}" data-remark-for="${escapeText(contact.fingerprint)}" aria-label="${escapeText(t("联系人备注"))}">
          <input type="text" maxlength="64" placeholder="${escapeText(t("分组"))}" value="${escapeText(contact.category ?? "")}" data-category-for="${escapeText(contact.fingerprint)}" aria-label="${escapeText(t("联系人分组"))}">
          <button class="outline" data-action="save-contact-profile" data-peer="${contact.fingerprint}">${t("保存")}</button>
        </div>
      </details>
    </div>
    <div class="contact-card-actions">
      ${
        removedView
          ? `<button class="outline" data-action="open-direct" data-peer="${escapeText(contact.fingerprint)}" data-name="${escapeText(name)}">${t("查看消息")}</button><button class="outline" data-action="readd-contact" data-peer="${escapeText(contact.fingerprint)}" data-name="${escapeText(name)}">${t("重新添加")}</button>${hidden ? `<button class="outline" data-action="unhide-contact" data-peer="${escapeText(contact.fingerprint)}">${t("恢复显示")}</button>` : ""}`
          : verified
            ? `<button class="outline" data-action="open-direct" data-peer="${contact.fingerprint}" data-name="${escapeText(name)}">${t("发消息")}</button>${hidden ? `<button class="outline" data-action="unhide-contact" data-peer="${escapeText(contact.fingerprint)}">${t("恢复显示")}</button>` : ""}`
            : `<button class="outline" data-action="accept-contact" data-peer="${escapeText(contact.fingerprint)}">${t("接受")}</button><button class="linkish" data-action="decline-contact" data-peer="${escapeText(contact.fingerprint)}">${t("删除")}</button>`
      }
    </div>
  </li>`;
}

function groupCardRow(group: Group): string {
  const hidden = hiddenConversationIds("group").has(group.id);
  return `<li class="contact-card${hidden ? " unreachable" : ""}" data-group-drop="${group.id}">
    <span class="av av-44 av-group">${t("群")}</span>
    <div class="contact-card-body">
      <div class="contact-card-title"><strong>${escapeText(group.name)}</strong>${group.is_owner ? `<span class="chip">${t("我创建的")}</span>` : ""}${hidden ? `<span class="chip">${t("已隐藏")}</span>` : ""}</div>
      <div class="contact-card-sub">${t("{n} 位成员", { n: group.member_count })} · ${escapeText(group.last_body || t("暂无消息"))}</div>
    </div>
    <div class="contact-card-actions">
      <button class="outline" data-action="open-group" data-group="${group.id}" data-name="${escapeText(group.name)}">${t("打开群聊")}</button>
      ${hidden ? `<button class="outline" data-action="unhide-group" data-group="${group.id}">${t("恢复显示")}</button>` : ""}
    </div>
  </li>`;
}

function groupTabView(): string {
  return `<section class="contact-group-pane">
    <ul id="groups-list" class="contact-cards"></ul>
    <div id="group-archive-box" class="probe-box" hidden><h3 id="group-archive-title"></h3><p class="hint" id="group-archive-hint"></p><ul id="group-archive-list" class="discovery-results"></ul></div>
    <div class="probe-box" id="group-invite-box"><h3>${t("群聊邀请")}</h3><div id="group-invitations"></div></div>
    <div class="probe-box"><h3>${t("新建群聊")}</h3>
      <label for="group-name">${t("群聊名称")}</label><input id="group-name" type="text" maxlength="128" placeholder="${escapeText(t("例如：项目组"))}">
      <div id="group-members-pick" class="group-pick"></div>
      <button class="outline" data-action="create-group">${t("创建群聊")}</button>
      <p id="group-create-status" aria-live="polite"></p>
      <small>${t("只能邀请已确认联系人；新成员只能看到加入之后的消息。也可以把左侧好友拖到群卡片上邀请。")}</small>
    </div>
    <div class="probe-box"><h3>${t("加入与设置")}</h3>
      <label><input id="auto-join-groups" type="checkbox" ${autoJoinGroups ? "checked" : ""}> ${t("被拉进群时自动加入")}</label>
      <div id="join-requests"></div>
      <label for="group-search-name">${t("按群名搜索并申请加入")}</label>
      <div class="probe-row"><input id="group-search-name" type="text" maxlength="64" placeholder="${escapeText(t("群名关键词"))}"><button class="outline" data-action="search-groups" ${groupSearchBusy ? "disabled" : ""}>${t("搜索")}</button></div>
      <p id="group-search-status" role="status">${escapeText(groupSearchStatus)}</p>
      <ul id="group-search-results" class="discovery-results"></ul>
      <small>${t("只会向已确认且有地址的联系人查询；申请直接发给群主。对方离线时不保证送达。")}</small>
    </div>
  </section>`;
}

function contactsPageView(): string {
  const verified = contactsCache.filter((contact) => contact.trust_state === "verified").length;
  const removedCount = removedContacts.length;
  const leftCount = leftGroups.filter((g) => (g.exit_kind || "left") === "left").length;
  const kickedCount = leftGroups.filter((g) => g.exit_kind === "kicked").length;
  // Hidden is a per-conversation flag, not a separate bucket: hidden rows stay
  // in their normal/archive list with a 已隐藏 badge and a 恢复显示 action.
  const directChips = [
    ["active", t("正常"), verified],
    ["removed_out", t("已删除"), removedCount],
    ["removed_in", t("被删除"), removedCount],
  ];
  const groupChips = [
    ["active", t("正常"), groups.length],
    ["left", t("已退出"), leftCount],
    ["kicked", t("被移出"), kickedCount],
    ["dissolved", t("已解散"), dissolvedGroups.length],
  ];
  const chips = contactTab === "direct" ? directChips : groupChips;
  return `<section class="contacts-page">
    <header class="contacts-head">
      <div>
        <span class="eyebrow">${t("CONTACTS / 通讯录")}</span>
        <h2>${t("通讯录")}</h2>
        <p>${t("联系人保存在本机；添加对方需要对方同意，双方确认后才能互发消息。")}</p>
      </div>
      <div class="contacts-head-right">
        <div class="segmented" role="tablist" aria-label="${escapeText(t("联系人与群聊"))}">
          <button role="tab" class="${contactTab === "direct" ? "active" : ""}" data-action="contact-tab" data-tab="direct" aria-selected="${contactTab === "direct"}">${t("单聊 · {n}", { n: verified })}</button>
          <button role="tab" class="${contactTab === "group" ? "active" : ""}" data-action="contact-tab" data-tab="group" aria-selected="${contactTab === "group"}">${t("群聊 · {n}", { n: groups.length })}</button>
        </div>
        <button class="icon-btn" data-action="toggle-contact-settings" title="${escapeText(t("通讯录设置"))}" aria-label="${escapeText(t("通讯录设置"))}">${icon("settings")}</button>
      </div>
    </header>
    <div class="contact-chips" role="tablist" aria-label="${escapeText(t("状态筛选"))}">
      ${chips.map(([key, label, count]) => `<button class="contact-chip${contactChip === key ? " active" : ""}" data-action="contact-chip" data-chip="${key}">${label}<span class="chip-n">${count}</span></button>`).join("")}
    </div>
    <div class="contacts-body" id="contacts-body">
    ${
      contactTab === "direct"
        ? `<div class="contacts-toolbar">
        <input id="contact-search" type="search" maxlength="64" placeholder="${escapeText(t("搜索用户名、昵称或备注"))}" value="${escapeText(contactQuery)}" aria-label="${escapeText(t("搜索联系人"))}">
        <button class="outline" data-action="contacts-add">${t("添加联系人")}</button>
      </div>
      ${contactGroupFilterRow()}
      <p id="contacts-status" role="status" aria-live="polite"></p>
      <ul id="contacts-list" class="contact-cards"></ul>`
        : `<p id="contacts-status" role="status" aria-live="polite"></p>${groupTabView()}`
    }
    </div>
    ${contactSettingsOpen ? contactSettingsDrawer() : ""}
  </section>`;
}

/// The contacts settings drawer (right side sheet): friend verification, the
/// request list and group management, so they stop crowding the main column.
function contactSettingsDrawer(): string {
  const requests = incomingRequests.length
    ? incomingRequests
        .map(
          (request) => `<li class="settings-request">
            <span class="settings-request-name"><b>${escapeText(request.nickname || request.peer.slice(0, 8))}</b><small>${escapeText(request.reason || t("请求添加好友"))}</small></span>
            <span class="settings-request-actions"><button class="outline" data-action="accept-request" data-id="${request.id}">${t("接受")}</button><button class="linkish" data-action="reject-request" data-id="${request.id}">${t("拒绝")}</button></span>
          </li>`,
        )
        .join("")
    : `<li class="settings-empty">${t("暂无待处理申请")}</li>`;
  return `<aside class="settings-drawer" role="dialog" aria-label="${escapeText(t("通讯录设置"))}">
    <div class="settings-drawer-head"><b>${t("通讯录设置")}</b><button class="linkish" data-action="toggle-contact-settings">${t("关闭")}</button></div>
    <div class="settings-drawer-body">
      <div class="settings-section">${t("好友与验证")}</div>
      <label class="settings-row"><span><b>${t("加好友需要对方验证")}</b><small>${t("开启后，添加你为好友需先发送申请")}</small></span><input type="checkbox" ${autoAcceptContacts ? "" : "checked"} data-action="toggle-contact-sync"></label>
      <div class="settings-section">${t("好友申请列表")}</div>
      <ul class="settings-requests">${requests}</ul>
      <div class="settings-section">${t("群聊")}</div>
      <label class="settings-row"><span><b>${t("被拉进群时自动加入")}</b><small>${t("关闭后，被邀请的群需要你确认")}</small></span><input type="checkbox" ${autoJoinGroups ? "checked" : ""} data-action="toggle-auto-join" data-inline=""></label>
      <div class="settings-section">${t("分组管理")}</div>
      <p class="settings-hint">${t("在好友卡片的「备注与分组」里填写分组即可归组；右侧可按分组筛选。")}</p>
    </div>
  </aside>`;
}

/// Right-pane grouping UX: a compact filter row above the contact cards, only
/// rendered when at least one verified contact carries a category. The left
/// sidebar stays a flat friend list.
function contactGroupFilterRow(): string {
  return `<div id="contact-group-filter" class="contact-group-filter" role="tablist" aria-label="${escapeText(t("按分组筛选"))}" hidden></div>`;
}

function paintContactGroupFilter(): void {
  const host = app.querySelector<HTMLElement>("#contact-group-filter");
  if (!host) return;
  const verified = contactsCache.filter((contact) => contact.trust_state === "verified");
  const categories = [...new Set(verified.map((c) => c.category).filter((c): c is string => !!c))];
  if (!categories.length) {
    contactGroupFilter = "";
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  if (contactGroupFilter && contactGroupFilter !== UNGROUPED_GROUP && !categories.includes(contactGroupFilter)) {
    contactGroupFilter = "";
  }
  host.hidden = false;
  const chip = (label: string, value: string, count: number): string =>
    `<button class="group-filter-chip${contactGroupFilter === value ? " active" : ""}" data-action="filter-contact-group" data-group="${escapeText(value)}">${escapeText(label)}<span class="chip-n">${count}</span></button>`;
  const parts = [
    chip(t("全部"), "", verified.length),
    ...categories.map((cat) => chip(cat, cat, verified.filter((c) => c.category === cat).length)),
  ];
  const ungrouped = verified.filter((c) => !c.category).length;
  if (ungrouped) parts.push(chip(t("未分组"), UNGROUPED_GROUP, ungrouped));
  host.innerHTML = parts.join("");
}

/// Hidden conversation ids per kind, from the last conversations snapshot, so
/// the chips show a live '已隐藏' count without a second round trip.
let lastConversations: Conversation[] = [];
function hiddenConversationIds(kind: "direct" | "group"): Set<string> {
  return new Set(
    lastConversations
      .filter((item) => item.kind === kind && item.hidden === true)
      .map((item) => item.id),
  );
}

/// The contacts head is fixed and the list scrolls under it; show a hairline only once
/// something is actually hidden behind it, so the card keeps its quiet resting look.
function watchContactsScroll(): void {
  const body = app.querySelector<HTMLElement>("#contacts-body");
  const head = app.querySelector<HTMLElement>(".contacts-head");
  if (!body || !head) return;
  const sync = (): void => {
    head.classList.toggle("stuck", body.scrollTop > 2);
  };
  body.addEventListener("scroll", sync, { passive: true });
  sync();
}

function paintContactsSidebar(): void {
  const friendList = app.querySelector<HTMLUListElement>("#side-contacts");
  const groupList = app.querySelector<HTMLUListElement>("#side-groups");
  const friendCount = app.querySelector<HTMLElement>("#side-contact-count");
  const groupCount = app.querySelector<HTMLElement>("#side-group-count");
  const verified = contactsCache.filter((contact) => contact.trust_state === "verified");
  if (friendCount) friendCount.textContent = String(verified.length);
  if (groupCount) groupCount.textContent = String(groups.length);
  if (friendList) friendList.innerHTML = sideContactsInner();
  if (groupList)
    groupList.innerHTML = groups.length
      ? groups.map(sideGroupRow).join("")
      : `<li class="side-list-empty">${t("还没有群聊。")}</li>`;
}

function paintContactCards(): void {
  const list = app.querySelector<HTMLUListElement>("#contacts-list");
  if (!list) return;
  // Never repaint under an active edit: the 4 s contacts poll would otherwise
  // replace the card markup mid-typing and throw away the remark/group input.
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest("#contacts-list") && active.matches("input, textarea, select")) return;
  const query = contactQuery.trim().toLowerCase();
  const matches = (contact: Contact): boolean =>
    !query ||
    contact.display_name.toLowerCase().includes(query) ||
    (contact.username ?? "").toLowerCase().includes(query) ||
    (contact.remark ?? "").toLowerCase().includes(query);

  const inGroup = (contact: Contact): boolean =>
    !contactGroupFilter ||
    (contactGroupFilter === UNGROUPED_GROUP ? !contact.category : contact.category === contactGroupFilter);

  // The chips split the direct tab into 正常 / 已删除 / 被删除. Hidden is only a
  // per-row badge inside those lists (a conversation can't be both normal and
  // hidden), so hidden rows stay where they are and offer 恢复显示.
  let rows: Contact[];
  if (contactChip === "removed_out" || contactChip === "removed_in") {
    // The backend does not tell us the removal direction per contact here; the
    // conversation rel_state does. Filter the tombstones to the requested side.
    const relByPeer = new Map(
      lastConversations.filter((item) => item.kind === "direct").map((item) => [item.id, item.rel_state] as const),
    );
    rows = removedContacts.filter(
      (contact) => matches(contact) && inGroup(contact) && relByPeer.get(contact.fingerprint) === contactChip,
    );
  } else {
    rows = contactsCache.filter((contact) => matches(contact) && inGroup(contact));
  }
  paintContactGroupFilter();
  const status = app.querySelector<HTMLElement>("#contacts-status");
  if (query && status) {
    status.textContent = rows.length ? `匹配 ${rows.length} 位联系人` : t("没有匹配的联系人");
  }
  if (!rows.length) {
    const emptyText =
      contactChip === "removed_out" ? t("没有你删除的联系人。")
        : contactChip === "removed_in" ? t("没有删除你的联系人。")
            : query ? t("没有匹配的联系人。") : t("还没有联系人，点右上角「添加联系人」去局域网用户页添加。");
    list.innerHTML = `<li class="contact-card-empty">${emptyText}</li>`;
    return;
  }
  list.innerHTML = rows.map((contact) => contactCardRow(contact, contactChip !== "active")).join("");
  for (const card of list.querySelectorAll<HTMLElement>(".contact-card[data-fingerprint]")) {
    card.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const fingerprint = card.dataset.fingerprint ?? "";
      const contact =
        contactsCache.find((c) => c.fingerprint === fingerprint) ??
        removedContacts.find((c) => c.fingerprint === fingerprint);
      if (!contact) return;
      const name = contact.remark || contact.display_name;
      const removed = contact.trust_state === "removed";
      const items: ContextItem[] = removed
        ? [
            { label: t("查看消息"), run: () => { page = "messages"; render(); void direct.open(fingerprint, name); } },
            { label: t("重新添加"), run: () => { void readdContact(fingerprint, name); } },
          ]
        : [
            {
              label: t("发消息"),
              run: () => {
                page = "messages";
                render();
                void direct.open(contact.fingerprint, name);
              },
            },
            {
              label: t("删除联系人"),
              danger: true,
              run: () => {
                void removeContact(contact, name);
              },
            },
          ];
      showContextMenu(event, items);
    });
  }
}

/// Presence is advisory: LAN-visible or the saved address accepts a connection.
async function refreshPresence(): Promise<void> {
  if (!isTauri()) return;
  try {
    const rows = await invoke<{ fingerprint: string; online: boolean }[]>("v1_contact_presence");
    const next = new Map(rows.map((row) => [row.fingerprint, row.online] as const));
    const changed =
      next.size !== presence.size ||
      rows.some((row) => presence.get(row.fingerprint) !== row.online);
    presence = next;
    if (!changed) {
      paintPresenceHeader();
      return;
    }
  } catch {
    return;
  }
  paintContactCards();
  paintContactsSidebar();
  paintPresenceHeader();
}

function paintPresenceHeader(): void {
  const peer = direct.peer;
  const online = !!peer && presence.get(peer) === true;
  const label = peer ? (online ? t("在线") : t("离线")) : "";
  // Header dot next to the contact name: green + pulsing when online, grey when
  // offline, hidden when no chat is open. The sidebar identity card shows the
  // matching 在线/离线 text.
  const dot = app.querySelector<HTMLElement>("#direct-header-presence");
  if (dot) {
    dot.hidden = !peer;
    if (peer) {
      dot.classList.toggle("online", online);
      dot.title = online ? t("在线：局域网可见或地址可连接") : t("离线：当前不可达");
    }
  }
  const text = app.querySelector<HTMLElement>("#direct-presence-text");
  if (text) text.textContent = label;
  direct.presenceLabel = label;
  const infoPresence = app.querySelector<HTMLElement>("#direct-info-presence");
  if (infoPresence) infoPresence.textContent = label;
}

async function acceptContact(peer: string): Promise<void> {
  try {
    await invoke("v1_accept_contact", { fingerprint: peer });
    contactNotice = t("已接受该联系人，双方现在可以互发消息。");
  } catch (error) {
    contactNotice = displayError(error);
  }
  await refreshContacts();
}

async function declineContact(peer: string): Promise<void> {
  if (!(await showConfirm(t("删除这条待确认的联系人请求？对方之后仍可再次添加你。")))) return;
  try {
    await invoke("v1_decline_contact", { fingerprint: peer });
    contactNotice = t("已移除待确认请求。");
  } catch (error) {
    contactNotice = displayError(error);
  }
  await refreshContacts();
}

/// Removes a confirmed contact from the address book; local chat history stays.
async function removeContact(contact: Contact, label: string): Promise<void> {
  if (!isTauri()) return;
  if (!(await showConfirm(`${t("删除联系人")}「${label}」？聊天记录会保留在本机。`))) return;
  try {
    await invoke("v1_remove_contact", { fingerprint: contact.fingerprint });
    contactNotice = `${t("已删除")}「${label}」`;
    await refreshContacts();
  } catch (error) {
    contactNotice = displayError(error);
  }
  if (page === "contacts") render();
}

/// Leaves or dissolves a group from the address book card context menu.
async function leaveGroupFromCard(group: Group): Promise<void> {
  const kind = await confirmGroupExit(group.is_owner, t, showConfirm);
  if (!kind) return;
  try {
    await invoke(groupExitCommand(kind), { groupId: group.id });
    contactNotice = t(kind === 'dissolve' ? "{name} 已解散" : "已退出「{name}」", { name: group.name });
    await refreshContacts();
  } catch (error) {
    contactNotice = displayError(error);
  }
  if (page === "contacts") render();
}

async function refreshContacts(): Promise<void> {
  if (!isTauri()) {
    const status = app.querySelector<HTMLElement>("#contacts-status");
    if (status) status.textContent = t("仅桌面应用支持联系人");
    return;
  }
  try {
    const [list, groupList, invites, groupSettings, left, removed, conversations, dissolved] = await Promise.all([
      invoke<Contact[]>("v1_list_contacts"),
      invoke<Group[]>("v1_list_groups"),
      invoke<GroupInvitation[]>("v1_group_invitations"),
      invoke<{ auto_join: boolean }>("v1_group_settings"),
      invoke<Group[]>("v1_list_left_groups"),
      invoke<Contact[]>("v1_list_removed_contacts").catch(() => [] as Contact[]),
      invoke<Conversation[]>("v1_list_conversations").catch(() => [] as Conversation[]),
      invoke<DissolvedGroup[]>("v1_list_dissolved_groups").catch(() => [] as DissolvedGroup[]),
    ]);
    contactsCache = list;
    groups = groupList;
    leftGroups = left;
    removedContacts = removed;
    lastConversations = conversations;
    dissolvedGroups = dissolved;
    groupInvites = invites;
    autoJoinGroups = groupSettings.auto_join;
    paintNavBadge();
    const status = app.querySelector<HTMLElement>("#contacts-status");
    if (status) {
      const verified = contactsCache.filter((contact) => contact.trust_state === "verified").length;
      const query = contactQuery.trim();
      const incoming = contactsCache.length - verified;
      status.textContent =
        contactNotice ||
        (contactsCache.length
          ? t("{added} 位已添加联系人{incoming}", {
              added: verified,
              incoming: incoming > 0 ? t(" · {n} 条待确认请求", { n: incoming }) : "",
            })
          : t("暂无联系人，可前往「局域网用户」添加。"));
      contactNotice = "";
    }
    paintContactsSidebar();
    paintContactCards();
    paintGroups(contactsCache);
    paintGroupInvitations();
    paintLeftGroups();
    paintGroupSearch();
    void refreshPresence();
    await refreshJoinRequests();
  } catch {
    const status = app.querySelector<HTMLElement>("#contacts-status");
    if (status) status.textContent = t("无法读取联系人");
  }
}

async function refreshGroupInvites(): Promise<void> {
  if (!isTauri()) return;
  try {
    const invites = await invoke<GroupInvitation[]>("v1_group_invitations");
    if (JSON.stringify(invites) !== JSON.stringify(groupInvites)) {
      groupInvites = invites;
      paintGroupInvitations();
      paintNavBadge();
    }
  } catch {
    /* keep the last list on a transient read failure */
  }
}

const deferredContactRequests = new Set<string>();
let contactRequestDialogOpen = false;
let contactRequestsRefreshing = false;
let contactRequestsSyncing = false;

function showContactRequest(request: ContactRequest): void {
  contactRequestDialogOpen = true;
  const backdrop = document.createElement("div");
  backdrop.className = "close-dialog-backdrop";
  backdrop.innerHTML = `<section class="close-dialog" role="dialog" aria-modal="true" aria-labelledby="incoming-contact-title">
    <h2 id="incoming-contact-title">好友申请</h2><p class="request-name"></p><p class="request-reason" style="white-space:pre-wrap;overflow-wrap:anywhere;margin-top:10px"></p>
    <p class="request-error" role="alert"></p><div class="close-dialog-actions"><button class="outline" data-later>稍后处理</button><button class="outline" data-reject>拒绝</button><button class="outline" data-accept>同意</button></div></section>`;
  backdrop.querySelector<HTMLElement>(".request-name")!.textContent =
    `${request.nickname || request.peer.slice(0, 8)}${request.username ? " @" + request.username : ""} 请求添加你为好友`;
  backdrop.querySelector<HTMLElement>(".request-reason")!.textContent =
    `验证信息：${request.reason || ""}`;
  const close = (): void => {
    document.removeEventListener("qbird:lock", close);
    backdrop.remove();
    contactRequestDialogOpen = false;
  };
  document.addEventListener("qbird:lock", close);
  backdrop.querySelector<HTMLButtonElement>("[data-later]")!.onclick = () => {
    deferredContactRequests.add(request.id);
    close();
  };
  const respond = async (accept: boolean): Promise<void> => {
    for (const button of backdrop.querySelectorAll<HTMLButtonElement>("button"))
      button.disabled = true;
    try {
      await invoke("v1_respond_contact_request", { id: request.id, accept });
      close();
      await refreshContacts();
      await refreshContactRequests();
    } catch (error) {
      backdrop.querySelector<HTMLElement>(".request-error")!.textContent = displayError(error);
      for (const button of backdrop.querySelectorAll<HTMLButtonElement>("button"))
        button.disabled = false;
    }
  };
  backdrop.querySelector<HTMLButtonElement>("[data-reject]")!.onclick = () => {
    void respond(false);
  };
  backdrop.querySelector<HTMLButtonElement>("[data-accept]")!.onclick = () => {
    void respond(true);
  };
  document.body.append(backdrop);
  backdrop.querySelector<HTMLButtonElement>("[data-accept]")!.focus();
}

async function refreshContactRequests(): Promise<void> {
  if (!isTauri()) return;
  if (contactRequestsRefreshing) return;
  contactRequestsRefreshing = true;
  try {
    const [incoming, outgoing] = await Promise.all([
      invoke<ContactRequest[]>("v1_contact_requests", { direction: "in" }),
      invoke<ContactRequest[]>("v1_contact_requests", { direction: "out" }),
    ]);
    const pendingIn = incoming.filter((item) => item.status === "pending");
    const pendingOut = outgoing.filter((item) => item.status === "pending");
    if (JSON.stringify(pendingIn) !== JSON.stringify(incomingRequests)) {
      incomingRequests = pendingIn;
      if (page === "contacts") render();
    }
    outgoingRequests = pendingOut;
    const next = pendingIn.find((item) => !deferredContactRequests.has(item.id));
    if (next && !contactRequestDialogOpen && lockInitialized && !lockState.locked)
      showContactRequest(next);
    if (pendingOut.length && !contactRequestsSyncing) {
      contactRequestsSyncing = true;
      void invoke<boolean>("v1_sync_contact_requests")
        .then((changed) => {
          if (changed) {
            void refreshContacts();
            void refreshContactRequests();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          contactRequestsSyncing = false;
        });
    }
  } catch {
    /* keep the last list on a transient read failure */
  } finally {
    contactRequestsRefreshing = false;
  }
}

async function refreshDissolvedGroups(): Promise<void> {
  if (!isTauri()) return;
  try {
    const list = await invoke<DissolvedGroup[]>("v1_list_dissolved_groups");
    if (JSON.stringify(list) !== JSON.stringify(dissolvedGroups)) {
      dissolvedGroups = list;
      paintDissolvedGroups();
    }
  } catch {
    /* keep the last list */
  }
}

function paintDissolvedGroups(): void {
  if (contactTab === "group") paintGroupArchive();
}

/// Chip-driven archive list under the group tab: `left` (self exit), `kicked`
/// (removed by the owner) and `dissolved` groups each render here instead of
/// the old separate probe boxes. The active tab keeps using paintGroups().
function paintGroupArchive(): void {
  const box = app.querySelector<HTMLElement>("#group-archive-box");
  const list = app.querySelector<HTMLUListElement>("#group-archive-list");
  const title = app.querySelector<HTMLElement>("#group-archive-title");
  const hint = app.querySelector<HTMLElement>("#group-archive-hint");
  if (!box || !list || !title || !hint) return;
  const chip = contactChip;
  const isArchive = chip === "left" || chip === "kicked" || chip === "dissolved";
  box.hidden = !isArchive;
  const cards = app.querySelector<HTMLUListElement>("#groups-list");
  if (cards) cards.hidden = isArchive;
  if (!isArchive) return;
  title.textContent =
    chip === "dissolved" ? t("已解散的群聊") : chip === "kicked" ? t("被移出的群聊") : t("已退出的群聊");
  hint.textContent =
    chip === "dissolved"
      ? t("群主解散后成员都会被移出，本机记录保留；只有你主动删除才会清空，删除会同时删除已下载的群文件。")
      : chip === "kicked"
        ? t("被移出群聊后消息记录仍保留在本机，可随时查看或导出；重新申请入群后历史无缝衔接。")
        : t("退出后消息记录仍保留在本机，可随时查看或导出。");
  list.replaceChildren();
  const dissolvedChip = chip === "dissolved";
  const groupsInChip: (Group | DissolvedGroup)[] = dissolvedChip
    ? dissolvedGroups
    : leftGroups.filter((g) => (g.exit_kind || "left") === chip);
  if (!groupsInChip.length) {
    const empty = document.createElement("li");
    empty.textContent = dissolvedChip ? t("没有已解散的群聊。") : chip === "kicked" ? t("没有被移出的群聊。") : t("没有已退出的群聊。");
    list.append(empty);
    return;
  }
  for (const group of groupsInChip) {
    const item = document.createElement("li");
    const info = document.createElement("span");
    if (dissolvedChip) {
      const dissolved = group as DissolvedGroup;
      const when = dissolved.dissolved_at ? new Date(dissolved.dissolved_at * 1000).toLocaleDateString() : "";
      info.textContent = `${group.name} · 已解散${when ? ` · ${when}` : ""}`;
    } else {
      const left = group as Group;
      const meta = left.member_count ? ` · ${left.member_count} 人` : "";
      info.textContent = `${group.name}${meta} · ${chip === "kicked" ? "已移出" : "已退出"}`;
    }
    const open = document.createElement("button");
    open.className = "outline";
    open.textContent = t("查看历史");
    open.dataset.action = chip === "dissolved" ? "open-dissolved-group" : "open-left-group";
    open.dataset.group = group.id;
    open.dataset.name = group.name;
    item.append(info, open);
    if (hiddenConversationIds("group").has(group.id)) {
      const badge = document.createElement("span");
      badge.className = "chip";
      badge.textContent = t("已隐藏");
      item.append(badge);
      const show = document.createElement("button");
      show.className = "outline";
      show.textContent = t("恢复显示");
      show.dataset.action = "unhide-group";
      show.dataset.group = group.id;
      item.append(show);
    }
    if (chip === "dissolved") {
      const remove = document.createElement("button");
      remove.className = "linkish danger";
      remove.textContent = t("删除记录");
      remove.dataset.action = "delete-dissolved-group";
      remove.dataset.group = group.id;
      remove.dataset.name = group.name;
      item.append(remove);
    } else {
      const rejoin = document.createElement("button");
      rejoin.className = "outline";
      rejoin.textContent = t("重新申请入群");
      rejoin.dataset.action = "rejoin-left-group";
      rejoin.dataset.group = group.id;
      rejoin.dataset.name = group.name;
      item.append(rejoin);
    }
    list.append(item);
  }
}

async function respondContactRequest(id: string, accept: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_respond_contact_request", { id, accept });
    requestNotice = accept ? t("已接受好友申请。") : t("已拒绝好友申请。");
    incomingRequests = incomingRequests.filter((item) => item.id !== id);
    if (page === "contacts") paintContactsSidebar();
    await refreshContacts();
  } catch (error) {
    requestNotice = displayError(error);
  }
}

async function deleteDissolvedGroup(groupId: string, name: string): Promise<void> {
  if (!isTauri()) return;
  if (!(await showConfirm(`删除「${name}」的本地记录？消息与已下载的群文件都会被删除，无法恢复。`)))
    return;
  try {
    await invoke("v1_delete_group_history", { groupId });
    await refreshDissolvedGroups();
    if (page === "contacts") paintLeftGroups();
  } catch (error) {
    const status = app.querySelector<HTMLElement>("#contacts-status");
    if (status) status.textContent = displayError(error);
  }
}

async function refreshPrivacyState(): Promise<void> {
  if (!isTauri()) return;
  try {
    lanVisible = await invoke<boolean>("v1_lan_visibility");
    const sync = await invoke<{ auto_accept: boolean }>("v1_contact_sync_settings");
    contactRequestMode = sync.auto_accept ? "auto" : "ask";
  } catch {
    /* keep defaults */
  }
}

async function refreshNoticeState(): Promise<void> {
  if (!isTauri()) return;
  try {
    noticeSettings = await invoke<NoticeSettings>('v1_notice_settings');
  } catch { /* keep defaults */ }
  try {
    const value = await invoke<string | null>('v1_ui_pref', { key: 'ui_shake_receive' });
    shakeReceive = value !== 'off';
  } catch { /* keep default: enabled */ }
}

async function saveNoticeSettings(): Promise<void> {
  if (!isTauri()) return;
  const mode = (app.querySelector<HTMLSelectElement>('#notice-mode')?.value || 'popup') as NoticeMode;
  const raise = app.querySelector<HTMLInputElement>('#notice-raise')?.checked ?? false;
  const preview = app.querySelector<HTMLInputElement>('#notice-preview')?.checked ?? true;
  const dmAlert = (app.querySelector<HTMLSelectElement>('#notice-dm-alert')?.value || 'standard') as DmAlert;
  const inviteNotice = app.querySelector<HTMLInputElement>('#notice-invite')?.checked ?? true;
  try {
    noticeSettings = await invoke('v1_set_notice_settings', { mode, raiseWindow: raise, preview, dmAlert, inviteNotice: inviteNotice });
    noticeNotice = t('status.noticeSaved');
  } catch (error) {
    noticeNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function saveContactPrivacy(): Promise<void> {
  if (!isTauri()) return;
  const mode =
    app.querySelector<HTMLSelectElement>("#contact-request-mode")?.value === "auto"
      ? "auto"
      : "ask";
  const visible = app.querySelector<HTMLInputElement>("#lan-visible")?.checked ?? true;
  try {
    await invoke("v1_set_contact_sync", { autoAccept: mode === "auto" });
    lanVisible = await invoke<boolean>("v1_set_lan_visibility", { visible });
    contactRequestMode = mode;
    privacyNotice = t("status.saved");
  } catch (error) {
    privacyNotice = displayError(error);
  }
  if (page === "settings") render();
}

async function handleIncomingNotice(payload: {
  kind: "direct" | "group" | "invite" | "task";
  id: string;
  preview: string;
}): Promise<void> {
  if (payload.kind === "task") return; // task notices are handled by their own listener
  if (noticeSettings.mode === "off") return;
  if (payload.kind === "invite" && !noticeSettings.invite_notice) return;
  if (document.hasFocus()) return;
  // A muted conversation still counts unread badges; it just never raises a
  // popup, the taskbar or the tray. Reading the fresh list keeps the gate
  // honest even when the in-memory snapshot is stale.
  const list = await invoke<Conversation[]>('v1_list_conversations').catch(() => undefined);
  const conversation = list?.find((item) => item.kind === payload.kind && item.id === payload.id);
  if (conversation?.muted) return;
  let name = payload.kind === 'group' ? t('群消息') : payload.kind === 'invite' ? t('群聊邀请') : t('新的消息');
  if (payload.kind === 'direct') {
    const contact = contactsCache.find((item) => item.fingerprint === payload.id);
    if (contact) name = contact.remark || contact.display_name;
  } else {
    const group = groups.find((item) => item.id === payload.id);
    if (group) name = group.name;
  }
  // DM-only preference: restore the main window and jump into the conversation
  // instead of showing a passive notification. Groups always stay on the
  // standard notification path.
  if (payload.kind === 'direct' && noticeSettings.dm_alert === 'raise') {
    const inBackground = await invoke<boolean>('v1_main_window_in_background').catch(() => false);
    if (inBackground) {
      void invoke('v1_open_notice', { payload: { ...payload, name } }).catch(() => undefined);
      return;
    }
    // Window is visible but another app is in front: fall through to the passive
    // notification path so we never steal focus from what the user is doing.
  }

  void invoke('v1_flash_window').catch(() => undefined);
  void invoke('v1_flash_tray', { label: name }).catch(() => undefined);
  if (noticeSettings.mode === 'popup') {
    const preview = noticeSettings.preview ? payload.preview : t('发来一条消息');
    void invoke('v1_show_notice', { payload: { ...payload, name, preview } }).catch(() => undefined);
  }
  if (noticeSettings.raise_window) {
    const window = getCurrentWindow();
    await window.show().catch(() => undefined);
    await window.setFocus().catch(() => undefined);
  }
}

async function openFromNotice(payload: { kind: "direct" | "group" | "invite" | "note"; id: string }): Promise<void> {
  if (payload.kind === "note") {
    await openNotesWindow(payload.id);
    return;
  }
  if (payload.kind === "invite") {
    page = "contacts";
    render();
    await refreshContacts();
    return;
  }
  if (payload.kind === "direct") {
    const contact = contactsCache.find((item) => item.fingerprint === payload.id);
    direct.clear();
    groupChat.clear();
    selfOpen = false;
    page = "messages";
    render();
    await direct.open(
      payload.id,
      contact?.remark || contact?.display_name || payload.id.slice(0, 8),
    );
  } else {
    const group = groups.find((item) => item.id === payload.id);
    direct.clear();
    selfOpen = false;
    page = "messages";
    render();
    await groupChat.open(payload.id, group?.name || t("群聊"));
  }
}

function paintLeftGroups(): void {
  if (contactTab === "group") paintGroupArchive();
}

/// Grey badge on a retained (unreachable) conversation row, mirroring how
/// WeChat keeps exited groups and deleted contacts visible but muted.
function retainedBadge(relState: string): HTMLElement {
  const badge = document.createElement("em");
  badge.className = "retained-badge";
  badge.textContent =
    relState === "dissolved" ? t("已解散")
      : relState === "kicked" ? t("已移出")
        : relState === "left" ? t("已退出")
          : relState === "removed_in" ? t("联系已解除")
            : relState === "removed_out" ? t("已删除")
              : t("已隐藏");
  return badge;
}

/// Red count badge on the messages nav icon: pending group invitations.
function paintNavBadge(): void {
  const nav = app.querySelector<HTMLButtonElement>('button[data-page="messages"]');
  if (!nav) return;
  const existing = nav.querySelector<HTMLElement>(".nav-badge");
  const count = groupInvites.length;
  if (!count) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.textContent = count > 99 ? "99+" : String(count);
    return;
  }
  const badge = document.createElement("span");
  badge.className = "nav-badge";
  badge.textContent = count > 99 ? "99+" : String(count);
  nav.append(badge);
}

function paintGroupInvitations(): void {
  const host = app.querySelector<HTMLElement>("#group-invitations");
  if (!host) return;
  host.replaceChildren();
  const toggle = app.querySelector<HTMLInputElement>("#auto-join-groups");
  if (toggle) toggle.checked = autoJoinGroups;
  if (!groupInvites.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = t("没有待处理的邀请。");
    host.append(empty);
    return;
  }
  for (const invite of groupInvites) {
    const row = document.createElement("div");
    row.className = "group-invite";
    const text = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = invite.name;
    const meta = document.createElement("small");
    meta.textContent = `${invite.owner_name || t("群主")} 邀请你加入 · ${invite.member_count} 人`;
    text.append(title, meta);
    const accept = document.createElement("button");
    accept.className = "outline";
    accept.textContent = t("同意");
    accept.dataset.action = "accept-invite";
    accept.dataset.id = invite.id;
    const decline = document.createElement("button");
    decline.className = "linkish";
    decline.textContent = t("拒绝");
    decline.dataset.action = "decline-invite";
    decline.dataset.id = invite.id;
    const actions = document.createElement("div");
    actions.className = "group-invite-actions";
    actions.append(accept, decline);
    row.append(text, actions);
    host.append(row);
  }
  const notice = document.createElement("p");
  notice.className = "hint";
  notice.textContent = invitesNotice;
  host.append(notice);
}

function paintGroups(contacts: Contact[]): void {
  const list = app.querySelector<HTMLUListElement>("#groups-list");
  const pick = app.querySelector<HTMLElement>("#group-members-pick");
  if (list) {
    // Hidden groups stay in the active list with a 已隐藏 badge + 恢复显示
    // action; there is no separate hidden bucket.
    list.innerHTML = groups.length
      ? groups.map(groupCardRow).join("")
      : '<li class="contact-card-empty">还没有群聊，先在下方创建一个。</li>';
    for (const card of list.querySelectorAll<HTMLElement>("[data-group-drop]")) {
      card.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        const group = groups.find((g) => g.id === card.dataset.groupDrop);
        if (!group) return;
        showContextMenu(event, [
          { label: t('发消息'), run: () => { page = 'messages'; render(); void groupChat.open(group.id, group.name); } },
          { label: group.is_owner ? t('解散群聊') : t('退出群聊'), danger: true, run: () => { void leaveGroupFromCard(group); } },
        ]);
      });
    }
    for (const item of list.querySelectorAll<HTMLElement>("[data-group-drop]")) {
      const groupId = item.dataset.groupDrop ?? "";
      item.addEventListener("dragover", (event) => {
        event.preventDefault();
        item.classList.add("drop-target");
      });
      item.addEventListener("dragleave", () => item.classList.remove("drop-target"));
      item.addEventListener("drop", (event) => {
        event.preventDefault();
        item.classList.remove("drop-target");
        const fingerprint = event.dataTransfer?.getData("text/plain") ?? "";
        if (fingerprint) void addDroppedMember(groupId, fingerprint);
      });
    }
  }
  if (pick) {
    pick.replaceChildren();
    const verified = contacts.filter((contact) => contact.trust_state === "verified");
    if (!verified.length) {
      pick.textContent = t("需要先在发现页面确认至少一位联系人。");
    } else {
      for (const contact of verified) {
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.dataset.groupMember = contact.fingerprint;
        label.append(
          box,
          document.createTextNode(` ${contact.display_name}（${contact.fingerprint.slice(0, 8)}）`),
        );
        pick.append(label);
      }
    }
  }
  // The group tab renders either the active group cards or the chip-driven
  // archive list (left / kicked / dissolved); keep the two in step.
  paintGroupArchive();
}

/// Drag-and-drop invite from the contact list; the backend still enforces owner-only.
async function addDroppedMember(groupId: string, fingerprint: string): Promise<void> {
  if (!isTauri()) return;
  const status = app.querySelector<HTMLElement>("#group-create-status");
  try {
    await invoke("v1_add_group_member", { groupId, member: fingerprint });
    if (status) status.textContent = t("已邀请该联系人入群，正在通知成员。");
    await refreshContacts();
  } catch (error) {
    if (status) status.textContent = displayError(error);
  }
}

async function createGroup(): Promise<void> {
  const input = app.querySelector<HTMLInputElement>("#group-name");
  const status = app.querySelector<HTMLElement>("#group-create-status");
  if (!isTauri() || !input || !status) return;
  const name = input.value.trim();
  const members = [...app.querySelectorAll<HTMLInputElement>("input[data-group-member]:checked")]
    .map((node) => node.dataset.groupMember || "")
    .filter(Boolean);
  if (!name) {
    status.textContent = t("请输入群聊名称");
    return;
  }
  if (!members.length) {
    status.textContent = t("请至少选择一位已确认联系人");
    return;
  }
  try {
    const created = await invoke<Group>("v1_create_group", { name, members });
    input.value = "";
    for (const node of app.querySelectorAll<HTMLInputElement>("input[data-group-member]"))
      node.checked = false;
    status.textContent = t("群聊已创建；邀请会在对方在线时送达。");
    selfOpen = false;
    page = "messages";
    await groupChat.open(created.id, created.name);
  } catch (error) {
    status.textContent = displayError(error);
  }
}

/// ── QQ-style ＋ menu: quick group creation and add-friend dialogs ──

let sideModal: HTMLElement | null = null;
let friendModalTimer = 0;

function closeSideModal(): void {
  sideModal?.remove();
  sideModal = null;
  if (friendModalTimer) {
    window.clearInterval(friendModalTimer);
    friendModalTimer = 0;
  }
}

function sideModalShell(title: string, columns: boolean): { overlay: HTMLElement; body: HTMLElement } {
  closeSideModal();
  const overlay = document.createElement("div");
  overlay.className = "side-modal-overlay";
  const modal = document.createElement("div");
  modal.className = "side-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", title);
  const head = document.createElement("div");
  head.className = "side-modal-head";
  const label = document.createElement("strong");
  label.textContent = title;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "side-modal-close";
  close.textContent = "×";
  close.setAttribute("aria-label", t("关闭"));
  close.addEventListener("click", closeSideModal);
  head.append(label, close);
  modal.append(head);
  const body = document.createElement("div");
  body.className = columns ? "side-modal-columns" : "side-modal-body";
  modal.append(body);
  overlay.append(modal);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) closeSideModal();
  });
  document.body.append(overlay);
  sideModal = overlay;
  return { overlay, body };
}

/// 发起群聊：QQ 式两栏快速建群 — 左侧联系人勾选列表，右侧群名称 + 已选回显。
function openCreateGroupModal(): void {
  const { body } = sideModalShell(t("发起群聊"), true);
  const left = document.createElement("div");
  left.className = "side-modal-left";
  const search = document.createElement("input");
  search.type = "search";
  search.maxLength = 64;
  search.placeholder = t("搜索联系人");
  search.className = "side-modal-search";
  const list = document.createElement("div");
  list.className = "group-pick-list side-modal-list";
  left.append(search, list);

  const right = document.createElement("div");
  right.className = "side-modal-right";
  const rightHead = document.createElement("div");
  rightHead.className = "side-card-head";
  rightHead.textContent = t("发起群聊");
  const nameWrap = document.createElement("div");
  nameWrap.className = "side-modal-namewrap";
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = 64;
  nameInput.placeholder = t("群聊名称");
  nameInput.id = "side-group-name";
  nameWrap.append(nameInput);
  const chosen = document.createElement("div");
  chosen.className = "group-pick-chosen";
  const status = document.createElement("p");
  status.className = "hint";
  status.setAttribute("role", "status");
  const foot = document.createElement("div");
  foot.className = "group-pick-foot";
  const counter = document.createElement("small");
  counter.className = "group-members-hint";
  const buttons = document.createElement("div");
  buttons.className = "group-pick-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "outline group-pick-cancel";
  cancel.textContent = t("取消");
  cancel.addEventListener("click", closeSideModal);
  const done = document.createElement("button");
  done.type = "button";
  done.className = "outline group-pick-confirm";
  done.textContent = t("完成");
  buttons.append(cancel, done);
  foot.append(counter, buttons);
  right.append(rightHead, nameWrap, chosen, status, foot);
  body.append(left, right);

  const picked = new Set<string>();
  const renderChosen = (): void => {
    chosen.replaceChildren();
    if (!picked.size) {
      const hint = document.createElement("p");
      hint.className = "group-members-hint";
      hint.textContent = t("在左侧勾选要拉入群聊的联系人");
      chosen.append(hint);
      return;
    }
    for (const fingerprint of picked) {
      const contact = contactsCache.find((item) => item.fingerprint === fingerprint);
      const row = document.createElement("div");
      row.className = "group-pick-chosen-row";
      const name = document.createElement("span");
      name.textContent = contact ? contact.remark || contact.display_name : fingerprint.slice(0, 8);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "linkish";
      remove.textContent = t("移除");
      remove.addEventListener("click", () => {
        picked.delete(fingerprint);
        renderChosen();
        renderList();
        counter.textContent = `${t("已选择")} ${picked.size}`;
      });
      row.append(name, remove);
      chosen.append(row);
    }
  };
  const renderList = (): void => {
    const query = search.value.trim().toLowerCase();
    list.replaceChildren();
    const rows = contactsCache.filter(
      (contact) =>
        contact.trust_state === "verified" &&
        (!query ||
          contact.display_name.toLowerCase().includes(query) ||
          contact.fingerprint.startsWith(query)),
    );
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "side-empty";
      empty.textContent = t("没有匹配的联系人");
      list.append(empty);
    }
    for (const contact of rows) {
      const row = document.createElement("label");
      row.className = "group-pick-row";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = picked.has(contact.fingerprint);
      box.addEventListener("change", () => {
        if (box.checked) picked.add(contact.fingerprint);
        else picked.delete(contact.fingerprint);
        renderChosen();
        counter.textContent = `${t("已选择")} ${picked.size}`;
      });
      const name = document.createElement("span");
      name.className = "side-member-name";
      name.textContent = contact.remark || contact.display_name;
      row.append(box, name);
      list.append(row);
    }
    counter.textContent = `${t("已选择")} ${picked.size}`;
  };
  search.addEventListener("input", renderList);
  done.addEventListener("click", () => {
    const name = nameInput.value.trim();
    if (!name) {
      status.textContent = t("请输入群聊名称");
      return;
    }
    if (!picked.size) {
      status.textContent = t("请至少选择一位已确认联系人");
      return;
    }
    status.textContent = "";
    done.disabled = true;
    void (async () => {
      try {
        const created = await invoke<Group>("v1_create_group", { name, members: [...picked] });
        closeSideModal();
        workspace.notify(t("群聊已创建；邀请会在对方在线时送达。"));
        direct.clear();
        selfOpen = false;
        page = "messages";
        await groupChat.open(created.id, created.name);
      } catch (error) {
        done.disabled = false;
        status.textContent = displayError(error);
      }
    })();
  });
  if (!contactsCache.length) void refreshContacts().then(renderList);
  renderList();
  renderChosen();
  search.focus();
}

/// 添加朋友：搜索昵称/用户名 + 同网段未添加用户列表（复用发现页探测）。
function openAddFriendModal(): void {
  const { body } = sideModalShell(t("添加朋友"), false);
  const bar = document.createElement("div");
  bar.className = "side-modal-searchbar";
  const search = document.createElement("input");
  search.type = "search";
  search.maxLength = 64;
  search.placeholder = t("搜索昵称或用户名");
  search.id = "friend-modal-search";
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "outline";
  refresh.textContent = t("立即刷新");
  bar.append(search, refresh);
  const list = document.createElement("ul");
  list.className = "people side-modal-friends";
  list.id = "friend-modal-list";
  const status = document.createElement("p");
  status.className = "hint";
  status.setAttribute("role", "status");
  body.append(bar, list, status);

  const paintFriendList = (): void => {
    if (!sideModal) return;
    const query = search.value.trim().toLowerCase();
    const rows = lanPeople.filter(
      (person) =>
        !person.known &&
        (!query ||
          (person.nickname || "").toLowerCase().includes(query) ||
          (person.username || "").toLowerCase().includes(query) ||
          person.qbird_id.toLowerCase().includes(query)),
    );
    list.innerHTML = rows.length
      ? rows.map((person) => lanPersonRow(person, false)).join("")
      : `<li class="people-empty">${lanLoading ? t("正在识别同网段用户…") : t("暂未发现其他用户。请确认对方已启动 Qbird，且与本机在同一网段。")}</li>`;
  };
  refresh.addEventListener("click", () => {
    void refreshLanPeople(true).then(paintFriendList);
  });
  search.addEventListener("input", paintFriendList);
  void refreshLanPeople(true).then(paintFriendList);
  paintFriendList();
  // Adding a friend flips its `known` flag in the background poll; repaint
  // the dialog list until it is closed so the added row disappears.
  friendModalTimer = window.setInterval(paintFriendList, 1500);
}

/// Swap the app's content atomically. Assigning `innerHTML` tears the old tree
/// down before the new markup parses, which can paint an empty frame in between
/// — the flash seen when switching pages. Parsing into a detached `<template>`
/// and then calling `replaceChildren` closes that gap.
function setAppMarkup(markup: string): void {
  const template = document.createElement("template");
  template.innerHTML = markup;
  app.replaceChildren(template.content);
}

/// Tracks the last rendered view so an in-place re-render (e.g. a validation
/// notice while exporting conversations) keeps its scroll offset. Switching
/// tabs or pages produces a different key and intentionally starts at the top.
let lastRenderViewKey = "";

function render(): void {
  const viewKey = page === "settings" ? `settings:${settingsTab}` : page;
  const keepScroll = page === "settings" && viewKey === lastRenderViewKey;
  const savedScroll = keepScroll
    ? (app.querySelector<HTMLElement>(".workspace-doc")?.scrollTop ?? 0)
    : 0;
  lastRenderViewKey = viewKey;
  if (lockState.locked) {
    document.dispatchEvent(new Event("qbird:lock"));
    workspace.suspend();
    setAppMarkup(lockView());
    return;
  }
  workspace.resume();
  window.requestAnimationFrame(() => workspace.refreshLayout());
  if (!onboardingLoaded) {
    setAppMarkup(`<div class="boot">${t("boot.preparing")}</div>`);
    return;
  }
  if (isTauri() && onboarding && !onboarding.done) {
    paintOnboarding();
    return;
  }
  const current = pages[page];
  setAppMarkup(`
    <div class="shell">
      <aside class="rail" aria-label="${t("nav.mainNav")}">
        <button class="profile" data-page="profile" aria-label="${t("nav.profile")}" title="${t("nav.profile")}">${avatarMarkup()}</button>
        <nav class="rail-nav" aria-label="${t("nav.primary")}">
          <button data-page="messages" class="${page === "messages" ? "active" : ""}" aria-label="${t("nav.messages")}" title="${t("nav.messages")}">${icon("messages")}</button>
          <button data-page="contacts" class="${page === "contacts" ? "active" : ""}" aria-label="${t("nav.contacts")}" title="${t("nav.contacts")}">${icon("contacts")}</button>
          <button data-page="discover" class="${page === "discover" ? "active" : ""}" aria-label="${t("nav.discover")}" title="${t("nav.discover")}">${icon("discover")}</button>
          ${experiments.notes ? `<button data-action="open-notes" class="${page === "notes" ? "active" : ""}" aria-label="${t("nav.notes")}" title="${t("nav.notes")}">${icon("note")}</button>` : ""}
          ${experiments.tasks ? `<button data-action="open-tasks" class="${page === "tasks" ? "active" : ""}" aria-label="${t("nav.tasks")}" title="${t("nav.tasks")}">${icon("todo")}</button>` : ""}
          ${experiments.moments ? `<button data-action="open-moments" class="${page === "moments" ? "active" : ""}" aria-label="${t("nav.moments")}" title="${t("nav.moments")}">${icon("moments")}${momentsBadge ? `<span class="moments-dot" aria-hidden="true"></span>` : ""}</button>` : ""}
          ${experiments.qroost ? `<button data-action="open-qroost" class="${page === "qroost" ? "active" : ""}" aria-label="${t("nav.qroost")}" title="${t("nav.qroost")}">${icon("qroost")}</button>` : ""}
        </nav>
        <span class="rail-brand">Qbird</span>
        <button class="rail-bottom" data-action="lock-now" aria-label="${t("nav.lock")}" title="${t("nav.lock")}">${icon("lock")}</button>
        <button class="rail-bottom" data-action="menu" aria-label="${t("nav.more")}" aria-expanded="${menuOpen}" title="${t("nav.more")}">${icon("menu")}</button>
      </aside>
      ${menuOpen ? `<div class="menu" role="menu">${moreMenuHtml(t)}</div>` : ""}
      <aside class="sidebar">
        <div class="team"><span class="team-mark">${teamLogoUrl ? `<img class="team-logo" src="${escapeText(teamLogoUrl)}" alt="${escapeText(t("团队 Logo"))}">` : icon("spark")}</span><div><strong>${team.name ? escapeText(team.name) : "Qbird"}</strong><small>LOCAL NETWORK MESSENGER</small></div></div>
        <div class="side-heading"><div><span class="eyebrow">${current.eyebrow}</span><h1>${current.title()}</h1></div></div>
        ${page === "settings" || page === "about" ? `<div class="settings-links">${SETTINGS_TABS.map((tab) => `<button data-settings-tab="${tab.id}" class="${page === "settings" && settingsTab === tab.id ? "selected" : ""}">${tab.label()}</button>`).join("")}<button data-page="about" class="${page === "about" ? "selected" : ""}">${t("menu.about")}</button></div>` : page === "messages" ? `<div class="side-search"><input id="global-search" type="search" maxlength="200" placeholder="${t("side.searchAll")}" aria-label="${t("side.searchAll")}" value="${searchQuery.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"><button data-action="files-all" class="side-add" aria-label="${t("files.openAllHint")}" title="${t("files.openAllHint")}">${toolIcon("folder")}</button><button data-action="side-add" class="side-add" aria-label="${t("发起聊天")}" title="${t("发起聊天")}">＋</button></div><div id="search-results" class="search-hits" hidden></div><div id="conversation-list" class="conversation-list">${t("side.reading")}</div>` : page === "contacts" ? contactSidebarView() : page === "moments" ? momentsSidebarView() : ""}
        <div class="side-foot"><span class="dot"></span>${t("side.localDesktop")}</div>
      </aside>
      <main class="workspace${page === "settings" || page === "about" ? " workspace-doc" : ""}">
        ${page === "tasks" ? `<iframe class="inline-panel-frame" id="inlineTasksFrame" src="tasks.html" title="${escapeText(t("nav.tasks"))}"></iframe>`
          : page === "notes" ? `<iframe class="inline-panel-frame" id="inlineNotesFrame" src="notes.html" title="${escapeText(t("nav.notes"))}"></iframe>`
          : page === "moments" ? `<iframe class="inline-panel-frame" id="inlineMomentsFrame" src="moments.html" title="${escapeText(t("nav.moments"))}"></iframe>`
          : page === "qroost" ? `<iframe class="inline-panel-frame" id="inlineQroostFrame" src="qroost.html" title="${escapeText(t("nav.qroost"))}"></iframe>`
          : page === "messages" && groupChat.groupId ? groupChat.view() : page === "messages" && direct.peer ? direct.view() : page === "messages" && selfOpen ? selfChatView() : page === "discover" ? discoveryView() : page === "settings" ? settingsView() : page === "profile" ? profileView() : page === "contacts" ? contactsPageView() : page === "about" ? aboutView() : `<section class="empty"><div class="empty-mark">${icon("spark")}</div><h2>${current.heading()}</h2><p>${current.copy()}</p></section>`}
      </main>
    </div>`);
  if (savedScroll > 0) {
    const doc = app.querySelector<HTMLElement>(".workspace-doc");
    if (doc) doc.scrollTop = savedScroll;
  }
  if (page === "contacts") {
    watchContactsScroll();
    // Paint the cached contacts/groups synchronously so opening a drawer or
    // switching sidebar entries never flashes an empty pane while the async
    // refresh is in flight.
    paintContactsSidebar();
    paintContactCards();
    paintGroups(contactsCache);
    paintGroupInvitations();
    paintGroupArchive();
    paintGroupSearch();
    paintJoinRequests();
  }
  if (page === "discover") {
    paintLan();
    void refreshLanPeople();
  }
  if (page === "settings") {
    void refreshStorage();
    if (settingsTab === "workspace") void loadWorkspaceStickers();
  }
  if (page === "settings" && settingsTab === "debug") void refreshDebugReports();
  if (page === "profile") void refreshProfile();
  if (page === "messages") {
    void refreshConversations();
    paintSearchList();
    if (direct.peer) direct.render();
    if (groupChat.groupId) groupChat.render();
    if (selfOpen) {
      const input = app.querySelector<HTMLTextAreaElement>("#self-input");
      if (input) input.value = selfDraft;
      paintSelfMessages("bottom");
    }
  }
  applyComposerSettings();
  applyEmojiUI();
  paintNavBadge();
  paintPresenceHeader();
}

/// Inline tasks/notes pages are plain iframes loading the same HTML used by
/// the standalone windows, so all their Tauri commands keep working. Nothing
/// extra to mount — kept as a hook for future inline-specific wiring.
function mountInlinePanel(): void {
  // no-op by design
}

function paintDiscovery(): void {
  const status = app.querySelector<HTMLElement>("#discovery-status");
  const list = app.querySelector<HTMLUListElement>("#discovery-results");
  if (!status || !list) return;
  status.textContent = discoveryStatus;
  list.replaceChildren();
  for (const candidate of candidates) {
    const item = document.createElement("li");
    // mDNS data is untrusted; never insert it as HTML.
    const label = document.createElement("span");
    label.textContent = `${candidate.service_name}（未验证）`;
    item.append(label);
    for (const address of candidate.addresses) {
      const button = document.createElement("button");
      button.className = "outline";
      button.textContent = `探测 ${address}`;
      button.dataset.action = "probe-candidate";
      button.dataset.address = address;
      button.disabled = !isTauri() || probeBusy;
      item.append(button);
    }
    list.append(item);
  }
  const port = app.querySelector<HTMLInputElement>("#probe-port");
  const address = app.querySelector<HTMLInputElement>("#probe-address");
  if (port && document.activeElement !== port) port.value = probePort;
  if (address && document.activeElement !== address) address.value = manualAddress;
  const setText = (selector: string, value: string) => {
    const node = app.querySelector<HTMLElement>(selector);
    if (node) node.textContent = value;
  };
  setText("#probe-status", probeNotice);
  setText("#probe-message", probeMessage);
  setText("#local-fingerprint", fingerprint);
  setText("#remote-fingerprint", remoteFingerprint || t("暂无"));
  setText("#remote-target", observedAddress);
  setText("#selected-fingerprint", selectedFingerprint || t("请先选择探测结果"));
  const requests = app.querySelector<HTMLUListElement>("#probe-requests");
  if (requests) {
    requests.replaceChildren();
    for (const request of probeStatus.requests) {
      const item = document.createElement("li");
      item.textContent = `${request.remote_ip} · ${request.fingerprint}（未确认）`;
      const button = document.createElement("button");
      button.className = "outline";
      button.textContent = t("选择此指纹核对");
      button.dataset.action = "select-inbound";
      button.dataset.fingerprint = request.fingerprint;
      button.disabled = !isTauri() || probeBusy;
      item.append(button);
      requests.append(item);
    }
  }
  const start = app.querySelector<HTMLButtonElement>('button[data-action="probe-start"]');
  const stop = app.querySelector<HTMLButtonElement>('button[data-action="probe-stop"]');
  const manual = app.querySelector<HTMLButtonElement>('button[data-action="probe-manual"]');
  const selectOutbound = app.querySelector<HTMLButtonElement>(
    'button[data-action="select-outbound"]',
  );
  const confirm = app.querySelector<HTMLButtonElement>('button[data-action="confirm-contact"]');
  if (start) start.disabled = !isTauri() || probeBusy || probeStatus.port !== null;
  if (stop) stop.disabled = !isTauri() || probeBusy || probeStatus.port === null;
  if (manual) manual.disabled = !isTauri() || probeBusy;
  if (selectOutbound)
    selectOutbound.disabled =
      !isTauri() || probeBusy || !remoteFingerprint || remoteFingerprint === fingerprint;
  if (confirm && !isTauri()) confirm.disabled = true;
  if (port) port.disabled = !isTauri() || probeBusy || probeStatus.port !== null;
  if (address) address.disabled = !isTauri() || probeBusy;
}

async function refreshDiscovery(): Promise<void> {
  if (!isTauri() || page !== "discover" || discoveryLoading) return;
  discoveryLoading = true;
  try {
    candidates = await invoke<Candidate[]>("v1_discovery_snapshot");
    discoveryStatus = candidates.length
      ? `发现 ${candidates.length} 个候选服务`
      : t("暂未发现候选服务");
  } catch {
    candidates = [];
    discoveryStatus = t("局域网发现不可用，请检查网络和防火墙");
  } finally {
    discoveryLoading = false;
    if (page === "discover") paintDiscovery();
  }
}

async function refreshProbeStatus(): Promise<void> {
  if (!isTauri() || page !== "discover") return;
  try {
    probeStatus = await invoke<ProbeStatus>("v1_probe_status");
    probeNotice = probeStatus.running
      ? `聊天与探测监听中：TCP ${probeStatus.port}`
      : probeStatus.port !== null
        ? t("监听异常停止，请先停止再重试")
        : t("聊天与探测服务未启动");
  } catch {
    probeNotice = t("无法读取探测服务状态");
  }
  if (page === "discover") paintLan();
}

function lockView(): string {
  return `<div class="lock-screen"><section class="card lock-card" aria-label="${escapeText(t("应用已锁定"))}">
    <span class="eyebrow">LOCKED / 已锁定</span><h2>Qbird</h2>
    ${
      lockState.has_password
        ? '<label for="lock-password">应用锁密码</label><input id="lock-password" type="password" maxlength="128" autocomplete="current-password">'
        : "<p>此应用锁未设置密码，点击下方按钮返回。</p>"
    }
    <div class="probe-row"><button data-action="unlock" ${lockBusy ? "disabled" : ""}>解锁</button></div>
    <p id="lock-status" role="status">${lockNotice}</p>
    <small>应用锁只隐藏界面，不加密本地数据库。</small>
  </section></div>`;
}

async function initLock(): Promise<void> {
  if (!isTauri()) {
    lockInitialized = true;
    return;
  }
  try {
    lockState = await invoke<LockStatus>("v1_lock_status");
  } catch {
    lockNotice = t("status.lockReadErr2");
  }
  lockInitialized = true;
  if (lockState.locked) render();
}

async function lockNow(): Promise<void> {
  if (!isTauri()) return;
  try {
    lockState = await invoke<LockStatus>("v1_lock_now");
    lockNotice = "";
    render();
  } catch {
    /* Keep the current screen when the backend is unavailable. */
  }
}

/// Automatic locking prefers OS idle time, so Qbird still locks while unfocused or
/// minimized; the local activity clock is only a fallback when the system cannot report.
async function checkIdleLock(): Promise<void> {
  if (!lockInitialized || lockState.locked || lockState.idle_minutes <= 0) return;
  let idleSeconds: number | null = null;
  if (isTauri()) {
    try {
      idleSeconds = await invoke<number | null>("v1_system_idle_seconds");
    } catch {
      idleSeconds = null;
    }
  }
  const idle = idleSeconds ?? (Date.now() - lastActivity) / 1000;
  if (idle >= lockState.idle_minutes * 60) void lockNow();
}

async function unlockApp(): Promise<void> {
  if (!isTauri() || lockBusy) return;
  const password = app.querySelector<HTMLInputElement>("#lock-password")?.value ?? "";
  lockBusy = true;
  try {
    lockState = await invoke<LockStatus>("v1_unlock", { password: password || null });
    lockNotice = "";
    lastActivity = Date.now();
  } catch (error) {
    lockNotice = trError(error, t("解锁失败"));
  } finally {
    lockBusy = false;
    render();
  }
  if (!lockState.locked) void restoreWorkspace();
}

async function saveLockPassword(): Promise<void> {
  if (!isTauri() || lockBusy) return;
  const current = app.querySelector<HTMLInputElement>("#lock-current")?.value ?? "";
  const next = app.querySelector<HTMLInputElement>("#lock-new")?.value ?? "";
  lockBusy = true;
  try {
    lockState = await invoke<LockStatus>("v1_set_lock_password", {
      current: current || null,
      next,
    });
    lockNotice = next ? t("status.lockPwSaved") : t("status.lockPwRemoved");
  } catch (error) {
    lockNotice = trError(error, t("status.lockSaveErr"));
  } finally {
    lockBusy = false;
    if (page === "settings") render();
  }
}

async function saveLockIdle(): Promise<void> {
  if (!isTauri() || lockBusy) return;
  const input = app.querySelector<HTMLInputElement>("#lock-idle");
  const minutes = Number(input?.value ?? "0");
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 240) {
    lockNotice = t("status.idleRange");
    if (page === "settings") render();
    return;
  }
  lockBusy = true;
  try {
    lockState = await invoke<LockStatus>("v1_set_lock_idle", { minutes });
    lockNotice = minutes ? `无操作 ${minutes} 分钟后将自动锁定。` : t("空闲自动锁定已关闭。");
  } catch (error) {
    lockNotice = trError(error, t("status.idleSaveErr"));
  } finally {
    lockBusy = false;
    if (page === "settings") render();
  }
}

function scheduleSearch(): void {
  searchOffset = 0;
  searchHasMore = false;
  paintSearchList();
  if (searchTimer !== null) window.clearTimeout(searchTimer);
  if (!searchQuery.trim()) {
    searchHits = [];
    searchBusy = false;
    searchError = "";
    paintSearchList();
    return;
  }
  searchTimer = window.setTimeout(() => {
    void runSearch();
  }, 300);
}

async function runSearch(): Promise<void> {
  if (!isTauri()) return;
  const query = searchQuery.trim();
  if (!query) return;
  const sequence = ++searchSeq;
  searchBusy = true;
  searchError = "";
  paintSearchList();
  const [conversationKind, conversationId] = [null, null];
  try {
    const hits = await invoke<SearchHit[]>("v1_search_all", {
      query,
      category: "all",
      conversationKind,
      conversationId,
      limit: searchPageSize + 1,
      offset: searchOffset,
    });
    if (sequence === searchSeq) {
      searchHasMore = hits.length > searchPageSize;
      searchHits = hits.slice(0, searchPageSize);
    }
  } catch {
    if (sequence === searchSeq) {
      searchHits = [];
      searchError = t("搜索失败，请稍后重试");
    }
  } finally {
    if (sequence === searchSeq) {
      searchBusy = false;
      paintSearchList();
    }
  }
}

/// Reminder cards pinned at the top of the conversation list for pending
/// group invitations; the invitee must accept before joining (default mode).
function paintConversationInvites(list: HTMLElement): void {
  if (!isTauri() || demoMode) return;
  for (const invite of groupInvites) {
    const card = document.createElement("div");
    card.className = "conversation-invite";
    const title = document.createElement("strong");
    title.textContent = t("群聊邀请");
    const text = document.createElement("p");
    text.textContent = `${invite.owner_name || t("群主")} ${t("邀请你加入")}「${invite.name}」 · ${invite.member_count} ${t("位成员")}`;
    const actions = document.createElement("div");
    actions.className = "conversation-invite-actions";
    const accept = document.createElement("button");
    accept.className = "outline invite-accept";
    accept.textContent = t("同意");
    accept.dataset.action = "accept-invite";
    accept.dataset.id = invite.id;
    const decline = document.createElement("button");
    decline.className = "outline invite-decline";
    decline.textContent = t("拒绝");
    decline.dataset.action = "decline-invite";
    decline.dataset.id = invite.id;
    actions.append(accept, decline);
    card.append(title, text, actions);
    list.append(card);
  }
}

function paintSearchList(): void {
  const results = app.querySelector<HTMLElement>("#search-results");
  const list = app.querySelector<HTMLElement>("#conversation-list");
  if (!results || !list) return;
  const active = searchQuery.trim().length > 0;
  results.hidden = !active;
  list.hidden = active;
  results.replaceChildren();
  if (!active) return;
  if (searchBusy) {
    results.textContent = t("正在搜索…");
    return;
  }
  if (searchError) {
    results.textContent = searchError;
    return;
  }
  if (!searchHits.length) {
    results.textContent = t("没有匹配的消息");
    return;
  }
  for (const hit of searchHits) {
    const button = document.createElement("button");
    button.className = "search-hit";
    button.dataset.action = "open-hit";
    button.dataset.kind = hit.conversation_kind;
    button.dataset.id = hit.conversation_id;
    button.dataset.message = hit.message_id;
    button.dataset.name = hit.conversation_name;
    const head = document.createElement("strong");
    const kindLabel =
      hit.conversation_kind === "self"
        ? t("自聊")
        : hit.conversation_kind === "direct"
          ? t("单聊")
          : t("群聊");
    head.textContent = `${kindLabel} · ${hit.conversation_name}`;
    const body = document.createElement("span");
    body.textContent = `${hit.sender_name || ""}：${hit.body}`;
    const time = document.createElement("small");
    time.textContent = new Date(hit.created_at * 1000).toLocaleString();
    button.append(head, body, time);
    results.append(button);
  }
  const pager = document.createElement("div");
  pager.className = "search-pagination";
  const previous = document.createElement("button");
  previous.className = "outline";
  previous.textContent = t("上一页");
  previous.disabled = searchOffset <= 0 || searchBusy;
  previous.addEventListener("click", () => {
    searchOffset = Math.max(0, searchOffset - searchPageSize);
    void runSearch();
  });
  const pageLabel = document.createElement("span");
  pageLabel.textContent = t("side.searchPage", {
    n: Math.floor(searchOffset / searchPageSize) + 1,
  });
  const next = document.createElement("button");
  next.className = "outline";
  next.textContent = t("下一页");
  next.disabled = !searchHasMore || searchBusy;
  next.addEventListener("click", () => {
    searchOffset += searchPageSize;
    void runSearch();
  });
  pager.append(previous, pageLabel, next);
  results.append(pager);
}

async function openSearchHit(
  kind: string,
  id: string,
  messageId: string,
  name: string,
): Promise<void> {
  if (!isTauri()) return;
  searchQuery = "";
  searchHits = [];
  searchBusy = false;
  searchError = "";
  if (kind === "self") {
    await openSelf();
    await jumpSelf(messageId);
    return;
  }
  if (kind === "direct") {
    direct.clear();
    groupChat.clear();
    selfOpen = false;
    page = "messages";
    await direct.open(id, name || id.slice(0, 8));
    await direct.jumpTo(messageId);
    return;
  }
  if (kind === "group") {
    direct.clear();
    selfOpen = false;
    page = "messages";
    await groupChat.open(id, name || t("群聊"));
    await groupChat.jumpTo(messageId);
  }
}

async function jumpSelf(messageId: string): Promise<void> {
  const found = () => selfMessages.some((message) => message.id === messageId);
  await loadUntilFound(
    found,
    () => selfHasOlder,
    () => selfMessages.length,
    () => loadSelfMessages(true),
  );
  const node = app.querySelector<HTMLElement>(`#self-messages [data-id="${messageId}"]`);
  if (!node) {
    const status = app.querySelector<HTMLElement>("#self-error");
    if (status) status.textContent = t("该消息暂不在本机记录中");
    return;
  }
  node.scrollIntoView({ block: "center" });
  node.classList.add("jump-target");
  window.setTimeout(() => node.classList.remove("jump-target"), 1600);
}

function contactTooltip(): HTMLElement {
  let tip = document.getElementById("contact-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "contact-tip";
    tip.className = "contact-tip";
    tip.hidden = true;
    document.body.append(tip);
  }
  return tip;
}

/// Shows the full contact details on hover; the fingerprint is never truncated here.
function showContactTip(row: HTMLElement): void {
  const tip = contactTooltip();
  const fingerprint = row.dataset.fingerprint ?? "";
  const name = row.dataset.name ?? "";
  const remark = row.querySelector<HTMLInputElement>("input[data-remark-for]")?.value.trim() ?? "";
  const category =
    row.querySelector<HTMLInputElement>("input[data-category-for]")?.value.trim() ?? "";
  const trust = row.dataset.trust === "verified" ? t("已确认") : t("待确认");
  tip.replaceChildren();
  const head = document.createElement("strong");
  head.textContent = remark ? `${remark}（${name}）` : name;
  const meta = document.createElement("span");
  meta.textContent = `${trust}${category ? ` · ${category}` : ""}`;
  const code = document.createElement("code");
  code.textContent = fingerprint;
  tip.append(head, meta, code);
  const box = row.getBoundingClientRect();
  tip.style.left = `${Math.min(box.left, window.innerWidth - 380)}px`;
  tip.style.top = `${Math.min(box.bottom + 6, window.innerHeight - 120)}px`;
  tip.hidden = false;
  if (!fingerprint) return;
  if (hover.show_ip || hover.show_mac) {
    void invoke<{ address: string | null; ip: string | null; mac: string | null }>(
      "v1_contact_network",
      { peer: fingerprint },
    )
      .then((info) => {
        if (tip.hidden || tip.dataset.fingerprint !== fingerprint) return;
        if (hover.show_ip) {
          const line = document.createElement("span");
          line.textContent = `IP：${info.ip ?? t("未记录地址")}`;
          tip.append(line);
        }
        if (hover.show_mac) {
          const mac = document.createElement("span");
          mac.textContent = `MAC：${info.mac ?? t("未获取（跨网段或本机 ARP 无记录）")}`;
          tip.append(mac);
        }
      })
      .catch(() => {});
  }
  tip.dataset.fingerprint = fingerprint;
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function displayError(error: unknown): string {
  return trError(error, t("操作失败，请检查网络后重试"));
}

async function setProbeService(start: boolean): Promise<void> {
  if (!isTauri() || probeBusy) return;
  const port = Number(probePort);
  if (start && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    probeMessage = t("请输入 1–65535 的端口");
    paintDiscovery();
    return;
  }
  probeBusy = true;
  probeMessage = "";
  paintLan();
  try {
    if (start) await invoke("v1_start_chat_service", { port });
    else await invoke("v1_stop_probe_service");
    await refreshProbeStatus();
  } catch (error) {
    probeMessage = displayError(error);
  } finally {
    probeBusy = false;
    if (page === "discover") paintLan();
  }
}

async function probePeer(address: string): Promise<void> {
  if (!isTauri() || probeBusy) return;
  manualAddress = address.trim();
  const targetAddress = manualAddress;
  remoteFingerprint = "";
  observedAddress = "";
  probeBusy = true;
  probeMessage = t("正在探测…");
  paintDiscovery();
  try {
    const value = await invoke<string>("v1_probe_peer", { address: targetAddress });
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid fingerprint");
    remoteFingerprint = value;
    observedAddress = targetAddress;
    probeMessage =
      value === fingerprint
        ? t("该地址使用与本机相同的身份密钥")
        : t("请双方通过可靠渠道核对完整指纹；此结果尚未建立信任");
  } catch (error) {
    probeMessage = displayError(error);
  } finally {
    probeBusy = false;
    if (page === "discover") paintDiscovery();
  }
}

// Clicking back into a composer collapses its open sticker panel. A programmatic
// focus() after picking an emoji must not collapse it, so use pointerdown, not focusin.
app.addEventListener("pointerdown", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement) || !isComposerInput(target.id)) return;
  const panel = target.closest(".chat-compose")?.querySelector<HTMLElement>(".emoji-panel");
  if (panel) panel.hidden = true;
});

app.addEventListener("input", (event) => {
  const target = event.target;
  if (target instanceof HTMLElement && target.id === "direct-input") {
    direct.captureEditor(target);
    return;
  }
  if (target instanceof HTMLElement && target.id === "group-input") {
    groupChat.captureEditor(target);
    return;
  }
  if (target instanceof HTMLTextAreaElement && target.id === "self-input") {
    selfDraft = target.value;
    return;
  }
  if (!(target instanceof HTMLInputElement)) return;
  if (target.id === 'direct-info-address') { direct.addressDraft(target.value); return; }
  if (target.id === 'probe-port') probePort = target.value;
  if (target.id === 'scan-cidr') scanCidr = target.value;
  if (target.id === 'scan-block') scanBlacklistDraft = target.value;
  if (target.id === 'probe-address') { manualAddress = target.value; remoteFingerprint = ''; observedAddress = ''; paintDiscovery(); }
  if (target.id === 'recv-layout-direct') { layoutDraftDirect = target.value; scheduleLayoutPreview(); return; }
  if (target.id === 'recv-layout-group') { layoutDraftGroup = target.value; scheduleLayoutPreview(); return; }
  if (target.id === 'backup-password') { backupPassword = target.value; return; }
  if (target.id === 'ua-password') { uaPassword = target.value; return; }
  if (target.id === 'contact-search') { contactQuery = target.value; void refreshContacts(); return; }
  if (target.id === 'lan-search') { lanQuery = target.value; paintLanPeopleList(app.querySelector<HTMLUListElement>('#lan-list')); return; }
  if (target.id === 'ob-nickname') { onboardingDraft.nickname = target.value; paintOnboardingAvatar(); return; }
  if (target.id === 'ob-username') { onboardingDraft.username = target.value.trim(); paintUsernameState(); return; }
  if (target.id === 'ob-email') { onboardingDraft.email = target.value; return; }
  if (target.id === 'global-search') {
    searchQuery = target.value;
    scheduleSearch();
    if (!exportTargetsLoaded) void loadExportTargets();
    return;
  }
});
app.addEventListener("keydown", (event) => {
  const target = event.target;
  const composer =
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable);
  if (!composer || !isSendKey(event)) return;
  if (target.id === "direct-input") {
    event.preventDefault();
    void direct.send();
    return;
  }
  if (target.id === "group-input") {
    event.preventDefault();
    void groupChat.send();
    return;
  }
  if (target.id === "self-input") {
    event.preventDefault();
    void sendSelf();
  }
});
async function respondToInvite(id: string, accept: boolean): Promise<void> {
  if (!isTauri()) return;
  invitesNotice = accept ? t("正在加入…") : t("正在拒绝…");
  paintGroupInvitations();
  try {
    if (accept) {
      const groupId = await invoke<string | null>("v1_accept_group_invitation", { id });
      invitesNotice = groupId ? t("已加入群聊。") : t("邀请已失效或群身份不一致。");
      if (groupId) {
        await refreshContacts();
        await groupChat.open(
          groupId,
          groupInvites.find((item) => item.id === id)?.name || t("群聊"),
        );
      }
    } else {
      await invoke<boolean>("v1_decline_group_invitation", { id });
      invitesNotice = t("已拒绝邀请，群主会收到退出通知。");
    }
    if (accept) await refreshContacts();
  } catch (error) {
    invitesNotice = displayError(error);
  }
  paintGroupInvitations();
  paintNavBadge();
  void refreshConversations();
}

app.addEventListener("change", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.dataset.action === "toggle-contact-sync") {
    // The checkbox means "require verification", the stored flag is auto_accept.
    autoAcceptContacts = !target.checked;
    void saveContactSyncSettings();
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.action === "toggle-auto-join") {
    autoJoinGroups = target.checked;
    void saveGroupSettings();
    return;
  }
  if (target instanceof HTMLSelectElement && target.dataset.action === "switch-sticker-group") {
    void switchStickerGroup(target.value);
    return;
  }
  if (target instanceof HTMLSelectElement && target.dataset.action === "move-sticker" && target.dataset.name) {
    void moveSticker(target.dataset.name, target.value);
    return;
  }
  if (target instanceof HTMLSelectElement && target.id === "app-language") {
    setLang(target.value as Lang);
    syncLangToBackend(getLang());
    render();
    return;
  }
  if (target instanceof HTMLSelectElement && target.id === "update-source") {
    updateSourcePref = parseUpdateSourcePref(target.value);
    void writeUiPref(UPDATE_SOURCE_STORAGE_KEY, updateSourcePref === "auto" ? null : updateSourcePref);
    updateState = loadCachedReleases(updateSourcePref);
    updateDialog = null;
    render();
    return;
  }
  if (target instanceof HTMLSelectElement && target.id === "theme-palette") {
    void setPalette(target.value === "blush" ? "blush" : "classic");
    return;
  }
  if (target instanceof HTMLSelectElement && target.id === "theme-mode") {
    const value = target.value;
    void setAppearance(value === "light" || value === "dark" ? value : "system");
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.exportTarget) {
    const key = target.dataset.exportTarget;
    if (target.checked) exportSelected.add(key);
    else exportSelected.delete(key);
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "export-select-all") {
    exportSelected.clear();
    if (target.checked) for (const item of exportTargets) exportSelected.add(exportKey(item));
    render();
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "export-include-text") {
    exportIncludeText = target.checked;
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "export-include-images") {
    exportIncludeImages = target.checked;
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "export-include-files") {
    exportIncludeFiles = target.checked;
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "chat-show-seconds") {
    const value = target.checked;
    setShowSeconds(value);
    void invoke("v1_set_chat_display", { showSeconds: value }).catch(() => undefined);
    render();
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "shake-receive") {
    shakeReceive = target.checked;
    void invoke("v1_set_ui_pref", { key: "ui_shake_receive", value: shakeReceive ? null : "off" }).catch(() => undefined);
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "capture-hide-main") {
    captureHideMain = target.checked;
    void writeCaptureHideMain(target.checked);
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "auto-accept-contacts") {
    void (async () => {
      try {
        const result = await invoke<{ auto_accept: boolean }>("v1_set_contact_sync", {
          autoAccept: target.checked,
        });
        autoAcceptContacts = result.auto_accept;
        contactSyncNotice = autoAcceptContacts
          ? t("已开启：同事添加你时自动互相加入。")
          : t("已关闭：对方需填写验证信息，等待你确认。");
      } catch {
        target.checked = !target.checked;
        contactSyncNotice = t("无法保存联系人设置");
      }
      const notice = app.querySelector<HTMLElement>("#contact-sync-notice");
      if (notice) notice.textContent = contactSyncNotice;
    })();
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "auto-join-groups") {
    void (async () => {
      try {
        const result = await invoke<{ auto_join: boolean }>("v1_set_group_auto_join", {
          autoJoin: target.checked,
        });
        autoJoinGroups = result.auto_join;
        invitesNotice = autoJoinGroups
          ? t("之后被拉进群会自动加入。")
          : t("之后被拉进群会先询问。");
      } catch {
        target.checked = !target.checked;
        invitesNotice = t("无法保存群设置");
      }
      paintGroupInvitations();
    })();
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.pluginToggle) {
    void togglePlugin(target.dataset.pluginToggle, target.checked);
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.pluginMaster !== undefined) {
    void setPluginsMaster(target.checked);
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.pluginExt && target.dataset.ext) {
    void togglePluginExtension(target.dataset.pluginExt, target.dataset.ext, target.checked);
    return;
  }
  if (!(target instanceof HTMLSelectElement)) return;
});
const versionTaps = new VersionTapCounter();
function showVersionInfo(): void {
  document.querySelector(".ver-dialog-backdrop")?.remove();
  const backdrop = document.createElement("div");
  backdrop.className = "close-dialog-backdrop ver-dialog-backdrop";
  backdrop.innerHTML = `<div class="close-dialog ver-dialog" role="dialog" aria-modal="true" aria-label="${t("ver.title")}">
    <button class="ver-close" data-action="version-info-close" aria-label="${t("关闭")}">×</button>
    <span class="eyebrow">${t("ver.eyebrow")}</span><h2>${t("ver.title")}</h2>
    <div class="ver-grid">
      <span>${t("ver.version")}</span><strong>${appVersion} · ${t("about.stageValue")}</strong>
      <span>${t("ver.author")}</span><strong>Tam Kingsley</strong>
      <span>${t("ver.contributors")}</span><strong>MuseWork · ${t("ver.lingxi")}</strong>
      <span>${t("ver.license")}</span><strong>Apache License 2.0</strong>
      <span>${t("ver.stack")}</span><strong>Tauri 2 · Rust · TypeScript</strong>
      <span>${t("ver.source")}</span><span class="ver-links"><a class="ver-link" href="https://cnb.cool/TamKingsley/Qbird" target="_blank" rel="noreferrer">cnb.cool/TamKingsley/Qbird ↗</a><a class="ver-link" href="https://github.com/TamKingsley/Qbird" target="_blank" rel="noreferrer">github.com/TamKingsley/Qbird ↗</a></span>
      <span>${t("about.thirdParty")}</span><button type="button" class="ver-link ver-link-btn" data-ver-third-party>${t("about.thirdPartyHint")}</button>
    </div>
    <div class="close-dialog-actions"><button class="outline" data-action="version-info-close">${t("关闭")}</button></div>
  </div>`;
  // The dialog lives on document.body, outside #app, so bind handlers on the
  // backdrop itself — events never bubble through the app click/key handlers.
  const close = (): void => {
    document.removeEventListener("keydown", onKeydown);
    backdrop.remove();
    versionTaps.reset();
  };
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };
  backdrop.querySelectorAll<HTMLButtonElement>("[data-action='version-info-close']").forEach((button) => {
    button.addEventListener("click", close);
  });
  backdrop.querySelector<HTMLButtonElement>("[data-ver-third-party]")?.addEventListener("click", () => {
    close();
    showThirdPartyNotices();
  });
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) close();
  });
  document.addEventListener("keydown", onKeydown);
  document.body.append(backdrop);
}

function showThirdPartyNotices(): void {
  document.querySelector(".tp-dialog-backdrop")?.remove();
  const groups = THIRD_PARTY_GROUPS.map((group) => {
    const entries = group.entries
      .map(
        (entry) =>
          `<li><div class="tp-entry"><strong>${escapeText(entry.name)}</strong><small>${escapeText(entry.version)}</small><span class="tp-license">${escapeText(entry.license)}</span></div><a class="ver-link" href="${escapeText(entry.url)}" target="_blank" rel="noreferrer">${escapeText(entry.url.replace(/^https?:\/\//, "").replace(/\/$/, ""))} ↗</a>${entry.noteKey ? `<p class="tp-note">${t(entry.noteKey)}</p>` : ""}</li>`,
      )
      .join("");
    return `<section class="tp-group"><h3>${t(group.titleKey)}</h3><ul>${entries}</ul></section>`;
  }).join("");
  const backdrop = document.createElement("div");
  backdrop.className = "close-dialog-backdrop tp-dialog-backdrop";
  backdrop.innerHTML = `<div class="close-dialog tp-dialog" role="dialog" aria-modal="true" aria-label="${t("thirdParty.title")}">
    <button class="ver-close" data-tp-close aria-label="${t("关闭")}">×</button>
    <span class="eyebrow">${t("thirdParty.eyebrow")}</span>
    <h2>${t("thirdParty.title")}</h2>
    <p class="tp-intro">${t("thirdParty.intro")}</p>
    <div class="tp-body">${groups}<p class="tp-more">${t("thirdParty.more")}</p></div>
    <div class="close-dialog-actions"><button class="outline" data-tp-close>${t("关闭")}</button></div>
  </div>`;
  const close = (): void => {
    document.removeEventListener("keydown", onKeydown);
    backdrop.remove();
  };
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };
  backdrop.querySelectorAll<HTMLButtonElement>("[data-tp-close]").forEach((button) => {
    button.addEventListener("click", close);
  });
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) close();
  });
  document.addEventListener("keydown", onKeydown);
  document.body.append(backdrop);
}

app.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  // A screenshot staged in the composer is not a message yet, so it has no
  // attachment id to resolve. Preview the local thumbnail directly instead.
  const staged = stagedPreviewFrom(target);
  if (staged) {
    event.preventDefault();
    showImage(staged.src, staged.name || t("聊天图片"));
    return;
  }
  // The screenshot split-button dropdown is overlay UI: any click outside it
  // dismisses it, before the click's own action runs.
  if (!target.closest(".tool-btn-split")) closeScreenshotMenus();
  if (isVersionTarget(target) && versionTaps.tap(Date.now())) showVersionInfo();
  const action = target.closest<HTMLButtonElement>("button[data-action]");
  if (action?.dataset.action === "open-group" && action.dataset.group) {
    const groupId = action.dataset.group,
      name = action.dataset.name || t("群聊");
    const relState = action.dataset.relState;
    const readOnly = !!relState && relState !== "active";
    direct.clear();
    selfOpen = false;
    page = "messages";
    void groupChat.open(groupId, name, readOnly, relState === "dissolved").catch((error) => {
      const status = app.querySelector<HTMLElement>("#group-error");
      if (status) status.textContent = displayError(error);
    });
    return;
  }
  if (action?.dataset.action === "open-direct" && action.dataset.peer) {
    void direct
      .open(action.dataset.peer, action.dataset.name || action.dataset.peer)
      .then(() => {
        paintPresenceHeader();
        void refreshPresence();
      })
      .catch((error) => {
        const status = app.querySelector<HTMLElement>("#contacts-status");
        if (status) status.textContent = displayError(error);
      });
    return;
  }
  if (action?.dataset.action === "hide-direct") {
    void direct.hide();
    return;
  }
  if (action?.dataset.action === "contact-tab" && action.dataset.tab) {
    contactTab = action.dataset.tab === "group" ? "group" : "direct";
    contactQuery = "";
    contactChip = "active";
    render();
    // Each tab starts at the top so the switch never keeps the other tab's scroll offset.
    const body = app.querySelector<HTMLElement>("#contacts-body");
    if (body) body.scrollTop = 0;
    void refreshContacts();
    return;
  }
  if (action?.dataset.action === "contact-chip" && action.dataset.chip) {
    contactChip = action.dataset.chip;
    render();
    const body = app.querySelector<HTMLElement>("#contacts-body");
    if (body) body.scrollTop = 0;
    void refreshContacts();
    return;
  }
  if (action?.dataset.action === "toggle-contact-settings") {
    contactSettingsOpen = !contactSettingsOpen;
    render();
    return;
  }
  if (action?.dataset.action === "toggle-contact-sync") {
    autoAcceptContacts = !autoAcceptContacts;
    void saveContactSyncSettings();
    render();
    return;
  }
  if (action?.dataset.action === "toggle-auto-join") {
    autoJoinGroups = !autoJoinGroups;
    void saveGroupSettings();
    render();
    return;
  }
  if (action?.dataset.action === "readd-contact" && action.dataset.peer) {
    void readdContact(action.dataset.peer, action.dataset.name ?? "");
    return;
  }
  if (action?.dataset.action === "save-contact-profile" && action.dataset.peer) {
    void saveContactProfile(action.dataset.peer);
    return;
  }
  if (action?.dataset.action === "open-records-direct" && action.dataset.peer) {
    void openRecordsWindow("direct", action.dataset.peer);
    return;
  }
  if (action?.dataset.action === "unhide-contact" && action.dataset.peer) {
    void invoke("v1_open_direct", { peer: action.dataset.peer }).then(() => refreshContacts()).catch((error) => {
      const status = app.querySelector<HTMLElement>("#contacts-status");
      if (status) status.textContent = displayError(error);
    });
    return;
  }
  if (action?.dataset.action === "unhide-group" && action.dataset.group) {
    const conversation = lastConversations.find(
      (item) => item.kind === "group" && item.id === action.dataset.group,
    );
    void (async () => {
      try {
        if (conversation && (conversation.rel_state || "active") !== "active") {
          await invoke("v1_set_group_hidden", { groupId: action.dataset.group, hidden: false });
        } else {
          await invoke("v1_open_group", { groupId: action.dataset.group });
        }
        await refreshContacts();
        void refreshConversations();
      } catch (error) {
        const status = app.querySelector<HTMLElement>("#contacts-status");
        if (status) status.textContent = displayError(error);
      }
    })();
    return;
  }
  if (action?.dataset.action === "rejoin-left-group" && action.dataset.group) {
    void requestJoin(action.dataset.group, action.dataset.name ?? "", "");
    return;
  }
  if (action?.dataset.action === "toggle-sidebar-group" && action.dataset.group) {
    const key = action.dataset.group;
    if (sidebarGroupsCollapsed.has(key)) sidebarGroupsCollapsed.delete(key);
    else sidebarGroupsCollapsed.add(key);
    render();
    return;
  }
  if (action?.dataset.action === "filter-contact-group") {
    const value = action.dataset.group ?? "";
    contactGroupFilter = contactGroupFilter === value ? "" : value;
    contactTab = "direct";
    contactChip = "active";
    render();
    void refreshContacts();
    return;
  }
  if (action?.dataset.action === "contacts-add") {
    page = "discover";
    menuOpen = false;
    render();
    void refreshDiscovery();
    void refreshProbeStatus();
    return;
  }
  if (action?.dataset.action === "open-url" && action.dataset.url) {
    event.preventDefault();
    workspace.openUrl(action.dataset.url);
    return;
  }
  if (action?.dataset.action === 'group-send') { void groupChat.send(); return; }
  if (action?.dataset.action === 'group-image') { void groupChat.pick('image'); return; }
  if (action?.dataset.action === 'direct-screenshot' || action?.dataset.action === 'group-screenshot') { void takeScreenshot(); return; }
  if (action?.dataset.action === 'toggle-screenshot-menu') { toggleScreenshotMenu(action); return; }
  if (action?.dataset.action === 'screenshot-hide') { closeScreenshotMenus(); void takeScreenshot(true); return; }
  if (action?.dataset.action === 'screenshot-show') { closeScreenshotMenus(); void takeScreenshot(false); return; }
  if (action?.dataset.action === 'screenshot-settings') {
    closeScreenshotMenus();
    page = "settings";
    settingsTab = "general";
    menuOpen = false;
    render();
    return;
  }
  if (action?.dataset.action === 'group-file') { void groupChat.pick('file'); return; }
  if (action?.dataset.action === 'group-open-file' && action.dataset.id) { void groupChat.openFileById(action.dataset.id); return; }
  if (action?.dataset.action === 'group-reveal-file' && action.dataset.id) {
    void invoke('v1_reveal_group_attachment', { groupId: groupChat.groupId, messageId: action.dataset.id })
      .catch((error) => { groupChat.notify(displayError(error)); });
    return;
  }
  if (action?.dataset.action === 'direct-send') { void direct.send(); return; }
  if (action?.dataset.action === 'direct-shake') { void direct.shake(); return; }
  if (action?.dataset.action === 'direct-voice') { void direct.toggleVoice(); return; }
  if (action?.dataset.action === 'direct-reply' && action.dataset.id) { direct.quote(action.dataset.id); return; }
  if (action?.dataset.action === 'direct-cancel-reply') { direct.cancelQuote(); return; }
  if (action?.dataset.action === 'direct-jump' && action.dataset.id) { void direct.jumpTo(action.dataset.id); return; }
  if (action?.dataset.action === 'toggle-direct-info') { direct.toggleInfo(); return; }
  if (action?.dataset.action === 'direct-find') { void openRecordsWindow('direct', direct.peer); return; }
  if (action?.dataset.action === 'direct-clear-history') { void direct.clearHistory(); return; }
  if (action?.dataset.action === 'save-direct-address') { void direct.saveAddress(); return; }
  if (action?.dataset.action === 'open-contact-card') {
    const peer = direct.peer;
    if (!peer) return;
    const contact = contactsCache.find((item) => item.fingerprint === peer);
    const fallbackName = contact?.remark || contact?.display_name || peer.slice(0, 8);
    const anchor = app.querySelector<HTMLElement>('#direct-info-avatar') ?? action;
    openProfileCard({
      peer,
      displayName: contact?.display_name || peer.slice(0, 8),
      remark: contact?.remark ?? null,
      verified: contact?.trust_state === 'verified',
      presence: presence.get(peer) ? t('在线') : t('离线'),
      anchor,
      onRemarkSaved: (name) => {
        direct.setContactName(name);
        void refreshContacts().then(() => {
          direct.paintInfo();
          render();
          workspace.notify(t('已保存备注'));
        });
      },
      onOpenGroup: (groupId, name) => {
        direct.clear(); selfOpen = false; page = 'messages';
        void groupChat.open(groupId, name).catch((error) => workspace.notify(displayError(error)));
      },
      onSendMessage: () => {
        page = 'messages'; render();
        void direct.open(peer, fallbackName).catch((error) => workspace.notify(displayError(error)));
      },
    });
    return;
  }
  if (action?.dataset.action === 'update-check') { void refreshUpdates(); return; }
  if (action?.dataset.action === 'update-detail') {
    updateDialog = latestRelease(updateState.releases);
    if (updateDialog) render();
    return;
  }
  if (action?.dataset.action === 'update-close') { updateDialog = null; render(); return; }
  if (action?.dataset.action === 'update-copy-hash' && action.dataset.hash) {
    void navigator.clipboard?.writeText(action.dataset.hash).then(() => {
      action.textContent = t("about.updateCopied");
      window.setTimeout(() => { if (action.isConnected) action.textContent = t("about.updateCopy"); }, 1500);
    }).catch(() => undefined);
    return;
  }
  if (action?.dataset.action === 'third-party-open') { showThirdPartyNotices(); return; }
  if (action?.dataset.action === 'direct-unstage') { direct.unstage(Number(action.dataset.index ?? '-1')); return; }
  if (action?.dataset.action === 'accept-contact' && action.dataset.peer) { void acceptContact(action.dataset.peer); return; }
  if (action?.dataset.action === 'decline-contact' && action.dataset.peer) { void declineContact(action.dataset.peer); return; }
  if (action?.dataset.action === 'group-unstage') { groupChat.unstage(Number(action.dataset.index ?? '-1')); return; }
  if (action?.dataset.action === 'direct-image') { void direct.pick('image'); return; }
  if (action?.dataset.action === 'direct-file') { void direct.pick('file'); return; }
  if (action?.dataset.action === 'direct-older') { void direct.load(true); return; }
  if (action?.dataset.action === 'direct-preview' && action.dataset.id) { direct.openPreviewById(action.dataset.id); return; }
  if (action?.dataset.action === 'direct-reveal' && action.dataset.id) { void direct.reveal(action.dataset.id); return; }
  if (action?.dataset.action === 'direct-open' && action.dataset.id) { void direct.openById(action.dataset.id); return; }
  if (action?.dataset.action === 'save-storage-quota') { void saveQuota(); return; }
  if (action?.dataset.action === 'debug-scan' || action?.dataset.action === 'debug-space') { void refreshDebugReports(); return; }
  if (action?.dataset.action === 'debug-log-view') {
    logVisible = !logVisible;
    if (logVisible) {
      void invoke<string>("v1_read_logs")
        .then((text) => {
          logText = text;
          paintDebugReports();
        })
        .catch(() => paintDebugReports());
    } else paintDebugReports();
    return;
  }
  if (action?.dataset.action === "debug-log-dir") {
    void invoke("v1_open_logs_dir").catch((error) => workspace.notify(displayError(error)));
    return;
  }
  if (action?.dataset.action === "debug-repair" && action.dataset.mode) {
    const mode = action.dataset.mode;
    if (mode === "restart" || mode === "rediscover" || mode === "all") void runNetworkRepair(mode);
    return;
  }
  if (action?.dataset.action === 'backup-export') { void exportBackup(); return; }
  if (action?.dataset.action === 'backup-choose') { void chooseBackup(); return; }
  if (action?.dataset.action === 'backup-inspect') { void inspectBackup(); return; }
  if (action?.dataset.action === 'backup-restore-merge') { void restoreBackup(false); return; }
  if (action?.dataset.action === 'backup-restore-overwrite') { void restoreBackup(true); return; }
  if (action?.dataset.action === 'ua-open') { openUserArchiveDialog(); return; }
  if (action?.dataset.action === 'ua-close') { uaDialogOpen = false; uaNotice = ''; render(); return; }
  if (action?.dataset.action === 'ua-pick') { void pickUserArchive(); return; }
  if (action?.dataset.action === 'ua-verify') { void verifyUserArchive(); return; }
  if (action?.dataset.action === 'ua-import') { void importUserArchive(); return; }
  if (action?.dataset.action === 'ua-export') { void exportUserArchive(); return; }
  if (action?.dataset.action === 'save-profile') { void saveProfile(); return; }
  if (action?.dataset.action === 'save-composer') { void saveComposer(); return; }
  if (action?.dataset.action === 'save-listen-port') { void saveListenPort(); return; }
  if (action?.dataset.action === 'save-close-action') { void saveCloseAction(); return; }
  if (action?.dataset.action === 'scan-start') { void startScan(); return; }
  if (action?.dataset.action === 'save-scan-blacklist') { void saveScanBlacklist(); return; }
  if (action?.dataset.action === 'probe-scanned' && action.dataset.address) { void probePeer(action.dataset.address); return; }
  if (action?.dataset.action === 'ob-next') {
    syncOnboardingDraft();
    if (onboardingStep === 1) {
      if (!onboardingDraft.nickname.trim()) {
        onboardingNotice = t("请先填写昵称");
        paintOnboarding();
        return;
      }
      if (!onboardingDraft.username) onboardingDraft.username = suggestUsername();
      if (!USERNAME_PATTERN.test(onboardingDraft.username)) {
        onboardingNotice = t("用户名须为{rule}", { rule: t(USERNAME_HINT) });
        paintOnboarding();
        return;
      }
    }
    onboardingStep = Math.min(3, Number(action.dataset.step) || 2);
    onboardingNotice = "";
    paintOnboarding();
    if (onboardingStep === 3) void refreshLanPeople(true);
    return;
  }
  if (action?.dataset.action === "ob-back") {
    onboardingStep = Math.max(1, onboardingStep - 1);
    paintOnboarding();
    return;
  }
  if (action?.dataset.action === "ob-pick-dir") {
    void pickOnboardingDir();
    return;
  }
  if (action?.dataset.action === "ob-reset-dir") {
    onboardingDraft.recvDir = "";
    paintOnboarding();
    return;
  }
  if (action?.dataset.action === "ob-finish") {
    void submitOnboarding();
    return;
  }
  if (action?.dataset.action === "lan-refresh") {
    void refreshLanPeople(true);
    return;
  }
  if (action?.dataset.action === "lan-start") {
    void toggleLanListener(true);
    return;
  }
  if (action?.dataset.action === "lan-stop") {
    void toggleLanListener(false);
    return;
  }
  if (action?.dataset.action === "lan-add") {
    void addLanPerson(action as HTMLButtonElement);
    return;
  }
  if (action?.dataset.action === "direct-readd") {
    void readdFromChat(action as HTMLButtonElement);
    return;
  }
  if (action?.dataset.action === "lan-manual-add") {
    void addManualLan();
    return;
  }
  if (action?.dataset.action === "lan-identity") {
    page = "profile";
    render();
    return;
  }
  if (action?.dataset.action === "open-left-group" && action.dataset.group) {
    const groupId = action.dataset.group,
      name = action.dataset.name || t("群聊");
    direct.clear();
    selfOpen = false;
    page = "messages";
    void groupChat.open(groupId, name, true).catch((error) => {
      page = "contacts";
      render();
      const status = app.querySelector<HTMLElement>("#contacts-status");
      if (status) status.textContent = displayError(error);
    });
    return;
  }
  if (action?.dataset.action === "accept-invite" && action.dataset.id) {
    void respondToInvite(action.dataset.id, true);
    return;
  }
  if (action?.dataset.action === "decline-invite" && action.dataset.id) {
    void respondToInvite(action.dataset.id, false);
    return;
  }
  if (action?.dataset.action === "toggle-emoji") {
    const panel = action.closest(".chat-compose")?.querySelector<HTMLElement>(".emoji-panel");
    if (panel) {
      const open = panel.hidden;
      if (open) void loadStickers(panel);
      panel.hidden = !open;
      action.setAttribute("aria-expanded", String(open));
    }
    return;
  }
  if (action?.dataset.action === "pick-emoji" && action.dataset.emoji) {
    const input = action
      .closest(".chat-compose")
      ?.querySelector<HTMLElement>(".compose-editor, textarea");
    if (input) insertAtCursor(input, action.dataset.emoji);
    return;
  }
  if (action?.dataset.action === "add-sticker") {
    void addSticker();
    return;
  }
  if (action?.dataset.action === "use-sticker" && action.dataset.name) {
    void sendSticker(action.dataset.name);
    return;
  }
  if (action?.dataset.action === "remove-sticker" && action.dataset.name) {
    void removeSticker(action.dataset.name);
    return;
  }
  if (action?.dataset.action === "toggle-sticker-manage") {
    stickerManage = !stickerManage;
    refreshStickerPanels(true);
    return;
  }
  if (action?.dataset.action === "create-sticker-group") {
    void createStickerGroup();
    return;
  }
  if (action?.dataset.action === "remove-sticker-group") {
    void removeStickerGroup();
    return;
  }
  if (action?.dataset.action === "import-stickers") {
    void importStickers();
    return;
  }
  if (action?.dataset.action === "export-stickers") {
    void exportStickers();
    return;
  }
  if (action?.dataset.action === "choose-avatar") {
    void chooseAvatar();
    return;
  }
  if (action?.dataset.action === 'save-experiment') { void saveExperiments(); return; }
  if (action?.dataset.action === 'open-tasks-exp') {
    void openTaskWindow().catch((error) => workspace.notify(displayError(error)));
    return;
  }
  if (action?.dataset.action === 'open-notes-exp') {
    void openNotesWindow().catch((error) => workspace.notify(displayError(error)));
    return;
  }
  if (action?.dataset.action === 'open-moments-exp') {
    void openMomentsWindow().catch((error) => workspace.notify(displayError(error)));
    return;
  }
  if (action?.dataset.action === 'open-qroost-exp' || action?.dataset.action === 'open-qroost') {
    menuOpen = false;
    if (panelMode === 'inline') {
      page = 'qroost';
      render();
    } else {
      render();
      void openQroostWindow().catch((error) => workspace.notify(displayError(error)));
    }
    return;
  }
  if (action?.dataset.action === 'open-moments') {
    menuOpen = false;
    momentsBadge = false; // opening moments clears the soft dot
    if (panelMode === 'inline') {
      page = 'moments';
      render();
    } else {
      render();
      void openMomentsWindow()
        .then(() => markMomentsSeen())
        .catch((error) => workspace.notify(displayError(error)));
    }
    return;
  }
  // Moments sidebar actions: forward into the embedded iframe so the panel only
  // renders once (the iframe owns all moments state).
  const momentsMsg: Record<string, string> = {
    'moments-remind': 'qbird:moments-open-settings',
    'moments-refresh': 'qbird:moments-refresh',
    'moments-archive': 'qbird:moments-open-archive',
  };
  if (action?.dataset.action && momentsMsg[action.dataset.action]) {
    const frame = app.querySelector<HTMLIFrameElement>("#inlineMomentsFrame");
    void frame?.contentWindow?.postMessage({ type: momentsMsg[action.dataset.action] }, "*");
    return;
  }
  if (action?.dataset.action === 'open-notes') {
    menuOpen = false;
    if (panelMode === 'inline') {
      page = 'notes';
      render();
    } else {
      render();
      void openNotesWindow().catch((error) => workspace.notify(displayError(error)));
    }
    return;
  }
  if (action?.dataset.action === 'open-tasks') {
    menuOpen = false;
    if (panelMode === 'inline') {
      page = 'tasks';
      render();
      mountInlinePanel();
    } else {
      render();
      void openTaskWindow().catch((error) => workspace.notify(displayError(error)));
    }
    return;
  }
  if (action?.dataset.action === 'save-file-accept') { void saveFileAccept(); return; }
  if (action?.dataset.action === 'forget-file-sources') { void forgetFileSources(); return; }
  if (action?.dataset.action === "refresh-workspace-stickers") {
    void loadWorkspaceStickers();
    return;
  }
  if (action?.dataset.action === "reveal-stickers-dir") {
    void invoke("v1_reveal_stickers_dir").catch((error) => workspace.notify(displayError(error)));
    return;
  }
  if (action?.dataset.action === 'choose-recv-direct') { void chooseRecvDir('direct'); return; }
  if (action?.dataset.action === 'choose-recv-group') { void chooseRecvDir('group'); return; }
  if (action?.dataset.action === 'reset-recv-direct') { void resetRecvDir('direct'); return; }
  if (action?.dataset.action === 'reset-recv-group') { void resetRecvDir('group'); return; }
  if (action?.dataset.action === 'insert-layout-var') { insertLayoutVar(action); return; }
  if (action?.dataset.action === 'save-recv-layout') { void saveRecvLayout(); return; }
  if (action?.dataset.action === 'reset-recv-layout') { void resetRecvLayout(); return; }
  if (action?.dataset.action === 'accept-file-offer' && action.dataset.id) { void direct.resolveOffer(action.dataset.id, true); return; }
  if (action?.dataset.action === 'reject-file-offer' && action.dataset.id) { void direct.resolveOffer(action.dataset.id, false); return; }
  if (action?.dataset.action === 'saveas-file-offer' && action.dataset.id) { void direct.saveOfferAs(action.dataset.id); return; }
  if (action?.dataset.action === 'accept-group-file-offer' && action.dataset.id) { void groupChat.resolveOffer(action.dataset.id, true); return; }
  if (action?.dataset.action === 'saveas-group-file-offer' && action.dataset.id) { void groupChat.saveOfferAs(action.dataset.id); return; }
  if (action?.dataset.action === 'reject-group-file-offer' && action.dataset.id) { void groupChat.resolveOffer(action.dataset.id, false); return; }
  if (action?.dataset.action === 'group-older') { void groupChat.load(true); return; }
  if (action?.dataset.action === 'hide-group') { void groupChat.hide(); return; }
  if (action?.dataset.action === 'save-notice-settings') { void saveNoticeSettings(); return; }
  if (action?.dataset.action === 'save-contact-privacy') { void saveContactPrivacy(); return; }
  if (action?.dataset.action === 'accept-request' && action.dataset.id) { void respondContactRequest(action.dataset.id, true); return; }
  if (action?.dataset.action === 'reject-request' && action.dataset.id) { void respondContactRequest(action.dataset.id, false); return; }
  if (action?.dataset.action === 'open-dissolved-group' && action.dataset.group) {
    const groupId = action.dataset.group, name = action.dataset.name || t('群聊');
    direct.clear(); selfOpen = false; page = 'messages';
    void groupChat.open(groupId, name, true, true).catch((error) => {
      page = "contacts";
      render();
      const status = app.querySelector<HTMLElement>("#contacts-status");
      if (status) status.textContent = displayError(error);
    });
    return;
  }
  if (action?.dataset.action === "delete-dissolved-group" && action.dataset.group) {
    void deleteDissolvedGroup(action.dataset.group, action.dataset.name || t("该群"));
    return;
  }
  if (action?.dataset.action === 'toggle-group-side') { groupChat.toggleSide(); return; }
  if (action?.dataset.action === 'toggle-notice-more') { groupChat.toggleNoticeExpanded(); return; }
  if (action?.dataset.action === 'group-notice-edit' || action?.dataset.action === 'group-notice-close') { groupChat.toggleNoticeEditor(); return; }
  if (action?.dataset.action === 'group-notice-save') {
    const input = app.querySelector<HTMLTextAreaElement>('#group-notice-input');
    if (input) void groupChat.saveNotice(input.value.trim());
    return;
  }
  if (action?.dataset.action === "group-notice-clear") {
    void (async () => {
      if (await showConfirm(t("确定清除群公告吗？所有成员的公告都会被清除。")))
        void groupChat.saveNotice("");
    })();
    return;
  }
  if (action?.dataset.action === 'open-group-pick') { groupChat.openPickModal(); return; }
  if (action?.dataset.action === 'close-group-pick') { groupChat.closePickModal(); return; }
  if (action?.dataset.action === 'add-group-members') { void groupChat.addMembers(); return; }
  if (action?.dataset.action === 'choose-group-avatar') { void chooseGroupAvatar(); return; }
  if (action?.dataset.action === 'dismiss-sync-banner') { void groupChat.dismissSyncBanner(); return; }
  if (action?.dataset.action === 'group-settings-search') { void openRecordsWindow('group', groupChat.groupId); return; }
  if (action?.dataset.action === 'group-settings-clear') { void groupChat.clearHistory(); return; }
  if (action?.dataset.action === 'group-settings-exit') { void groupChat.leave(); return; }
  if (action?.dataset.action === 'remove-group-member' && action.dataset.member) { void groupChat.removeMember(action.dataset.member); return; }
  if (action?.dataset.action === 'create-group') { void createGroup(); return; }
  if (action?.dataset.action === 'install-plugin') { pluginInstallIntent = 'folder'; pluginNotice = ''; render(); return; }
  if (action?.dataset.action === 'install-plugin-zip') { pluginInstallIntent = 'zip'; pluginNotice = ''; render(); return; }
  if (action?.dataset.action === 'install-safety-cancel') { pluginInstallIntent = ''; render(); return; }
  if (action?.dataset.action === 'install-safety-continue') {
    const archive = pluginInstallIntent === 'zip';
    pluginInstallIntent = '';
    render();
    void installPlugin(archive);
    return;
  }
  if (action?.dataset.action === 'plugin-view' && action.dataset.view) {
    void selectPluginView(action.dataset.view === 'list' ? 'list' : 'card');
    return;
  }
  if (action?.dataset.action === 'plugin-detail' && action.dataset.id) { togglePluginDetail(action.dataset.id); return; }
  if (action?.dataset.action === 'remove-plugin' && action.dataset.id) { void removePlugin(action.dataset.id); return; }
  if (action?.dataset.action === 'save-hover-settings') { void saveHover(); return; }
  if (action?.dataset.action === 'save-image-open-mode') { void saveImageOpenMode(); return; }
  if (action?.dataset.action === 'save-file-open-mode') { void saveFileOpenMode(); return; }
  if (action?.dataset.action === 'group-preview-file' && action.dataset.id) { groupChat.openPreviewById(action.dataset.id); return; }
  if (action?.dataset.action === 'toggle-export-wizard') {
    exportWizardOpen = !exportWizardOpen;
    if (exportWizardOpen && !exportTargetsLoaded) void loadExportTargets();
    render();
    return;
  }
  if (action?.dataset.action === 'export-chat-archives') { void runExportWizard(); return; }
  if (action?.dataset.action === 'import-chat-archive') { void importChatArchive(); return; }
  if (action?.dataset.action === 'save-team-name') { void saveTeamName(); return; }
  if (action?.dataset.action === 'choose-team-logo') { void chooseTeamLogo(); return; }
  if (action?.dataset.action === 'clear-team-logo') { void clearTeamLogo(); return; }
  if (action?.dataset.action === 'search-groups') { void searchGroups(); return; }
  if (action?.dataset.action === 'join-group' && action.dataset.group) {
    void requestJoin(action.dataset.group, action.dataset.name ?? '', action.dataset.owner ?? ''); return;
  }
  if (action?.dataset.action === 'accept-join' && action.dataset.id) { void resolveJoin(action.dataset.id, true); return; }
  if (action?.dataset.action === 'reject-join' && action.dataset.id) { void resolveJoin(action.dataset.id, false); return; }
  if (action?.dataset.action === 'open-self') { void openSelf(); return; }
  if (action?.dataset.action === 'hide-self') { void hideSelf(); return; }
  if (action?.dataset.action === 'self-send') { void sendSelf(); return; }
  if (action?.dataset.action === 'self-older') { void loadSelfMessages(true); return; }
  if (action?.dataset.action === 'menu') { menuOpen = !menuOpen; render(); return; }
  if (action?.dataset.action === 'lock-now') { void lockNow(); return; }
  if (action?.dataset.action === 'unlock') { void unlockApp(); return; }
  if (action?.dataset.action === 'save-lock-password') { void saveLockPassword(); return; }
  if (action?.dataset.action === 'save-lock-idle') { void saveLockIdle(); return; }
  if (action?.dataset.action === 'chat-menu') { toggleChatSidebar(action as HTMLElement); return; }
  if (action?.dataset.action === 'self-find') { void openRecordsWindow('self'); return; }
  if (action?.dataset.action === 'direct-files') { void openFilesWindow('direct'); return; }
  if (action?.dataset.action === 'group-files') { void openFilesWindow('group'); return; }
  if (action?.dataset.action === 'self-files') { void openFilesWindow('self'); return; }
  if (action?.dataset.action === 'files-all') { void openFilesWindow(); return; }
  if (action?.dataset.action === 'side-add') { openSideAddMenu(action as HTMLElement, event); return; }
  if (action?.dataset.action === 'toggle-member-grid') { groupChat.toggleMemberDetail(); return; }
  if (action?.dataset.action === 'open-history-pick') { groupChat.openHistoryDialog(); return; }
  if (action?.dataset.action === 'open-hit' && action.dataset.kind && action.dataset.id && action.dataset.message) {
    void openSearchHit(action.dataset.kind, action.dataset.id, action.dataset.message, action.dataset.name || '');
    return;
  }
  if (action?.dataset.action === 'probe-start') { void setProbeService(true); return; }
  if (action?.dataset.action === 'probe-stop') { void setProbeService(false); return; }
  if (action?.dataset.action === 'probe-manual') { void probePeer(manualAddress); return; }
  if (action?.dataset.action === 'probe-candidate' && action.dataset.address) { void probePeer(action.dataset.address); return; }
  if (action?.dataset.action === 'select-outbound' && remoteFingerprint) { selectFingerprint(remoteFingerprint); return; }
  if (action?.dataset.action === 'select-inbound' && action.dataset.fingerprint) { selectFingerprint(action.dataset.fingerprint); return; }
  if (action?.dataset.action === 'confirm-contact') { void confirmContact(); return; }
  if (action?.dataset.action === 'group-reply' && action.dataset.id) { void groupChat.quote(action.dataset.id); return; }
  if (action?.dataset.action === 'group-cancel-reply') { groupChat.cancelQuote(); return; }
  if (action?.dataset.action === 'group-jump' && action.dataset.id) { void groupChat.jumpTo(action.dataset.id); return; }
  if (action?.dataset.action === 'group-mention' && action.dataset.member) { groupChat.selectMention(action.dataset.member); return; }
  if (action?.dataset.action === 'group-transfer-owner' && action.dataset.member) { void groupChat.transferOwner(action.dataset.member); return; }
  if (action?.dataset.action === 'group-dissolve') { void groupChat.dissolve(); return; }
  const settingsNav = target.closest<HTMLButtonElement>('button[data-settings-tab]');
  if (settingsNav?.dataset.settingsTab && SETTINGS_TABS.some((tab) => tab.id === settingsNav.dataset.settingsTab)) {
    settingsTab = settingsNav.dataset.settingsTab as SettingsTab;
    page = "settings";
    menuOpen = false;
    render();
    void refreshStorage();
    void refreshWindowSettings().then(() => {
      if (page === "settings" && !lockState.locked) render();
    });
    return;
  }
  const nav = target.closest<HTMLButtonElement>("button[data-page]");
  if (nav?.dataset.page && nav.dataset.page in pages) {
    page = nav.dataset.page as Page;
    menuOpen = false;
    render();
    if (page === "discover") {
      void refreshDiscovery();
      void refreshProbeStatus();
    }
    if (page === "settings") {
      void refreshStorage();
      void refreshWindowSettings().then(() => {
        if (page === "settings" && !lockState.locked) render();
      });
    }
    if (page === "contacts") void refreshContacts();
  }
});
render();
if (isTauri()) void Promise.all([
  loadChatDisplay(),
  readCaptureHideMain().then((value) => { captureHideMain = value; }),
]).then(() => render());
void refreshOnboarding();
// One-time notice after an install migrated legacy data, so old records are
// not mistaken for pre-seeded content.
if (isTauri()) {
  void invoke<string | null>("v1_migration_notice")
    .then((source) => {
      if (source)
        workspace.notify(t("检测到本次安装从旧数据目录迁移了聊天数据，旧记录因此可见：") + source);
    })
    .catch(() => undefined);
}
// Prefer the language persisted on the Rust side (authoritative for the tray).
if (isTauri()) {
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke<string>("v1_get_language"))
    .then((lang) => {
      if ((lang === "zh-CN" || lang === "zh-TW" || lang === "en") && lang !== getLang()) {
        setLang(lang);
        render();
      } else if (lang === "zh-CN" && getLang() !== "zh-CN") {
        syncLangToBackend(getLang());
      } else {
        syncLangToBackend(getLang());
      }
    })
    .catch(() => undefined);
}
void initLock().then(() => {
  if (!lockState.locked) void restoreWorkspace();
});
void refreshAvatar().then(() => {
  if (!lockState.locked) render();
});
void refreshOwnNickname();
void refreshComposer().then(() => {
  if (!lockState.locked) render();
});
void refreshNetwork().then(() => {
  if (!lockState.locked) render();
});
void refreshScanState().then(() => {
  if (!lockState.locked) render();
});
void refreshExperiments().then(() => {
  if (!lockState.locked) render();
});
void refreshFileAccept().then(() => {
  if (!lockState.locked) render();
});
void refreshTeam().then(() => {
  if (!lockState.locked) render();
});
void refreshImageOpenMode().then(() => {
  if (!lockState.locked) render();
});
void refreshFileOpenMode().then(() => {
  if (!lockState.locked) render();
});
void refreshHover().then(() => {
  if (!lockState.locked) render();
});
void refreshWindowSettings().then(() => {
  if (!lockState.locked) render();
});
void loadPluginView().then(() => refreshPlugins()).then(() => {
  if (!lockState.locked) render();
});
for (const type of ["pointerdown", "keydown", "wheel", "mousemove"] as const) {
  window.addEventListener(
    type,
    () => {
      lastActivity = Date.now();
    },
    { passive: true },
  );
}
// Drag a contact row onto a group to invite it; hovering shows the full details.
document.addEventListener("dragstart", (event) => {
  const source = event.target as HTMLElement | null;
  if (source?.closest("input, textarea, select, details")) {
    event.preventDefault();
    return;
  }
  const row = source?.closest<HTMLElement>(".contact-row");
  if (!row?.dataset.fingerprint || !event.dataTransfer) return;
  event.dataTransfer.setData("text/plain", row.dataset.fingerprint);
  event.dataTransfer.effectAllowed = "link";
});
document.addEventListener("mouseover", (event) => {
  const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".contact-row");
  if (row) showContactTip(row);
});
document.addEventListener("mouseout", (event) => {
  const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".contact-row");
  if (!row) return;
  const next = event.relatedTarget as HTMLElement | null;
  if (next && row.contains(next)) return;
  contactTooltip().hidden = true;
});
window.setInterval(() => {
  void checkIdleLock();
}, 15_000);
app.addEventListener("conversations-changed", () => {
  void refreshForwardCards();
  void refreshConversations();
  // A synced announcement updates silently; refresh the open group's notice.
  if (groupChat.groupId) void groupChat.loadNotice();
});
/// Right-click is the fastest way to file or drop one sticker without leaving
/// the picker in an edit mode.
app.addEventListener("contextmenu", (event) => {
  const cell = (event.target as HTMLElement | null)?.closest?.(".sticker") as HTMLElement | null;
  const name = cell?.dataset.name;
  if (!cell || !name) return;
  const current = stickerGroupCache.get(name) ?? "favorites";
  const items: ContextItem[] = [
    { label: t("发送此表情"), run: () => void sendSticker(name) },
    {
      label: t("移动到分组…"),
      disabled: stickerGroups.length < 2,
      run: () => void askStickerMove(name),
    },
  ];
  if (current !== "favorites")
    items.push({ label: t("移回我的收藏"), run: () => void moveSticker(name, "favorites") });
  items.push({ label: t("删除此表情"), danger: true, run: () => void removeSticker(name) });
  showContextMenu(event, items);
});
/// Stickers added from a message are written by the backend, so the picker's
/// listing cache is stale: re-read it or the panel keeps claiming "no stickers"
/// after the collection was emptied.
app.addEventListener("stickers-changed", (event) => {
  const added = (event as CustomEvent<{ name?: string } | undefined>).detail?.name;
  stickersLoaded = false;
  stickerGroupCache.clear();
  emojiNotice = "";
  void (async () => {
    // Saving from a message while a custom group is open joins that group,
    // matching the "添加…" button instead of silently landing in favorites.
    if (added && stickerGroup !== "favorites" && isTauri())
      await invoke("v1_set_sticker_group", { name: added, groupId: stickerGroup }).catch(
        () => undefined,
      );
    for (const panel of app.querySelectorAll<HTMLElement>(".emoji-panel")) {
      if (!panel.hidden) await loadStickers(panel);
    }
    if (app.querySelector("#workspace-stickers")) void loadWorkspaceStickers();
  })();
});
window.setInterval(() => {
  if (page === "contacts" || page === "messages" || direct.peer) void refreshPresence();
}, 10_000);
window.setInterval(() => {
  if (page === "discover") void refreshLanPeople();
  void refreshProbeStatus();
  if (page === "messages") {
    void refreshConversations();
    if (direct.peer) void direct.load();
    if (groupChat.groupId) void groupChat.load();
  }
  void refreshContactRequests();
  void refreshGroupInvites();
  if (page === "contacts") {
    void refreshContacts();
    void refreshDissolvedGroups();
  }
}, 4000);
if (isTauri()) {
  document.addEventListener("paste", (event) => {
    // Plain-text paste into a contenteditable composer: strip rich HTML so no
    // foreign markup or inline <img> ends up inside the atomic-node model.
    const target = event.target as HTMLElement | null;
    const editor = target?.closest?.(".compose-editor") as HTMLElement | null;
    if (editor && event.clipboardData) {
      const hasImage = Array.from(event.clipboardData.items).some(
        (item) => item.kind === "file" && item.type.startsWith("image/"),
      );
      if (!hasImage) {
        const text = event.clipboardData.getData("text/plain");
        if (text) {
          event.preventDefault();
          document.execCommand("insertText", false, text);
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    }
    void handleImagePaste(event);
  });
  // A cropped capture lands in the composer staging area, never straight in the chat.
  void listen<string>("qbird://capture-done", async (event) => {
    const path = event.payload;
    if (direct.peer) await direct.stagePaths([path]);
    else if (groupChat.groupId) await groupChat.stagePaths([path]);
  }).catch(() => undefined);
  // Incoming-message notices: the backend only forwards, the frontend applies settings.
  void listen<{ kind: "direct" | "group" | "invite" | "task"; id: string; preview: string }>(
    "qbird://notice",
    (event) => {
      // Task changes are independent of chat conversations: show their popup
      // directly instead of running the chat-only focus/mute/unread pipeline.
      if (event.payload.kind === "task") {
        if (noticeSettings.mode !== "off") {
          void invoke("v1_show_notice", { payload: event.payload }).catch(() => undefined);
        }
        return;
      }
      // Refresh the card index first so a freshly arrived chat-log renders as a
      // card on the repaint this notice triggers, not as plain text.
      void refreshForwardCards().finally(() => void handleIncomingNotice(event.payload));
    },
  ).catch(() => undefined);
  // A peer deleted us while our chat page was already open: seal that composer
  // at once instead of waiting for the user to reopen the conversation.
  void listen<{ peer: string; at: number }>("qbird://contact-removed", (event) => {
    const { peer, at } = event.payload;
    if (direct.peer === peer) direct.applyRemovedByPeer(at);
    void refreshContacts();
    if (page === "discover") void refreshLanPeople();
  }).catch(() => undefined);
  // Ephemeral typing hint from an authenticated peer: only the open chat shows
  // it, in the header subtitle, and it expires on its own after 3 s.
  void listen<{ peer: string; group_id: string }>("qbird://typing", (event) => {
    const { peer, group_id } = event.payload;
    if (group_id) {
      if (groupChat.groupId === group_id) groupChat.showTyping(peer);
    } else if (direct.peer === peer) {
      direct.showTyping();
    }
  }).catch(() => undefined);
  void listen<{ kind: "direct" | "group" | "invite" | "note"; id: string }>("qbird://open-chat", (event) => {
    void openFromNotice(event.payload);
  }).catch(() => undefined);
  void listen<{ id: string }>("qbird://open-tasks", (event) => {
    void openTaskWindow(event.payload.id).catch((error) => workspace.notify(displayError(error)));
  }).catch(() => undefined);
  // Task center's device-change banner asks to restore the identity archive;
  // route it straight to the backup & migration wizard in the main window.
  void listen("qbird://open-backup", () => {
    settingsTab = "backup";
    page = "settings";
    menuOpen = false;
    render();
  }).catch(() => undefined);
  // Inline task panel: Tauri events only reach the window's top-level document,
  // so an <iframe>-hosted task center never sees them. Forward the task events
  // we care about into the inline frame via postMessage (the standalone window
  // keeps using its own Tauri listeners and ignores these messages).
  const forwardToTaskFrame = (message: Record<string, unknown>): void => {
    const frame = app.querySelector<HTMLIFrameElement>("#inlineTasksFrame");
    void frame?.contentWindow?.postMessage(message, "*");
  };
  void listen("qbird://tasks-changed", () => {
    forwardToTaskFrame({ type: "qbird:tasks-changed" });
  }).catch(() => undefined);
  // Friend-circle soft badge: only a dot on the rail entry, never a popup.
  void listen("qbird://moments-badge", () => {
    if (page !== "moments") {
      momentsBadge = true;
      render();
    }
  }).catch(() => undefined);
  void listen("qbird://moments-changed", () => {
    const frame = app.querySelector<HTMLIFrameElement>("#inlineMomentsFrame");
    void frame?.contentWindow?.postMessage({ type: "qbird:moments-changed" }, "*");
  }).catch(() => undefined);
  // QRoost embedded in the main window: forward backend change events to the
  // iframe so an open share listing refreshes when the owner closes it.
  void listen("qbird://qroost-changed", () => {
    const frame = app.querySelector<HTMLIFrameElement>("#inlineQroostFrame");
    void frame?.contentWindow?.postMessage({ type: "qbird:qroost-changed" }, "*");
  }).catch(() => undefined);
  void listen<{ id: string }>("qbird://tasks-select", (event) => {
    forwardToTaskFrame({ type: "qbird:tasks-select", id: event.payload.id });
  }).catch(() => undefined);
  // Window shakes: the backend already applied the receive switch and cooldown.
  // Here we only present the capsule and, for incoming shakes, raise the window
  // and jump to the sender's conversation.
  const shakeCapsule = new ShakeCapsule(() => {
    shakeReceive = false;
    void invoke("v1_set_ui_pref", { key: "ui_shake_receive", value: "off" }).catch(() => undefined);
    if (page === "settings") render();
  });
  void listen<{ peer: string; ts: number }>("qbird://shake", (event) => {
    const peer = event.payload.peer;
    const contact = contactsCache.find((item) => item.fingerprint === peer);
    const name = contact?.remark || contact?.display_name || peer.slice(0, 8);
    // Raise and switch sessions first, then shake the now-visible window.
    void invoke("v1_open_notice", {
      payload: { kind: "direct", id: peer, name, preview: t("chat.shakeReceived"), ts: event.payload.ts },
    })
      .then(() => new Promise((resolve) => window.setTimeout(resolve, 120)))
      .then(() => invoke("v1_shake_window"))
      .catch(() => undefined);
    shakeCapsule.show(name, true);
  }).catch(() => undefined);
  void listen<{ peer: string; self: string }>("qbird://shake-sent", () => {
    shakeCapsule.show("", false);
  }).catch(() => undefined);
  // One banner carries pending files, unread conversations and mentions.
  const pendingBanner = new PendingBanner();
  pendingBanner.start();
  document.addEventListener("qbird:open-conversation", (event) => {
    const detail = (event as CustomEvent<{ kind: string; id: string }>).detail;
    if (!detail?.id) return;
    if (detail.kind === "group" || detail.kind === "direct") {
      void openFromNotice({ kind: detail.kind, id: detail.id });
    }
  });
  // Group chat has no message poll; refresh its offer cards alongside the banner
  // so a deferred file shows up without having to leave and reopen the group.
  window.setInterval(() => {
    if (page === "messages" && groupChat.groupId && !document.hidden) {
      void groupChat.refreshOffers();
    }
  }, 3000);
  void refreshForwardCards();
  void refreshNoticeState();
  void refreshUpdateSource();
  void refreshPrivacyState();
  void refreshContactRequests();
  void refreshDissolvedGroups();
  // Notes window "查看上下文": open the conversation and highlight the message.
  void listen<{ kind: string; id: string; messageId: string; name: string }>(
    "qbird://goto-message",
    (event) => {
      const { kind, id, messageId, name } = event.payload;
      void openSearchHit(kind, id, messageId, name).catch(() =>
        workspace.notify(t("跳转失败，原消息可能已不在本机记录")),
      );
    },
  ).catch(() => undefined);
  // Files window "preview": open the attachment in the right-hand workspace tab.
  void listen<{ kind: "direct" | "group"; id: string; messageId: string; name: string }>(
    "qbird://files-open-preview",
    (event) => {
      const { kind, id, messageId, name } = event.payload;
      if (kind === "group") {
        workspace.open({ kind: "group-file", groupId: id, messageId, name });
      } else if (kind === "direct") {
        workspace.open({ kind: "direct-file", messageId, name });
      }
    },
  ).catch(() => undefined);
  // The close button is intercepted in Rust; this prompt asks what to do.
  void listen("qbird://close-requested", () => {
    showClosePrompt(() => {
      void refreshWindowSettings().then(() => {
        if (page === "settings") render();
      });
    });
  }).catch(() => undefined);
  // Dragging files onto the window provides real local paths, so no extra permission is needed.
  void getCurrentWebview()
    .onDragDropEvent((event) => {
      if (event.payload.type !== "drop") return;
      const paths = event.payload.paths.filter((path) => path.length <= 4096);
      if (!paths.length) return;
      if (direct.peer) void direct.stagePaths(paths);
      else if (groupChat.groupId) void groupChat.stagePaths(paths);
    })
    .catch(() => undefined);
  invoke<string>("identity_fingerprint")
    .then((value) => {
      fingerprint = /^[0-9a-f]{64}$/.test(value) ? value : t("无法读取");
      if (page === "settings") render();
      else if (page === "discover") paintDiscovery();
    })
    .catch(() => {
      fingerprint = t("无法读取");
      if (page === "settings") render();
      else if (page === "discover") paintDiscovery();
    });
}
