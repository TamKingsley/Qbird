/// Standalone QRoost shared-directories window (qroost.html).
///
/// Two tabs: 我的共享 (shares owned by this identity and their grants) and
/// 收到的共享 (shares granted to this identity by verified contacts). All state
/// lives in the Rust backend; this window only renders and invokes commands.
import "./style.css";
import "./qroost.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { initTheme } from "./theme";
import { installNativeMenuGuard } from "./native_menu_guard";
import { showConfirm } from "./notes_dialog";

void initTheme();
installNativeMenuGuard();

/// Push from the backend: the owner's grants changed (or a remote peer sent
/// `QroostChanged`). Refresh the visible tab without a manual click. When the
/// page is embedded in the main window as an iframe, the event arrives from
/// the parent via `postMessage` (same type used by moments/tasks).
const onChanged = (): void => {
  if (tab === "received") void refreshReceived();
  else void refreshMine();
};
if (isTauri()) {
  void listen("qbird://qroost-changed", onChanged);
}
window.addEventListener("message", (event) => {
  const data = event.data as { type?: string } | null;
  if (data?.type === "qbird:qroost-changed") onChanged();
});

type QroostShare = {
  id: string;
  name: string;
  root_path: string;
  active: boolean;
  created_at: number;
  updated_at: number;
};

type QroostGrant = {
  share_id: string;
  principal_kind: "peer" | "group";
  principal: string;
  permission: "read" | "readwrite";
  quota_bytes: number;
  used_bytes: number;
  created_at: number;
  updated_at: number;
  display_name: string;
};

type QroostShareView = QroostShare & { grants: QroostGrant[] };

type QroostReceived = {
  owner: string;
  owner_name: string;
  share_id: string;
  name: string;
  permission: "read" | "readwrite";
  quota_bytes: number;
  used_bytes: number;
  group_id: string | null;
  group_name: string | null;
  cached_at: number;
};

type QroostEntry = {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  mtime: number;
  sha256?: string | null;
};

type Contact = {
  fingerprint: string;
  display_name: string;
  trust_state: string;
  remark?: string | null;
};

type GroupSummary = {
  id: string;
  name: string;
  is_owner: boolean;
  member_count: number;
};

const app = document.getElementById("app")!;

let tab: "mine" | "received" = "mine";
let shares: QroostShareView[] = [];
let contacts: Contact[] = [];
let groups: GroupSummary[] = [];
let received: QroostReceived[] = [];
let notice = "";
let busy = false;

// New-share form state
let newName = "";
let newPath = "";

// Received browsing state
let selectedShare: QroostReceived | null = null;
let browsePath = "";
let entries: QroostEntry[] = [];
let browseNotice = "";

function displayError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error)
    return String((error as { message: unknown }).message);
  return "操作失败";
}

function fmtBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function refreshMine(): Promise<void> {
  if (!isTauri()) return;
  try {
    [shares, contacts, groups] = await Promise.all([
      invoke<QroostShareView[]>("v1_qroost_list_shares"),
      invoke<Contact[]>("v1_list_contacts"),
      invoke<GroupSummary[]>("v1_list_groups"),
    ]);
  } catch (error) {
    notice = displayError(error);
  }
  render();
}

async function refreshReceived(): Promise<void> {
  if (!isTauri()) return;
  busy = true;
  notice = "";
  render();
  try {
    received = await invoke<QroostReceived[]>("v1_qroost_refresh_received");
  } catch (error) {
    notice = displayError(error);
  }
  // The owner may have paused/closed the share or revoked this grant: drop the
  // open listing immediately instead of showing a stale file list.
  const current = selectedShare;
  if (current) {
    const stillGranted = received.find(
      (item) => item.owner === current.owner && item.share_id === current.share_id,
    );
    if (!stillGranted) {
      selectedShare = null;
      entries = [];
      browsePath = "";
      browseNotice = "";
    } else {
      // Permission/quota may have changed; refresh the header and write actions.
      selectedShare = stillGranted;
    }
  }
  busy = false;
  render();
}

async function pickDirectory(): Promise<void> {
  if (!isTauri()) return;
  try {
    const path = await openDialog({ directory: true, multiple: false });
    if (typeof path === "string") {
      newPath = path;
      render();
    }
  } catch (error) {
    notice = displayError(error);
    render();
  }
}

