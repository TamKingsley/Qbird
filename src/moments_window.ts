/// Standalone friend-circle window (moments.html), also embedded as an iframe
/// in the main app. Own posts come from moments.db; friends' posts come from a
/// volatile in-memory snapshot on the Rust side, refreshed on open.
///
/// This file is the entire UI half of the feature. Together with moments.css,
/// moments.html, moments_bridge.ts and the Rust modules it can be removed
/// without touching chat, notes or tasks.
import "./style.css";
import "./moments.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { t } from "./i18n";
import { initTheme } from "./theme";
import { showImage } from "./image_viewer";
import type { MomentsSettings, MomentsVisibility } from "./moments_bridge";

void initTheme();

type PostImage = {
  id: string;
  position: number;
  name: string;
  sha256: string;
  thumb: string;
};
type Like = { actor: string; createdAt: number };
type Comment = { id: string; actor: string; body: string; createdAt: number };
type Post = {
  id: string;
  author: string;
  text: string;
  visibility: string;
  groups: string[];
  allowed: string[];
  images: PostImage[];
  likes: Like[];
  comments: Comment[];
  createdAt: number;
  deletedAt: number | null;
};
type Contact = {
  fingerprint: string;
  display_name: string;
  remark: string | null;
  category: string | null;
  trust_state: string;
};

type DraftImage = { name: string; thumb: string; dataUrl: string };

const app = document.querySelector<HTMLElement>("#app")!;

let me = "";
let posts: Post[] = [];
let contacts: Contact[] = [];
let settings: MomentsSettings = { notifyMode: "all", followed: [] };
let status = "";
let busy = false;

// Composer draft state
let draftText = "";
let draftImages: DraftImage[] = [];
let draftVisibility: MomentsVisibility = "public";
let draftGroups: string[] = [];
let draftAllowed: string[] = [];

// Avatar cache: fingerprint -> object URL (or null when unavailable)
const avatars = new Map<string, string | null>();

/// Minimal in-app dialogs (the project forbids native prompt/confirm/alert).
/// Self-contained so the feature stays decoupled from the notes window.
function askConfirm(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "moments-dialog-overlay";
    const card = document.createElement("div");
    card.className = "moments-dialog";
    const label = document.createElement("p");
    label.textContent = message;
    const actions = document.createElement("div");
    actions.className = "moments-dialog-actions";
    const cancel = document.createElement("button");
    cancel.className = "moments-btn";
    cancel.textContent = t("取消");
    const ok = document.createElement("button");
    ok.className = "moments-btn primary";
    ok.textContent = t("确定");
    actions.append(cancel, ok);
    card.append(label, actions);
    overlay.append(card);
    const close = (value: boolean) => {
      overlay.remove();
      resolve(value);
    };
    cancel.addEventListener("click", () => close(false));
    ok.addEventListener("click", () => close(true));
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(false);
    });
    document.body.append(overlay);
    ok.focus();
  });
}

function askPrompt(message: string, value = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "moments-dialog-overlay";
    const card = document.createElement("div");
    card.className = "moments-dialog";
    const label = document.createElement("p");
    label.textContent = message;
    const input = document.createElement("input");
    input.className = "moments-input";
    input.value = value;
    input.autocomplete = "off";
    const actions = document.createElement("div");
    actions.className = "moments-dialog-actions";
    const cancel = document.createElement("button");
    cancel.className = "moments-btn";
    cancel.textContent = t("取消");
    const ok = document.createElement("button");
    ok.className = "moments-btn primary";
    ok.textContent = t("确定");
    actions.append(cancel, ok);
    card.append(label, input, actions);
    overlay.append(card);
    const close = (result: string | null) => {
      overlay.remove();
      resolve(result);
    };
    cancel.addEventListener("click", () => close(null));
    ok.addEventListener("click", () => close(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") close(input.value);
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(null);
    });
    document.body.append(overlay);
    input.focus();
  });
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function contactName(fingerprint: string): string {
  if (fingerprint === me) return t("我");
  const c = contacts.find((item) => item.fingerprint === fingerprint);
  return c?.remark || c?.display_name || fingerprint.slice(0, 8);
}

