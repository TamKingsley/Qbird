/// Standalone friend-circle window (moments.html), also embedded as an iframe
/// in the main app. Own posts come from moments.db; friends' posts come from a
/// volatile in-memory snapshot on the Rust side, refreshed on open.
///
/// UX v2: collapsed one-line composer, masonry feed with incremental refresh,
/// stable gradient avatars with click-to-view a person's circle, and
/// choice-based settings (no free-text prompts). This is the entire UI half
/// of the feature and can be removed with moments.css / moments_bridge.ts.
import "./style.css";
import "./moments.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { t } from "./i18n";
import { initTheme } from "./theme";
import { showImage } from "./image_viewer";
import {
  isAnimatedImageMime,
  isHeicMime,
  type MomentsSettings,
  type MomentsVisibility,
} from "./moments_bridge";

void initTheme();

type PostImage = {
  id: string;
  position: number;
  name: string;
  sha256: string;
  thumb: string;
};
type Like = { actor: string; createdAt: number };
type Comment = {
  id: string;
  actor: string;
  body: string;
  replyTo: string;
  createdAt: number;
  deletedAt: number | null;
};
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
/** True only in the standalone window; embedded mode uses the main-app sidebar. */
const standalone = window.parent === window;

let me = "";
let posts: Post[] = [];
let contacts: Contact[] = [];
let settings: MomentsSettings = { notifyMode: "all", followed: [] };
let status = "";
let busy = false;

let draftText = "";
let draftImages: DraftImage[] = [];
let draftVisibility: MomentsVisibility = "public";
let draftGroups: string[] = [];
let draftAllowed: string[] = [];
let composerExpanded = false;

/** Whether the overview rail is expanded in narrow (drawer) mode. */
let railOpen = false;

let viewAuthor: string | null = null;
/** "single" = WeChat-style single column; "waterfall" = multi-column masonry. */
let feedView: "single" | "waterfall" = readFeedView();

function readFeedView(): "single" | "waterfall" {
  try {
    return localStorage.getItem("moments_feed_view") === "single" ? "single" : "waterfall";
  } catch {
    return "waterfall";
  }
}
let newCount = 0;
/** Comment id being replied to, plus the post it belongs to. */
let replyTarget: { postId: string; commentId: string; name: string } | null = null;
/** Posts whose comment input is currently expanded. */
let openCommentBoxes = new Set<string>();
let knownIds = new Set<string>();
let openPanel: "settings" | "archive" | "post" | null = null;
let panelPostId = "";

const avatars = new Map<string, string | null>();
const AVATAR_GRADIENTS: [string, string][] = [
  ["#7aa2ff", "#4a7cf0"],
  ["#ffb37a", "#ff7a45"],
  ["#8fe0b0", "#2fbf71"],
  ["#c4a3ff", "#8b5cf6"],
  ["#7dd3fc", "#0ea5e9"],
  ["#fcd34d", "#f59e0b"],
  ["#f9a8d4", "#ec4899"],
  ["#5eead4", "#14b8a6"],
];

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