async function createShare(): Promise<void> {
  if (!isTauri()) return;
  if (!newName.trim() || !newPath.trim()) {
    notice = "请填写共享名称并选择目录";
    render();
    return;
  }
  try {
    await invoke("v1_qroost_create_share", { name: newName.trim(), path: newPath.trim() });
    newName = "";
    newPath = "";
    notice = "";
  } catch (error) {
    notice = displayError(error);
  }
  await refreshMine();
}

async function browseSelect(share: QroostReceived, path: string): Promise<void> {
  if (!isTauri()) return;
  selectedShare = share;
  browsePath = path;
  browseNotice = "";
  try {
    const view = await invoke<{ entries: QroostEntry[] }>("v1_qroost_browse", {
      owner: share.owner,
      shareId: share.share_id,
      path,
    });
    entries = view.entries;
  } catch (error) {
    entries = [];
    browseNotice = displayError(error);
  }
  render();
}

/// Opens a share file in its default program (downloading first when needed).
/// With `readwrite` the user can edit the local copy and send it back.
async function openEntry(entry: QroostEntry): Promise<void> {
  if (!isTauri() || !selectedShare) return;
  busy = true;
  browseNotice = `正在打开 ${entry.name}…`;
  render();
  try {
    const opened = await invoke<{ local_path: string; sha256: string; size: number }>(
      "v1_qroost_open_file",
      {
        owner: selectedShare.owner,
        shareId: selectedShare.share_id,
        path: entry.path,
        shareName: selectedShare.name,
        remoteSha256: entry.sha256 ?? null,
      },
    );
    browseNotice = `已用默认程序打开：${opened.local_path}`;
  } catch (error) {
    browseNotice = displayError(error);
  }
  busy = false;
  render();
}

/// Sends the edited local copy back to the owner (readwrite only).
async function uploadEdited(entry: QroostEntry): Promise<void> {
  if (!isTauri() || !selectedShare) return;
  busy = true;
  browseNotice = `正在回写 ${entry.name}…`;
  render();
  try {
    await invoke("v1_qroost_upload_local", {
      owner: selectedShare.owner,
      shareId: selectedShare.share_id,
      path: entry.path,
      shareName: selectedShare.name,
    });
    browseNotice = `已回写：${entry.name}`;
    busy = false;
    await browseSelect(selectedShare, browsePath);
    return;
  } catch (error) {
    browseNotice = displayError(error);
  }
  busy = false;
  render();
}

async function downloadEntry(entry: QroostEntry): Promise<void> {
  if (!isTauri() || !selectedShare) return;
  busy = true;
  browseNotice = `正在下载 ${entry.name}…`;
  render();
  try {
    const saved = await invoke<{ path: string }>("v1_qroost_download", {
      owner: selectedShare.owner,
      shareId: selectedShare.share_id,
      path: entry.path,
      shareName: selectedShare.name,
    });
    browseNotice = `已保存到：${saved.path}`;
  } catch (error) {
    browseNotice = displayError(error);
  }
  busy = false;
  render();
}

async function uploadEntry(): Promise<void> {
  if (!isTauri() || !selectedShare) return;
  try {
    const source = await openDialog({ multiple: false });
    if (typeof source !== "string") return;
    const name = source.split(/[\\/]/).pop() ?? "file";
    const path = browsePath ? `${browsePath}/${name}` : name;
    const existing = entries.find((entry) => !entry.dir && entry.path === path);
    busy = true;
    browseNotice = `正在上传 ${name}…`;
    render();
    await invoke("v1_qroost_upload", {
      owner: selectedShare.owner,
      shareId: selectedShare.share_id,
      path,
      source,
      baseSha256: existing?.sha256 ?? null,
    });
    browseNotice = "上传完成";
    busy = false;
    await browseSelect(selectedShare, browsePath);
  } catch (error) {
    busy = false;
    browseNotice = displayError(error);
    render();
  }
}