function formatTime(ts: number): string {
  const diff = Date.now() / 1000 - ts;
  if (diff < 60) return t("刚刚");
  if (diff < 3600) return t("{n} 分钟前", { n: Math.floor(diff / 60) });
  if (diff < 86400) return t("{n} 小时前", { n: Math.floor(diff / 3600) });
  return new Date(ts * 1000).toLocaleString();
}

function visibilityLabel(value: string): string {
  switch (value) {
    case "public":
      return t("公开");
    case "friends":
      return t("仅好友");
    case "groups":
      return t("指定分组");
    case "specified":
      return t("指定好友");
    default:
      return t("私密");
  }
}

async function loadAvatar(fingerprint: string): Promise<void> {
  if (!isTauri() || avatars.has(fingerprint)) return;
  avatars.set(fingerprint, null);
  try {
    const cmd = fingerprint === me ? "v1_avatar" : "v1_peer_avatar";
    const args = fingerprint === me ? undefined : { peer: fingerprint };
    let bytes = await invoke<number[] | null>(cmd, args);
    if (fingerprint !== me) {
      const fetched = await invoke<boolean>("v1_fetch_peer_avatar", { peer: fingerprint }).catch(
        () => false,
      );
      if (fetched) bytes = await invoke<number[] | null>("v1_peer_avatar", { peer: fingerprint });
    }
    if (bytes?.length) {
      avatars.set(
        fingerprint,
        URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" })),
      );
      render();
    }
  } catch {
    avatars.set(fingerprint, null);
  }
}

function avatarHtml(fingerprint: string, small = false): string {
  const url = avatars.get(fingerprint);
  const name = escapeText(contactName(fingerprint));
  if (url)
    return `<img class="${small ? "moments-avatar-sm" : "moments-avatar"}" src="${escapeText(url)}" alt="${name}">`;
  return `<span class="${small ? "moments-avatar-sm" : "moments-avatar"}" style="display:inline-flex;align-items:center;justify-content:center;background:var(--line)">${escapeText(name.slice(0, 1))}</span>`;
}