/** Stable gradient per identity so a missing avatar is never a grey blank. */
function avatarGradient(fingerprint: string): string {
  let hash = 0;
  for (const ch of fingerprint) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const [from, to] = AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
  return `linear-gradient(135deg, ${from}, ${to})`;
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

function avatarHtml(fingerprint: string, small = false, clickable = false): string {
  const cls = small ? "moments-avatar-sm" : "moments-avatar";
  const name = contactName(fingerprint);
  const initial = fingerprint === me ? "我" : Array.from(name.trim())[0]?.toUpperCase() || "?";
  const style = `background:${avatarGradient(fingerprint)}`;
  const attr = clickable
    ? ` data-action="view-author" data-author="${escapeText(fingerprint)}" role="button" tabindex="0" title="${escapeText(t("查看 {name} 的好友圈", { name }))}"`
    : "";
  const url = avatars.get(fingerprint);
  if (url) {
    return `<img class="${cls}${clickable ? " clickable" : ""}"${attr} src="${escapeText(url)}" alt="${escapeText(name)}">`;
  }
  return `<span class="${cls}${clickable ? " clickable" : ""}"${attr} style="${style}">${escapeText(initial)}</span>`;
}

function render(): void {
  const scroll = app.querySelector<HTMLElement>(".moments-scroll");
  const savedScroll = scroll?.scrollTop ?? 0;

  const visible = viewAuthor ? posts.filter((p) => p.author === viewAuthor) : posts;
  const feedClass = feedView === "waterfall" ? "moments-masonry" : "moments-feed";
  const body = visible.length
    ? `<div class="${feedClass}">${visible.map(postCard).join("")}</div>`
    : `<div class="moments-empty">${t("还没有动态，下拉刷新或稍后再来。")}</div>`;
  // Right rail (proposal D): only in single-column view; hidden when a single
  // author is selected or in waterfall mode where columns fill the width.
  const showRail = feedView === "single" && !viewAuthor;
  const railHtml = showRail
    ? `${railOpen ? `<div class="rail-backdrop" data-action="toggle-rail"></div>` : ""}
       <div class="moments-rail ${railOpen ? "open" : ""}">${rightRailHtml()}</div>`
    : "";
  const railToggle = showRail
    ? `<button class="rail-toggle" data-action="toggle-rail" aria-label="${t("速览")}" title="${t("速览")}">
         ${iconSingle()}<span>${t("速览")}</span>
       </button>`
    : "";

  app.innerHTML = `
    <div class="moments-shell">
      ${standalone ? miniRail() : ""}
      <div class="moments-main">
        <header class="moments-topbar"><h1>${t("好友圈")}</h1></header>
        ${viewAuthor ? authorBar(viewAuthor) : ""}
        <div class="moments-scroll">
          ${newCount > 0 && !viewAuthor ? `<button class="moments-newbar" data-action="scroll-top">↑ ${t("有 {n} 条新动态，点击查看", { n: newCount })}</button>` : ""}
          <div class="moments-canvas ${showRail ? "with-rail" : ""}">
            <div class="moments-column">
              ${viewBarHtml()}
              ${composerHtml()}
              ${body}
            </div>
          </div>
        </div>
      </div>
      ${railHtml}
      ${railToggle}
      ${panelHtml()}
    </div>`;

  const nextScroll = app.querySelector<HTMLElement>(".moments-scroll");
  if (nextScroll) nextScroll.scrollTop = savedScroll;
  if (composerExpanded) app.querySelector<HTMLTextAreaElement>("#moments-text")?.focus();

  bindEvents();
  for (const post of posts) {
    for (const like of post.likes) void loadAvatar(like.actor);
    if (post.author !== me) void loadAvatar(post.author);
  }
  for (const fp of settings.followed) void loadAvatar(fp);
}

/** Companion rail (proposal D): month stats, followed people, quick actions. */
function rightRailHtml(): string {
  const month = new Date();
  const prefix = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;
  const monthCount = posts.filter((p) => {
    const d = new Date(p.createdAt * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` === prefix;
  }).length;
  const authorCount = new Set(posts.map((p) => p.author)).size;
  const followed = settings.followed
    .map((fp) => contacts.find((c) => c.fingerprint === fp))
    .filter((c): c is Contact => !!c);
  return `<section class="moments-rail-card">
      <h3>${t("本月")}</h3>
      <div class="moments-rail-stat"><b>${monthCount}</b><span>${t("条动态")}</span></div>
      <div class="moments-rail-stat"><b>${authorCount}</b><span>${t("位好友")}</span></div>
    </section>
    <section class="moments-rail-card">
      <h3>${t("关注的人")}</h3>
      ${
        followed.length
          ? followed
              .map(
                (c) =>
                  `<button class="moments-rail-person" data-action="view-author" data-author="${escapeText(c.fingerprint)}">${avatarHtml(c.fingerprint, true)}<span>${escapeText(c.remark || c.display_name)}</span></button>`,
              )
              .join("")
          : `<p class="moments-hint">${t("还没有关注的人")}</p>`
      }
    </section>
    <section class="moments-rail-card">
      <h3>${t("快捷")}</h3>
      <button class="moments-rail-link" data-action="refresh">${t("刷新")}</button>
      <button class="moments-rail-link" data-action="settings">${t("提醒设置")}</button>
      <button class="moments-rail-link" data-action="archive">${t("归档")}</button>
    </section>`;
}

function viewBarHtml(): string {
  return `<div class="moments-viewbar" role="group" aria-label="${t("视图切换")}">
    <button data-action="set-view" data-view="single" class="${feedView === "single" ? "on" : ""}" title="${t("单列视图")}">${iconSingle()}<span>${t("单列")}</span></button>
    <button data-action="set-view" data-view="waterfall" class="${feedView === "waterfall" ? "on" : ""}" title="${t("多列瀑布流")}">${iconWaterfall()}<span>${t("多列")}</span></button>
  </div>`;
}

function iconSingle(): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="4" width="14" height="6" rx="1.4"/><rect x="5" y="14" width="14" height="6" rx="1.4"/></svg>`;
}
function iconWaterfall(): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6" height="9" rx="1.2"/><rect x="14" y="4" width="6" height="6" rx="1.2"/><rect x="4" y="16" width="6" height="4" rx="1.2"/><rect x="14" y="13" width="6" height="7" rx="1.2"/></svg>`;
}

function miniRail(): string {
  return `<nav class="moments-minirail" aria-label="${t("好友圈操作")}">
    <button data-action="settings" title="${t("提醒设置")}" aria-label="${t("提醒设置")}">${iconBell()}</button>
    <button data-action="refresh" title="${t("刷新")}" aria-label="${t("刷新")}">${iconRefresh()}</button>
    <button data-action="archive" title="${t("归档")}" aria-label="${t("归档")}">${iconArchive()}</button>
  </nav>`;
}

function iconBell(): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>`;
}
function iconRefresh(): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6"/></svg>`;
}
function iconArchive(): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 19h16"/></svg>`;
}

function authorBar(author: string): string {
  return `<div class="moments-authorbar">
    <button data-action="view-all" class="moments-btn ghost">← ${t("返回全部")}</button>
    ${avatarHtml(author, true)}
    <strong>${escapeText(contactName(author))}${t("的好友圈")}</strong>
  </div>`;
}

function composerHtml(): string {
  if (!composerExpanded) {
    return `<section class="moments-compose collapsed" data-action="expand-composer" role="button" tabindex="0">
      <span class="moments-compose-ph">${t("分享新鲜事…")}</span>
      <button class="moments-btn tiny" data-action="expand-composer">${t("图片")}</button>
      <button class="moments-btn tiny" data-action="expand-composer">${t("谁可以看")}</button>
      <button class="moments-btn primary tiny" data-action="expand-composer">${t("发布")}</button>
    </section>`;
  }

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

  const thumbs = draftImages
    .map(
      (image, index) => `
      <div class="moments-thumb" draggable="true" data-action="grid" data-index="${index}">
        <img src="${escapeText(image.thumb)}" alt="${escapeText(image.name)}">
        <button class="moments-grid-remove" data-action="remove-image" data-index="${index}" aria-label="${t("移除图片")}">×</button>
      </div>`,
    )
    .join("");
  const addTile =
    draftImages.length < 9
      ? `<button class="moments-thumb add" data-action="add-image" aria-label="${t("添加图片")}">＋</button>`
      : "";

  return `<section class="moments-compose expanded">
    <textarea id="moments-text" maxlength="2000" placeholder="${t("这一刻的想法…")}">${escapeText(draftText)}</textarea>
    <div class="moments-thumbs">${thumbs}${addTile}</div>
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
      <button class="moments-btn ghost tiny" data-action="collapse-composer">${t("收起")}</button>
      <button class="moments-btn primary tiny" data-action="publish" ${busy ? "disabled" : ""}>${t("发布")}</button>
    </div>
    ${picker}
    <div class="moments-status">${escapeText(status)}</div>
  </section>`;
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
    .map((img, index) => {
      const animated = isAnimatedThumb(img);
      return `<span class="moments-photo ${animated ? "animated" : ""}">
        <img src="${escapeText(img.thumb)}" loading="lazy" data-action="view-image" data-index="${index}" data-post="${escapeText(post.id)}" alt="${escapeText(img.name)}">
        ${animated ? `<i class="moments-anim-badge">GIF</i>` : ""}
      </span>`;
    })
    .join("")}</div>`;
}

function postCard(post: Post): string {
  const mine = post.author === me;
  const liked = post.likes.some((like) => like.actor === me);
  // Reply target display names come from peers; escape before embedding in the
  // placeholder attribute so quotes cannot break out of the tag.
  const replyingTo = replyTarget?.postId === post.id ? replyTarget.name : "";
  return `
    <article class="moments-post" data-post="${escapeText(post.id)}">
      <div class="moments-post-head">
        ${avatarHtml(post.author, false, true)}
        <div class="moments-meta">
          <span class="moments-author" data-action="view-author" data-author="${escapeText(post.author)}">${escapeText(contactName(post.author))}</span>
          <small>${formatTime(post.createdAt)} · ${visibilityLabel(post.visibility)}</small>
        </div>
        ${mine ? `<button class="moments-btn ghost tiny" data-action="post-menu" data-post="${escapeText(post.id)}">···</button>` : ""}
      </div>
      <div class="moments-post-body">
      ${post.text ? `<div class="moments-text">${escapeText(post.text)}</div>` : ""}
      ${photosHtml(post)}
      ${
        post.likes.length
          ? `<div class="moments-likes">${post.likes.map((like) => avatarHtml(like.actor, true, true)).join("")}<span class="moments-label">${post.likes.length} ${t("赞")}</span></div>`
          : ""
      }
      ${
        post.comments.length
          ? `<div class="moments-comments">${post.comments
              .map((c) => {
                const target = c.replyTo ? post.comments.find((x) => x.id === c.replyTo) : null;
                // A reply to a deleted comment shows a tombstone notice instead
                // of a broken "回复 ：" with no name.
                const replyToHtml = c.replyTo
                  ? target
                    ? `<em class="moments-comment-replyto">${t("回复")}</em><b class="moments-comment-name">${escapeText(contactName(target.actor))}</b>`
                    : `<em class="moments-comment-replyto">${t("回复")}</em><span class="moments-comment-deleted-target">${t("该评论已被删除")}</span>`
                  : "";
                const mine = c.actor === me;
                return `<div class="moments-comment ${c.deletedAt ? "deleted" : ""}">
                  <span class="moments-comment-text"><b class="moments-comment-name">${escapeText(contactName(c.actor))}</b>${replyToHtml}：${c.deletedAt ? `<span class="moments-comment-deleted">${t("该评论已被删除")}</span>` : escapeText(c.body)}</span>
                  ${c.deletedAt ? "" : `<button class="moments-reply-btn" data-action="reply" data-post="${escapeText(post.id)}" data-comment="${escapeText(c.id)}" data-name="${escapeText(contactName(c.actor))}">${t("回复")}</button>`}
                  ${mine && !c.deletedAt ? `<button class="moments-comment-del" data-action="delete-comment" data-post="${escapeText(post.id)}" data-comment="${escapeText(c.id)}" title="${t("删除评论")}" aria-label="${t("删除评论")}">×</button>` : ""}
                </div>`;
              })
              .join("")}</div>`
          : ""
      }
      <div class="moments-actions">
        <button class="moments-action ${liked ? "on" : ""}" data-action="like" data-post="${escapeText(post.id)}" data-liked="${liked}">${liked ? t("取消") : t("赞")}</button>
        <button class="moments-action" data-action="comment" data-post="${escapeText(post.id)}">${t("评论")}</button>
      </div>
      <div class="moments-comment-input" id="comment-box-${escapeText(post.id)}" ${openCommentBoxes.has(post.id) ? "" : "hidden"}>
        ${
          replyTarget?.postId === post.id
            ? `<div class="moments-reply-hint">${t("回复")} <b>${escapeText(replyTarget.name)}</b><button class="moments-reply-cancel" data-action="cancel-reply">${t("取消回复")}</button></div>`
            : ""
        }
        <div class="moments-comment-input-row">
          <input type="text" maxlength="500" data-comment-input="${escapeText(post.id)}" placeholder="${replyingTo ? escapeText(`${t("回复")} ${replyingTo}…`) : t("说点什么…")}">
          <button class="moments-btn" data-action="send-comment" data-post="${escapeText(post.id)}">${t("发送")}</button>
        </div>
      </div>
      </div>
    </article>`;
}

function panelHtml(): string {
  if (!openPanel) return "";
  if (openPanel === "settings") {
    const modeOptions: [MomentsSettings["notifyMode"], string][] = [
      ["all", t("全部动态")],
      ["followed", t("仅关注的人")],
      ["off", t("不提醒")],
    ];
    return `<div class="moments-dialog-overlay" data-action="close-panel">
      <div class="moments-dialog" role="dialog" aria-modal="true">
        <h3>${t("提醒设置")}</h3>
        <p class="moments-label">${t("提醒方式")}</p>
        <div class="moments-seg">${modeOptions
          .map(
            ([value, label]) =>
              `<button data-action="set-mode" data-mode="${value}" class="${settings.notifyMode === value ? "on" : ""}">${escapeText(label)}</button>`,
          )
          .join("")}</div>
        <p class="moments-label">${t("关注的人")}</p>
        <div class="moments-follow-list">${
          contacts
            .filter((c) => c.trust_state === "verified")
            .map((c) => {
              const on = settings.followed.includes(c.fingerprint);
              return `<button class="moments-chip ${on ? "on" : ""}" data-action="toggle-follow" data-fp="${escapeText(c.fingerprint)}">${on ? "✓ " : "＋ "}${escapeText(c.remark || c.display_name)}</button>`;
            })
            .join("") || `<span class="moments-hint">${t("暂无好友")}</span>`
        }</div>
        <div class="moments-dialog-actions"><button class="moments-btn primary" data-action="save-settings">${t("完成")}</button></div>
      </div>
    </div>`;
  }
  if (openPanel === "archive") {
    return `<div class="moments-dialog-overlay" data-action="close-panel">
      <div class="moments-dialog" role="dialog" aria-modal="true">
        <h3>${t("归档")}</h3>
        <p class="moments-hint">${t("归档绑定当前身份指纹，仅可在本身份导入。")}</p>
        <div class="moments-dialog-actions">
          <button class="moments-btn" data-action="export-archive">${t("导出归档")}</button>
          <button class="moments-btn" data-action="import-archive">${t("导入归档")}</button>
          <button class="moments-btn ghost" data-action="close-panel">${t("取消")}</button>
        </div>
        <div class="moments-status">${escapeText(status)}</div>
      </div>
    </div>`;
  }
  const post = posts.find((p) => p.id === panelPostId);
  if (!post) return "";
  return `<div class="moments-dialog-overlay" data-action="close-panel">
    <div class="moments-dialog" role="dialog" aria-modal="true">
      <h3>${t("动态操作")}</h3>
      <div class="moments-menu">
        <button data-action="set-private" data-post="${escapeText(post.id)}">${t("设为私密")}</button>
        <button data-action="set-public" data-post="${escapeText(post.id)}">${t("改为公开")}</button>
        <button data-action="delete-post" data-post="${escapeText(post.id)}" class="danger">${t("删除动态")}</button>
      </div>
      <div class="moments-dialog-actions"><button class="moments-btn ghost" data-action="close-panel">${t("取消")}</button></div>
    </div>
  </div>`;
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
    node.addEventListener("click", (event) => {
      if (openPanel && node.classList.contains("moments-dialog-overlay") && event.target !== node)
        return;
      void handleAction(action, node);
    });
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
        const pid = input.dataset.commentInput!;
        const replyTo = replyTarget?.postId === pid ? replyTarget.commentId : "";
        void sendComment(pid, input.value, replyTo);
      }
    });
  });

  const scroller = app.querySelector<HTMLElement>(".moments-scroll");
  scroller?.addEventListener(
    "wheel",
    (event) => {
      if (scroller.scrollTop <= 0 && event.deltaY < 0) void refresh();
    },
    { passive: true },
  );
}

/** Ctrl+V pasting images straight into the composer (proposal: screenshot paste). */
async function onPaste(event: ClipboardEvent): Promise<void> {
  const items = Array.from(event.clipboardData?.items ?? []);
  const images = items
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => {
      const f = item.getAsFile();
      return f
        ? { blob: f, name: `pasted-${Date.now()}.${item.type.split("/")[1] || "png"}` }
        : null;
    })
    .filter((x): x is { blob: File; name: string } => !!x);
  if (!images.length) return;
  event.preventDefault();
  if (draftImages.length >= 9) return;
  composerExpanded = true;
  await addImageBlobs(images);
}

async function handleAction(action: string, node: HTMLElement): Promise<void> {
  const postId = node.dataset.post ?? "";
  switch (action) {
    case "expand-composer":
      composerExpanded = true;
      render();
      break;
    case "collapse-composer":
      composerExpanded = false;
      render();
      break;
    case "publish":
      await publish();
      break;
    case "toggle-rail":
      railOpen = !railOpen;
      render();
      break;
    case "refresh":
      if (railOpen) railOpen = false;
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
      if (openCommentBoxes.has(postId)) {
        openCommentBoxes.delete(postId);
        replyTarget = null;
      } else {
        openCommentBoxes.add(postId);
      }
      render();
      app.querySelector<HTMLInputElement>(`[data-comment-input="${CSS.escape(postId)}"]`)?.focus();
      break;
    }
    case "reply": {
      replyTarget = {
        postId,
        commentId: node.dataset.comment ?? "",
        name: node.dataset.name ?? "",
      };
      openCommentBoxes.add(postId);
      render();
      app.querySelector<HTMLInputElement>(`[data-comment-input="${CSS.escape(postId)}"]`)?.focus();
      break;
    }
    case "cancel-reply":
      replyTarget = null;
      render();
      break;
    case "send-comment": {
      const input = app.querySelector<HTMLInputElement>(
        `[data-comment-input="${CSS.escape(postId)}"]`,
      );
      if (input?.value.trim()) {
        const replyTo = replyTarget?.postId === postId ? replyTarget.commentId : "";
        await sendComment(postId, input.value, replyTo);
        replyTarget = null;
      }
      break;
    }
    case "view-image": {
      const post = posts.find((p) => p.id === postId);
      const index = Number(node.dataset.index);
      const img = post?.images[index];
      if (img) await openImage(post!, img);
      break;
    }
    case "view-author":
      viewAuthor = node.dataset.author ?? null;
      openPanel = null;
      railOpen = false;
      render();
      break;
    case "view-all":
      viewAuthor = null;
      render();
      break;
    case "set-view":
      feedView = node.dataset.view === "single" ? "single" : "waterfall";
      try {
        localStorage.setItem("moments_feed_view", feedView);
      } catch {
        /* ignore */
      }
      render();
      break;
    case "scroll-top": {
      const scroller = app.querySelector<HTMLElement>(".moments-scroll");
      if (scroller) scroller.scrollTop = 0;
      newCount = 0;
      render();
      break;
    }
    case "post-menu":
      panelPostId = postId;
      openPanel = "post";
      render();
      break;
    case "settings":
      openPanel = "settings";
      railOpen = false;
      render();
      break;
    case "archive":
      openPanel = "archive";
      railOpen = false;
      render();
      break;
    case "close-panel":
      openPanel = null;
      render();
      break;
    case "set-mode":
      settings.notifyMode = node.dataset.mode as MomentsSettings["notifyMode"];
      render();
      break;
    case "toggle-follow": {
      const fp = node.dataset.fp!;
      settings.followed = settings.followed.includes(fp)
        ? settings.followed.filter((x) => x !== fp)
        : [...settings.followed, fp];
      render();
      break;
    }
    case "save-settings": {
      try {
        await invoke("v1_moments_set_settings", {
          notifyMode: settings.notifyMode,
          followed: settings.followed,
        });
        status = t("提醒设置已保存");
      } catch (error) {
        status = String(error);
      }
      openPanel = null;
      render();
      break;
    }
    case "set-private":
    case "set-public": {
      const visibility = action === "set-private" ? "private" : "public";
      try {
        await invoke("v1_moments_set_visibility", {
          id: postId,
          visibility,
          groups: [],
          allowed: [],
        });
        await loadPosts();
      } catch (error) {
        status = String(error);
        render();
      }
      openPanel = null;
      break;
    }
    case "delete-post": {
      if (!(await askConfirm(t("确定删除这条动态？")))) break;
      try {
        await invoke("v1_moments_delete", { id: postId });
        await loadPosts();
      } catch (error) {
        status = String(error);
        render();
      }
      openPanel = null;
      break;
    }
    case "delete-comment": {
      if (!(await askConfirm(t("确定删除这条评论？")))) break;
      try {
        await invoke("v1_moments_delete_comment", {
          postId,
          commentId: node.dataset.comment ?? "",
        });
        await loadPosts();
      } catch (error) {
        status = String(error);
        render();
      }
      break;
    }
    case "export-archive":
    case "import-archive":
      await archiveAction(action === "export-archive");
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
    composerExpanded = false;
    status = t("已发布");
    await loadPosts();
  } catch (error) {
    status = String(error);
  } finally {
    busy = false;
    render();
  }
}

/** Appends image blobs (from a file dialog or clipboard paste) to the draft. */
async function addImageBlobs(blobs: { blob: File; name: string }[]): Promise<void> {
  let added = 0;
  for (const { blob, name } of blobs) {
    if (draftImages.length >= 9) break;
    try {
      const dataUrl = await fileToDataUrl(blob);
      if (!dataUrl.startsWith("data:image/")) continue;
      draftImages.push({ name, thumb: await makeThumb(dataUrl), dataUrl });
      added += 1;
    } catch {
      // A single undecodable image must not abort the whole batch.
    }
  }
  if (added) status = t("已添加 {n} 张").replace("{n}", String(added));
  render();
}

async function addImages(): Promise<void> {
  if (!isTauri()) return;
  try {
    const picked = await openDialog({
      multiple: true,
      filters: [
        {
          name: "图片",
          extensions: ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"],
        },
      ],
    });
    const paths = typeof picked === "string" ? [picked] : (picked ?? []);
    const blobs: { blob: File; name: string }[] = [];
    for (const path of paths) {
      const dataUrl = await invoke<string>("v1_moments_read_image", { path });
      const mime = dataUrl.slice(dataUrl.indexOf(":") + 1, dataUrl.indexOf(";"));
      const name = path.split(/[\\/]/).pop() || "image";
      const raw = await (await fetch(dataUrl)).blob();
      blobs.push({ blob: new File([raw], name, { type: mime }), name });
    }
    await addImageBlobs(blobs);
  } catch (error) {
    status = String(error);
    render();
  }
}

/** Whether a post's thumbnail still carries its animation (kept verbatim). */
function isAnimatedThumb(img: PostImage): boolean {
  return isAnimatedImageMime(img.thumb);
}

/**
 * Produces a bounded data URL for the grid and P2P snapshot. Aware of async
 * image decoding (the old sync check truncated large JPEGs into broken URLs).
 * Animations are kept verbatim when small; stills become a square JPEG thumb.
 */
async function makeThumb(dataUrl: string): Promise<string> {
  const mime = dataUrl.slice(0, dataUrl.indexOf(","));
  if (isAnimatedImageMime(dataUrl) && dataUrl.length <= 22_000) return dataUrl;
  const img = new Image();
  img.src = dataUrl;
  try {
    await img.decode();
  } catch {
    // Decode failed: keep a short, valid slice rather than a broken URL.
    return dataUrl.length <= 18_000 ? dataUrl : dataUrl.slice(0, 18_000);
  }
  if (!img.naturalWidth) return dataUrl.slice(0, 18_000);
  const size = 240;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl.slice(0, 18_000);
  const scale = Math.min(size / img.naturalWidth, size / img.naturalHeight);
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
  let thumb = canvas.toDataURL("image/jpeg", 0.72);
  // WEBP/PNG with transparency still decode to canvas; keep quality bounded.
  if (thumb.length > 22_000) thumb = canvas.toDataURL("image/jpeg", 0.55);
  void mime;
  return thumb;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Converts a heic/heif blob to JPEG in the Rust backend (pure-Rust decoder). */
async function convertHeic(file: File): Promise<string> {
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  return invoke<string>("v1_moments_convert_heic", { bytes });
}

/** Reads a File/Blob image into a data URL, converting HEIC/HEIF on the way. */
async function fileToDataUrl(file: File): Promise<string> {
  // The file-dialog path already returns JPEG from Rust but keeps the original
  // file name (e.g. photo.heic), so trust the MIME type when one is present.
  const isHeic = isHeicMime(file.type) || (!file.type && isHeicMime(file.name));
  return isHeic ? convertHeic(file) : blobToDataUrl(file);
}

async function refresh(): Promise<void> {
  if (busy) return;
  busy = true;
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

async function sendComment(postId: string, body: string, replyTo: string): Promise<void> {
  try {
    await invoke("v1_moments_react", {
      postId,
      action: { type: "comment", body, replyTo },
    });
    openCommentBoxes.delete(postId);
    await loadPosts();
  } catch (error) {
    status = String(error);
    render();
  }
}

async function archiveAction(exporting: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    if (exporting) {
      const target = await saveDialog({ defaultPath: "moments-archive.json" });
      if (!target) return;
      await invoke("v1_moments_export", { path: target });
      status = t("好友圈归档已导出");
    } else {
      const source = await openDialog({ filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!source) return;
      const info = await invoke<{ matchesIdentity: boolean; postCount: number }>(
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
  const next = await invoke<Post[]>("v1_moments_list");
  const nextIds = new Set(next.map((p) => p.id));
  if (knownIds.size > 0) {
    const fresh = next.filter((p) => !knownIds.has(p.id) && p.author !== me).length;
    if (fresh > 0) newCount += fresh;
  }
  knownIds = nextIds;
  posts = next;
  await invoke("v1_moments_mark_seen").catch(() => undefined);
  render();
}

/** Opens an image: own posts read the local original; others fetch on demand. */
async function openImage(post: Post, img: PostImage): Promise<void> {
  if (!isTauri()) {
    showImage(img.thumb, img.name);
    return;
  }
  try {
    if (post.author === me) {
      const url = await invoke<string>("v1_moments_original_image", {
        postId: post.id,
        imageId: img.id,
      });
      showImage(url, img.name);
      return;
    }
    // Already fetched from the author this session?
    const cached = await invoke<string | null>("v1_moments_cached_image", {
      postId: post.id,
      imageId: img.id,
    });
    if (cached) {
      showImage(cached, img.name);
      return;
    }
    // Register before sending so a fast reply cannot race past the listener.
    let done = false;
    let off = () => undefined as void;
    off = await listen("qbird://moments-image", (event) => {
      const payload = event.payload as { postId: string; imageId: string; dataUrl?: string };
      if (done || payload.postId !== post.id || payload.imageId !== img.id) return;
      done = true;
      off();
      if (payload.dataUrl) showImage(payload.dataUrl, img.name);
      else
        void invoke<string | null>("v1_moments_cached_image", {
          postId: post.id,
          imageId: img.id,
        }).then((url) => url && showImage(url, img.name));
    });
    // If the author is offline there is no reply; release the listener so
    // repeated clicks cannot accumulate stale handlers.
    window.setTimeout(() => {
      if (!done) {
        done = true;
        off();
      }
    }, 8000);
    showImage(img.thumb, img.name);
    await invoke("v1_moments_request_image", {
      postId: post.id,
      imageId: img.id,
    }).catch(() => undefined);
  } catch {
    showImage(img.thumb, img.name);
  }
}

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
  // The friend circle has no use for WebView's native context menu (back,
  // reload, save-as, print, share). Keep the in-app interactions only.
  document.addEventListener("contextmenu", (event) => event.preventDefault());
  document.addEventListener("paste", (event) => {
    void onPaste(event);
  });
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data?.type) return;
    if (data.type === "qbird:moments-changed") void loadPosts();
    if (data.type === "qbird:moments-open-settings") {
      openPanel = "settings";
      render();
    }
    if (data.type === "qbird:moments-open-archive") {
      openPanel = "archive";
      render();
    }
    if (data.type === "qbird:moments-refresh") void refresh();
  });
}

void bootstrap();