function render(): void {
  app.innerHTML = `
    <div class="qr-shell">
      <div class="qr-toolbar">
        <h1>QRoost · 共享目录</h1>
        <span class="qr-sub">实验功能 · 纯 P2P，双方在线可直连时可用</span>
        <span class="qr-spacer"></span>
        <button class="qr-btn" data-action="refresh">${busy ? "刷新中…" : "刷新"}</button>
      </div>
      <div class="qr-tabs">
        <button class="qr-tab ${tab === "mine" ? "on" : ""}" data-tab="mine">我的共享</button>
        <button class="qr-tab ${tab === "received" ? "on" : ""}" data-tab="received">收到的共享</button>
      </div>
      <div class="qr-body">
        ${notice ? `<div class="qr-notice">${esc(notice)}</div>` : ""}
        ${tab === "mine" ? renderMine() : renderReceived()}
      </div>
    </div>`;
}

function renderMine(): string {
  const verified = contacts.filter((contact) => contact.trust_state === "verified");
  const ownedGroups = groups.filter((group) => group.is_owner);
  const shareCards =
    shares.length === 0
      ? `<div class="qr-empty">还没有共享目录。在下方选择目录并授权给好友或群。</div>`
      : shares
          .map((share) => {
            const grants =
              share.grants.length === 0
                ? `<div class="qr-grant"><span class="qr-muted">尚未授权任何对象</span></div>`
                : share.grants
                    .map((grant) => {
                      const unlimited = grant.quota_bytes === 0;
                      const pct = unlimited
                        ? 0
                        : Math.min(
                            100,
                            Math.round((grant.used_bytes / Math.max(1, grant.quota_bytes)) * 100),
                          );
                      const full = !unlimited && pct >= 100;
                      return `
                <div class="qr-grant">
                  <span class="qr-who">${esc(grant.display_name)}
                    <span class="qr-chip ${grant.principal_kind}">${grant.principal_kind === "peer" ? "好友" : "群总池"}</span>
                  </span>
                  <div class="qr-quota">
                    <div class="qr-quota-top">
                      <span>${unlimited ? `已用 ${fmtBytes(grant.used_bytes)} · 不限` : `已用 ${fmtBytes(grant.used_bytes)} / ${fmtBytes(grant.quota_bytes)}`}</span>
                      <span>${unlimited ? "" : `${pct}%`}</span>
                    </div>
                    <div class="qr-bar"><i class="${full ? "full" : ""}" style="width:${unlimited ? 0 : pct}%"></i></div>
                  </div>
                  <select class="qr-select" data-grant-perm="${esc(grant.principal_kind)}|${esc(grant.principal)}">
                    <option value="read" ${grant.permission === "read" ? "selected" : ""}>仅查看</option>
                    <option value="readwrite" ${grant.permission === "readwrite" ? "selected" : ""}>读写</option>
                  </select>
                  <input class="qr-input" style="width:92px" type="number" min="0" step="1"
                    title="配额（GiB，0 = 不限）"
                    data-grant-quota="${esc(grant.principal_kind)}|${esc(grant.principal)}"
                    value="${grant.quota_bytes === 0 ? 0 : Math.round(grant.quota_bytes / (1024 * 1024 * 1024))}">
                  <span class="qr-muted">GiB</span>
                  <button class="qr-btn ghost danger" data-grant-remove="${esc(grant.principal_kind)}|${esc(grant.principal)}">移除</button>
                </div>`;
                    })
                    .join("");
            return `
          <div class="qr-card ${share.active ? "" : "paused"}">
            <div class="qr-head">
              <span style="font-size:18px">${share.active ? "📂" : "⏸️"}</span>
              <div>
                <div class="qr-title">${esc(share.name)}</div>
                <button class="qr-path qr-path-btn" data-share-open-dir="${share.id}" title="在文件管理器中打开">${esc(share.root_path)} · ${share.grants.length} 个对象</button>
              </div>
              <div class="qr-actions">
                <button class="qr-btn" data-share-open-dir="${share.id}" title="在文件管理器中打开共享目录">打开文件夹</button>
                <button class="qr-btn" data-share-toggle="${share.id}" data-active="${share.active ? "1" : "0"}">${share.active ? "暂停" : "恢复"}</button>
                <button class="qr-btn ghost danger" data-share-delete="${share.id}">删除</button>
              </div>
            </div>
            ${grants}
            <div class="qr-grant">
              <select class="qr-select" data-add-principal="${share.id}">
                ${verified.map((contact) => `<option value="peer:${contact.fingerprint}">好友：${esc(contact.remark || contact.display_name)}</option>`).join("")}
                ${ownedGroups.map((group) => `<option value="group:${group.id}">群：${esc(group.name)}（${group.member_count} 人）</option>`).join("")}
              </select>
              <select class="qr-select" data-add-perm="${share.id}">
                <option value="read">仅查看</option>
                <option value="readwrite">读写</option>
              </select>
              <input class="qr-input" style="width:92px" type="number" min="0" step="1" value="4" data-add-quota="${share.id}" title="配额（GiB，0 = 不限）">
              <span class="qr-muted">GiB</span>
              <button class="qr-btn primary" data-add-grant="${share.id}">添加授权</button>
            </div>
          </div>`;
          })
          .join("");

  return `
    ${shareCards}
    <div class="qr-card">
      <div class="qr-head">
        <div class="qr-title">新建共享</div>
      </div>
      <div class="qr-grant">
        <input class="qr-input wide" placeholder="共享名称" value="${esc(newName)}" data-field="new-name">
        <input class="qr-input wide" placeholder="本地目录路径" value="${esc(newPath)}" data-field="new-path">
        <button class="qr-btn" data-action="pick-dir">浏览…</button>
        <button class="qr-btn primary" data-action="create-share">创建共享</button>
      </div>
      <div class="qr-grant"><span class="qr-muted">目录只保存在本机，对方只看到共享名称；删除共享不会删除目录里的文件。</span></div>
    </div>`;
}