function render(): void {
  const picker =
    draftVisibility === "specified"
      ? `<div class="moments-setting-row"><span class="moments-label">${t("可见好友")}：</span><div class="moments-follow-list">
        ${
          contacts
            .filter((c) => c.trust_state === "verified")
            .map((c) => {
              const on = draftAllowed.includes(c.fingerprint);
              return `<button class="moments-chip ${on ? "on" : ""}" data-action="pick-allowed" data-fp="${escapeText(c.fingerprint)}">${escapeText(c.remark || c.display_name)}</button>`;
            })
            .join("") || `<span class="moments-hint">${t("暂无好友")}</span>`
        }
      </div></div>`
      : draftVisibility === "groups"
        ? `<div class="moments-setting-row">${groupPickerHtml()}</div>`
        : "";

  const grid = draftImages
    .map(
      (image, index) => `
    <div class="moments-grid-item" draggable="true" data-action="grid" data-index="${index}">
      <img src="${escapeText(image.thumb)}" alt="${escapeText(image.name)}">
      <button class="moments-grid-remove" data-action="remove-image" data-index="${index}" aria-label="${t("移除图片")}">×</button>
    </div>`,
    )
    .join("");
  const addTile =
    draftImages.length < 9
      ? `<button class="moments-grid-add" data-action="add-image" aria-label="${t("添加图片")}">＋</button>`
      : "";

  app.innerHTML = `
    <div class="moments-shell">
      <header class="moments-topbar">
        <h1>${t("好友圈")}</h1>
        <span class="moments-spacer"></span>
        <button class="moments-btn ghost" data-action="settings" aria-label="${t("提醒设置")}">${t("提醒设置")}</button>
        <button class="moments-btn ghost" data-action="refresh" aria-label="${t("刷新")}">${t("刷新")}</button>
        <button class="moments-btn ghost" data-action="archive" aria-label="${t("归档")}">${t("归档")}</button>
      </header>
      <div class="moments-scroll">
        <div class="moments-column">
          <section class="moments-compose">
            <textarea id="moments-text" maxlength="2000" placeholder="${t("分享新鲜事…")}">${escapeText(draftText)}</textarea>
            <div class="moments-grid">${grid}${addTile}</div>
            <div class="moments-compose-row">
              <span class="moments-label">${t("谁可以看")}：</span>
              <select class="moments-select" id="moments-visibility">
                ${(["public", "friends", "groups", "specified", "private"] as MomentsVisibility[])
                  .map(
                    (v) =>
                      `<option value="${v}" ${v === draftVisibility ? "selected" : ""}>${visibilityLabel(v)}</option>`,
                  )
                  .join("")}
              </select>
              <span class="moments-spacer"></span>
              <button class="moments-btn primary" data-action="publish" ${busy ? "disabled" : ""}>${t("发布")}</button>
            </div>
            ${picker}
            <div class="moments-status">${escapeText(status)}</div>
          </section>
          ${posts.length ? posts.map(postCard).join("") : `<div class="moments-empty">${t("还没有动态，点右上角刷新拉取好友的内容。")}</div>`}
        </div>
      </div>
    </div>`;

  bindEvents();
  for (const post of posts) {
    for (const like of post.likes) void loadAvatar(like.actor);
    if (post.author !== me) void loadAvatar(post.author);
  }
  for (const fp of settings.followed) void loadAvatar(fp);
}

function groupPickerHtml(): string {
  const groups = Array.from(
    new Set(contacts.map((c) => c.category).filter((g): g is string => !!g)),
  );
  if (!groups.length) return `<span class="moments-hint">${t("通讯录里还没有分组")}</span>`;
  return groups
    .map((group) => {
      const on = draftGroups.includes(group);
      return `<button class="moments-chip ${on ? "on" : ""}" data-action="pick-group" data-group="${escapeText(group)}">${escapeText(group)}</button>`;
    })
    .join("");
}

function photosHtml(post: Post): string {
  if (!post.images.length) return "";
  const n = Math.min(post.images.length, 9);
  return `<div class="moments-photos n${n}">${post.images
    .slice(0, 9)
    .map(
      (img, index) =>
        `<img src="${escapeText(img.thumb)}" data-action="view-image" data-index="${index}" data-post="${escapeText(post.id)}" alt="${escapeText(img.name)}">`,
    )
    .join("")}</div>`;
}

function postCard(post: Post): string {
  const mine = post.author === me;
  const liked = post.likes.some((like) => like.actor === me);
  return `
    <article class="moments-post" data-post="${escapeText(post.id)}">
      <div class="moments-post-head">
        ${avatarHtml(post.author)}
        <div class="moments-meta">
          <span class="moments-author">${escapeText(contactName(post.author))}</span>
          <small>${formatTime(post.createdAt)} · ${visibilityLabel(post.visibility)}</small>
        </div>
        ${mine ? `<button class="moments-btn ghost" data-action="post-menu" data-post="${escapeText(post.id)}">···</button>` : ""}
      </div>
      ${post.text ? `<div class="moments-text">${escapeText(post.text)}</div>` : ""}
      ${photosHtml(post)}
      ${post.likes.length ? `<div class="moments-likes">${post.likes.map((like) => avatarHtml(like.actor, true)).join("")}<span class="moments-label">${post.likes.length} ${t("赞")}</span></div>` : ""}
      ${
        post.comments.length
          ? `<div class="moments-comments">${post.comments
              .map(
                (c) =>
                  `<div class="moments-comment"><b>${escapeText(contactName(c.actor))}</b>：${escapeText(c.body)}</div>`,
              )
              .join("")}</div>`
          : ""
      }
      <div class="moments-actions">
        <button class="moments-action ${liked ? "on" : ""}" data-action="like" data-post="${escapeText(post.id)}" data-liked="${liked}">${liked ? t("取消") : t("赞")}</button>
        <button class="moments-action" data-action="comment" data-post="${escapeText(post.id)}">${t("评论")}</button>
      </div>
      <div class="moments-comment-input" id="comment-box-${escapeText(post.id)}" hidden>
        <input type="text" maxlength="500" data-comment-input="${escapeText(post.id)}" placeholder="${t("说点什么…")}">
        <button class="moments-btn" data-action="send-comment" data-post="${escapeText(post.id)}">${t("发送")}</button>
      </div>
    </article>`;
}

function bindEvents(): void {
  app.querySelectorAll<HTMLElement>("[data-action]").forEach((node) => {
    const action = node.dataset.action;
    if (!action) return;
    if (action === "grid") {
      let from: number | null = null;
      node.addEventListener("dragstart", () => {
        from = Number(node.dataset.index);
        node.classList.add("dragging");
      });
      node.addEventListener("dragend", () => {
        node.classList.remove("dragging");
        from = null;
      });
      node.addEventListener("dragover", (e) => {
        e.preventDefault();
        node.classList.add("dragover");
      });
      node.addEventListener("dragleave", () => node.classList.remove("dragover"));
      node.addEventListener("drop", (e) => {
        e.preventDefault();
        node.classList.remove("dragover");
        const to = Number(node.dataset.index);
        if (from === null || from === to) return;
        const moved = draftImages.splice(from, 1)[0];
        draftImages.splice(to, 0, moved);
        render();
      });
      return;
    }
    node.addEventListener("click", () => void handleAction(action, node));
  });

  const text = app.querySelector<HTMLTextAreaElement>("#moments-text");
  text?.addEventListener("input", () => {
    draftText = text.value;
  });
  const visibility = app.querySelector<HTMLSelectElement>("#moments-visibility");
  visibility?.addEventListener("change", () => {
    draftVisibility = visibility.value as MomentsVisibility;
    render();
  });

  app.querySelectorAll<HTMLInputElement>("[data-comment-input]").forEach((input) => {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && input.value.trim()) {
        void sendComment(input.dataset.commentInput!, input.value);
      }
    });
  });
}

async function handleAction(action: string, node: HTMLElement): Promise<void> {
  const postId = node.dataset.post ?? "";
  switch (action) {
    case "publish":
      await publish();
      break;
    case "refresh":
      await refresh();
      break;
    case "add-image":
      await addImages();
      break;
    case "remove-image": {
      draftImages.splice(Number(node.dataset.index), 1);
      render();
      break;
    }
    case "pick-allowed": {
      const fp = node.dataset.fp!;
      draftAllowed = draftAllowed.includes(fp)
        ? draftAllowed.filter((x) => x !== fp)
        : [...draftAllowed, fp];
      render();
      break;
    }
    case "pick-group": {
      const g = node.dataset.group!;
      draftGroups = draftGroups.includes(g)
        ? draftGroups.filter((x) => x !== g)
        : [...draftGroups, g];
      render();
      break;
    }
    case "like":
      await react(postId, node.dataset.liked === "true" ? "unlike" : "like");
      break;
    case "comment": {
      const box = app.querySelector<HTMLElement>(`#comment-box-${CSS.escape(postId)}`);
      if (box) box.hidden = !box.hidden;
      break;
    }
    case "send-comment": {
      const input = app.querySelector<HTMLInputElement>(
        `[data-comment-input="${CSS.escape(postId)}"]`,
      );
      if (input?.value.trim()) await sendComment(postId, input.value);
      break;
    }
    case "view-image": {
      const post = posts.find((p) => p.id === postId);
      const img = post?.images[Number(node.dataset.index)];
      if (img) showImage(img.thumb, img.name);
      break;
    }
    case "post-menu":
      await postMenu(postId);
      break;
    case "settings":
      showSettings();
      break;
    case "archive":
      await showArchive();
      break;
  }
}