function renderReceived(): string {
  const list =
    received.length === 0
      ? `<div class="qr-empty">还没有收到的共享。点击「刷新」向已确认的好友查询共享。</div>`
      : received
          .map(
            (share) => `
        <div class="qr-card">
          <div class="qr-head">
            <span style="font-size:18px">📄</span>
            <div>
              <div class="qr-title">${esc(share.name)}
                <span class="qr-chip">${share.permission === "readwrite" ? "读写" : "仅查看"}</span>
                ${share.group_name ? `<span class="qr-chip group">群：${esc(share.group_name)}</span>` : ""}
              </div>
              <div class="qr-path">来自 ${esc(share.owner_name)} · 配额 ${fmtBytes(share.quota_bytes)}${share.quota_bytes === 0 ? "（不限）" : ""} · 已用 ${fmtBytes(share.used_bytes)}</div>
            </div>
            <div class="qr-actions">
              <button class="qr-btn primary" data-open-share="${share.owner}|${share.share_id}">浏览</button>
            </div>
          </div>
        </div>`,
          )
          .join("");

  let browse = "";
  const share = selectedShare;
  if (share) {
    const crumbs = browsePath.split("/").filter(Boolean);
    const crumbHtml = crumbs
      .map((segment, index) => {
        const path = crumbs.slice(0, index + 1).join("/");
        return `<button data-dir="${esc(path)}">${esc(segment)}</button><span class="qr-muted">/</span>`;
      })
      .join("");
    const canWrite = share.permission === "readwrite";
    const rows =
      entries.length === 0
        ? `<tr><td colspan="4" class="qr-empty">${browseNotice ? esc(browseNotice) : "目录为空"}</td></tr>`
        : entries
            .map(
              (entry) => `
          <tr data-row-path="${esc(entry.path)}">
            <td><span class="qr-file">${entry.dir ? "📁" : "📄"} ${esc(entry.name)}</span></td>
            <td class="qr-muted">${entry.dir ? "目录" : fmtBytes(entry.size)}</td>
            <td class="qr-muted">${new Date(entry.mtime * 1000).toLocaleString()}</td>
            <td style="text-align:right;white-space:nowrap">
              ${
                entry.dir
                  ? `<button class="qr-btn" data-dir="${esc(entry.path)}">进入</button>`
                  : `<button class="qr-btn" data-open-file="${esc(entry.path)}" title="点击打开">打开</button>
                     <button class="qr-btn" data-download="${esc(entry.path)}">下载</button>
                     ${share.permission === "readwrite" ? `<button class="qr-btn primary" data-upload-local="${esc(entry.path)}" title="把本地编辑后的副本写回共享">回写</button>` : ""}`
              }
            </td>
          </tr>`,
            )
            .join("");
    browse = `
      <div style="margin-top:16px">
        <div class="qr-crumb">
          <span>📄 ${esc(share.name)} · 来自 ${esc(share.owner_name)}</span>
          <button data-dir="">根目录</button>
          ${crumbs.length ? `<span class="qr-muted">/</span>${crumbHtml}` : ""}
          <span class="qr-spacer" style="flex:1"></span>
          ${canWrite ? `<button class="qr-btn primary" data-action="upload" ${busy ? "disabled" : ""}>⬆ 上传到当前目录</button>` : `<span class="qr-muted">仅查看权限</span>`}
        </div>
        ${browseNotice ? `<div class="qr-notice">${esc(browseNotice)}</div>` : ""}
        <table class="qr-table">
          <tr><th>名称</th><th>大小</th><th>修改时间</th><th style="text-align:right">操作</th></tr>
          ${rows}
        </table>
        <div class="qr-muted" style="margin-top:8px">提示：双击文件也可直接打开；「读写」权限下打开并编辑后点「回写」即可保存回共享。</div>
      </div>`;
  }

  return `
    <div class="qr-callout">「收到的共享」列表来自各好友的上次在线缓存；浏览与下载需要对方在线可直连。写回仅对「读写」授权生效，冲突写入会被拒绝。</div>
    ${list}
    ${browse}`;
}

function findShare(id: string): QroostShareView | undefined {
  return shares.find((share) => share.id === id);
}

async function setGrant(
  shareId: string,
  kind: string,
  principal: string,
  permission: string,
  quotaBytes: number,
): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("v1_qroost_set_grant", {
      shareId,
      principalKind: kind,
      principal,
      permission,
      quotaBytes,
    });
    notice = "";
  } catch (error) {
    notice = displayError(error);
  }
  await refreshMine();
}

app.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>(
    "[data-tab],[data-action],[data-share-open-dir],[data-share-toggle],[data-share-delete],[data-grant-remove],[data-add-grant],[data-open-share],[data-dir],[data-download],[data-open-file],[data-upload-local]",
  );
  if (!target) return;
  if (target.dataset.tab === "mine" || target.dataset.tab === "received") {
    tab = target.dataset.tab;
    notice = "";
    render();
    if (tab === "received") void refreshReceived();
    return;
  }
  const action = target.dataset.action;
  if (action === "refresh") {
    if (tab === "mine") void refreshMine();
    else void refreshReceived();
    return;
  }
  if (action === "pick-dir") {
    void pickDirectory();
    return;
  }
  if (action === "create-share") {
    void createShare();
    return;
  }
  if (action === "upload") {
    void uploadEntry();
    return;
  }
  if (target.dataset.shareOpenDir) {
    if (!isTauri()) return;
    void invoke("v1_qroost_open_share_dir", { id: target.dataset.shareOpenDir }).catch((error) => {
      notice = displayError(error);
      render();
    });
    return;
  }
  if (target.dataset.shareToggle) {
    const share = findShare(target.dataset.shareToggle);
    if (!share || !isTauri()) return;
    void invoke("v1_qroost_update_share", { id: share.id, name: share.name, active: !share.active })
      .then(() => refreshMine())
      .catch((error) => {
        notice = displayError(error);
        render();
      });
    return;
  }
  if (target.dataset.shareDelete) {
    const shareId = target.dataset.shareDelete;
    void showConfirm("删除这个共享？仅删除配置，不会删除本地目录里的文件。").then((ok) => {
      if (!ok) return;
      return invoke("v1_qroost_delete_share", { id: shareId })
        .then(() => refreshMine())
        .catch((error) => {
          notice = displayError(error);
          render();
        });
    });
    return;
  }
  if (target.dataset.grantRemove) {
    const [kind, principal] = target.dataset.grantRemove.split("|");
    const shareId = target
      .closest<HTMLElement>(".qr-card")
      ?.querySelector<HTMLElement>("[data-share-toggle]")?.dataset.shareToggle;
    if (!shareId) return;
    void invoke("v1_qroost_remove_grant", { shareId, principalKind: kind, principal })
      .then(() => refreshMine())
      .catch((error) => {
        notice = displayError(error);
        render();
      });
    return;
  }
  if (target.dataset.addGrant) {
    const shareId = target.dataset.addGrant;
    const card = target.closest<HTMLElement>(".qr-card")!;
    const picked =
      card.querySelector<HTMLSelectElement>(`[data-add-principal="${shareId}"]`)?.value ?? "";
    const [kind, principal] = picked.split(":");
    const permission =
      card.querySelector<HTMLSelectElement>(`[data-add-perm="${shareId}"]`)?.value ?? "read";
    const quotaGib = Number(
      card.querySelector<HTMLInputElement>(`[data-add-quota="${shareId}"]`)?.value ?? "4",
    );
    if (!principal) {
      notice = "请选择授权对象";
      render();
      return;
    }
    const quotaBytes = Math.max(
      0,
      Math.round((Number.isFinite(quotaGib) ? quotaGib : 0) * 1024 * 1024 * 1024),
    );
    void setGrant(shareId, kind, principal, permission, quotaBytes);
    return;
  }
  if (target.dataset.openShare) {
    const [owner, shareId] = target.dataset.openShare.split("|");
    const share = received.find((item) => item.owner === owner && item.share_id === shareId);
    if (share) void browseSelect(share, "");
    return;
  }
  if (target.dataset.dir !== undefined) {
    if (selectedShare) void browseSelect(selectedShare, target.dataset.dir);
    return;
  }
  if (target.dataset.download) {
    const entry = entries.find((item) => item.path === target.dataset.download);
    if (entry) void downloadEntry(entry);
    return;
  }
  if (target.dataset.openFile) {
    const entry = entries.find((item) => item.path === target.dataset.openFile);
    if (entry) void openEntry(entry);
    return;
  }
  if (target.dataset.uploadLocal) {
    const entry = entries.find((item) => item.path === target.dataset.uploadLocal);
    if (entry) void uploadEdited(entry);
  }
});