async function publish(): Promise<void> {
  if (busy) return;
  busy = true;
  status = t("发布中…");
  render();
  try {
    const images = draftImages.map((img) => ({
      name: img.name,
      thumb: img.thumb,
      dataUrl: img.dataUrl,
    }));
    await invoke("v1_moments_publish", {
      text: draftText,
      visibility: draftVisibility,
      groups: draftVisibility === "groups" ? draftGroups : [],
      allowed: draftVisibility === "specified" ? draftAllowed : [],
      images,
    });
    draftText = "";
    draftImages = [];
    draftAllowed = [];
    draftGroups = [];
    status = t("已发布");
    await loadPosts();
  } catch (error) {
    status = String(error);
  } finally {
    busy = false;
    render();
  }
}

async function addImages(): Promise<void> {
  if (!isTauri()) return;
  try {
    // Accept multiple image files through the dialog plugin; each becomes a
    // data URL for storage and a downscaled thumbnail for the 9-grid / wire.
    const picked = await openDialog({
      multiple: true,
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }],
    });
    const paths = typeof picked === "string" ? [picked] : (picked ?? []);
    for (const path of paths) {
      if (draftImages.length >= 9) break;
      const dataUrl = await invoke<string>("v1_moments_read_image", { path });
      const thumb = makeThumb(dataUrl);
      const name = path.split(/[\\/]/).pop() || "image.jpg";
      draftImages.push({ name, thumb, dataUrl });
    }
    status = picked ? t("已添加 {n} 张").replace("{n}", String(paths.length)) : "";
  } catch (error) {
    status = String(error);
  }
  render();
}

/** Produces a small square data URL for the grid and P2P snapshot. */
function makeThumb(dataUrl: string): string {
  // The backend enforces a byte cap; a 240px JPEG is comfortably below it.
  // Canvas is synchronous here, so no extra dependency is needed.
  const img = new Image();
  img.src = dataUrl;
  // If the image is not decoded yet, keep the original as the thumbnail; the
  // Rust layer rejects oversized thumbs rather than silently truncating.
  if (!img.complete || !img.naturalWidth) return dataUrl.slice(0, 20_000);
  const size = 240;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl.slice(0, 20_000);
  ctx.drawImage(img, 0, 0, size, size);
  return canvas.toDataURL("image/jpeg", 0.72);
}

async function refresh(): Promise<void> {
  if (busy) return;
  busy = true;
  status = t("正在拉取好友动态…");
  render();
  try {
    const reached = await invoke<number>("v1_moments_refresh");
    await new Promise((resolve) => setTimeout(resolve, 400)); // let snapshots land
    await loadPosts();
    status = t("已从 {n} 位好友更新").replace("{n}", String(reached));
  } catch (error) {
    status = String(error);
  } finally {
    busy = false;
    render();
  }
}

async function react(postId: string, kind: "like" | "unlike"): Promise<void> {
  try {
    await invoke("v1_moments_react", {
      postId,
      action: kind === "like" ? { type: "like" } : { type: "unlike" },
    });
    await loadPosts();
  } catch (error) {
    status = String(error);
    render();
  }
}

async function sendComment(postId: string, body: string): Promise<void> {
  try {
    await invoke("v1_moments_react", {
      postId,
      action: { type: "comment", body },
    });
    await loadPosts();
  } catch (error) {
    status = String(error);
    render();
  }
}

async function postMenu(postId: string): Promise<void> {
  const choice = await askPrompt(t("输入 1 设为私密，2 删除动态，其他取消："), "");
  if (choice === "1") {
    try {
      await invoke("v1_moments_set_visibility", {
        id: postId,
        visibility: "private",
        groups: [],
        allowed: [],
      });
      await loadPosts();
    } catch (error) {
      status = String(error);
      render();
    }
  } else if (choice === "2") {
    if (!(await askConfirm(t("确定删除这条动态？")))) return;
    try {
      await invoke("v1_moments_delete", { id: postId });
      await loadPosts();
    } catch (error) {
      status = String(error);
      render();
    }
  }
}

async function showSettings(): Promise<void> {
  const mode = await askPrompt(
    t("提醒方式：输入 all 全部 / followed 仅关注 / off 关闭"),
    settings.notifyMode,
  );
  if (mode === null) return;
  const valid = ["all", "followed", "off"].includes(mode) ? mode : settings.notifyMode;
  const followedCsv = await askPrompt(
    t("关注的好友指纹（逗号分隔，留空则无）："),
    settings.followed.join(","),
  );
  const followed = (followedCsv ?? settings.followed.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  settings = { notifyMode: valid as MomentsSettings["notifyMode"], followed };
  void invoke("v1_moments_set_settings", {
    notifyMode: settings.notifyMode,
    followed: settings.followed,
  })
    .then(() => {
      status = t("提醒设置已保存");
      render();
    })
    .catch((error) => {
      status = String(error);
      render();
    });
}

async function showArchive(): Promise<void> {
  const action = await askPrompt(t("输入 1 导出归档，2 导入归档，其他取消："), "");
  if (!isTauri() || (action !== "1" && action !== "2")) return;
  try {
    if (action === "1") {
      const target = await saveDialog({ defaultPath: "moments-archive.json" });
      if (!target) return;
      await invoke("v1_moments_export", { path: target });
      status = t("好友圈归档已导出");
    } else {
      const source = await openDialog({ filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!source) return;
      const info = await invoke<{ exporter: string; matchesIdentity: boolean; postCount: number }>(
        "v1_moments_inspect_archive",
        { path: source },
      );
      if (!info.matchesIdentity) {
        status = t("归档身份指纹与当前身份不匹配，已拒绝导入");
        render();
        return;
      }
      if (
        !(await askConfirm(
          t("归档包含 {n} 条动态，身份指纹匹配，确认导入？").replace("{n}", String(info.postCount)),
        ))
      )
        return;
      const count = await invoke<number>("v1_moments_import_archive", { path: source });
      status = t("已导入 {n} 条动态").replace("{n}", String(count));
      await loadPosts();
    }
  } catch (error) {
    status = String(error);
  }
  render();
}

async function loadPosts(): Promise<void> {
  posts = await invoke<Post[]>("v1_moments_list");
  await invoke("v1_moments_mark_seen").catch(() => undefined);
  render();
}

async function bootstrap(): Promise<void> {
  if (!isTauri()) {
    status = t("仅桌面应用支持好友圈");
    render();
    return;
  }
  try {
    const state = await Promise.all([
      invoke<string>("identity_fingerprint"),
      invoke<Contact[]>("v1_list_contacts"),
      invoke<MomentsSettings>("v1_moments_settings"),
    ]);
    me = state[0];
    contacts = state[1];
    settings = state[2];
    await loadPosts();
  } catch (error) {
    status = String(error);
    render();
  }

  if (isTauri()) {
    await listen("qbird://moments-changed", () => {
      void loadPosts();
    });
    await listen("qbird://moments-badge", () => {
      /* main window owns the badge */
    });
  }
  // Embedded mode: the main window forwards changes via postMessage because
  // the Tauri event bus is scoped per-webview and the iframe shares the parent.
  window.addEventListener("message", (event) => {
    if (event.data?.type === "qbird:moments-changed") void loadPosts();
  });
}

void bootstrap();