app.addEventListener("change", (event) => {
  const target = event.target as HTMLElement;
  if (target.matches("select[data-grant-perm]")) {
    const select = target as HTMLSelectElement;
    const [kind, principal] = select.dataset.grantPerm!.split("|");
    const shareId = select
      .closest<HTMLElement>(".qr-card")
      ?.querySelector<HTMLElement>("[data-share-toggle]")?.dataset.shareToggle;
    const share = shareId ? findShare(shareId) : undefined;
    const grant = share?.grants.find(
      (item) => item.principal_kind === kind && item.principal === principal,
    );
    if (share && grant) {
      void setGrant(share.id, kind, principal, select.value, grant.quota_bytes);
    }
    return;
  }
  if (target.matches("input[data-grant-quota]")) {
    const input = target as HTMLInputElement;
    const [kind, principal] = input.dataset.grantQuota!.split("|");
    const shareId = input
      .closest<HTMLElement>(".qr-card")
      ?.querySelector<HTMLElement>("[data-share-toggle]")?.dataset.shareToggle;
    const share = shareId ? findShare(shareId) : undefined;
    const grant = share?.grants.find(
      (item) => item.principal_kind === kind && item.principal === principal,
    );
    const gib = Number(input.value);
    if (share && grant && Number.isFinite(gib) && gib >= 0) {
      void setGrant(
        share.id,
        kind,
        principal,
        grant.permission,
        Math.round(gib * 1024 * 1024 * 1024),
      );
    }
    return;
  }
  if (target.matches("input[data-field='new-name']")) {
    newName = (target as HTMLInputElement).value;
  }
  if (target.matches("input[data-field='new-path']")) {
    newPath = (target as HTMLInputElement).value;
  }
});

app.addEventListener("dblclick", (event) => {
  const row = (event.target as HTMLElement).closest<HTMLElement>("tr[data-row-path]");
  if (!row || !selectedShare) return;
  const path = row.dataset.rowPath ?? "";
  const entry = entries.find((item) => item.path === path);
  if (!entry) return;
  if (entry.dir) void browseSelect(selectedShare, entry.path);
  else void openEntry(entry);
});

void refreshMine();
