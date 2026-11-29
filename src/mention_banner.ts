import "./mention_banner.css";
import { t } from "./i18n";
import {
  mentionBannerState,
  mentionStorageKey,
  parseViewedMentions,
  serializeViewedMentions,
} from "./mention_banner_state";

/// Watches the group chat DOM instead of patching the chat component: the existing
/// .mention-badge already marks an incoming message that mentions the current user.
/// Message ids are globally unique, so one local "viewed" set covers every group.
export class MentionBanner {
  private root: HTMLElement | null;
  private observer: MutationObserver | null = null;
  private viewed = new Set<string>();
  private pending: string[] = [];
  private scheduled = false;

  constructor(root: HTMLElement | null) {
    this.root = root;
  }

  start(): void {
    if (!this.root) return;
    this.viewed = this.readViewed();
    this.observer = new MutationObserver(() => this.schedule());
    this.observer.observe(this.root, { childList: true, subtree: true });
    document.addEventListener(
      "click",
      (event) => {
        const target = event.target as HTMLElement | null;
        if (!target?.closest('[data-action="group-mention-next"]')) return;
        event.stopPropagation();
        this.showNext();
      },
      true,
    );
    this.sync();
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.sync();
    });
  }

  sync(): void {
    const history = this.root?.querySelector<HTMLElement>("#group-history");
    if (!history) {
      this.pending = [];
      return;
    }
    const banner = this.ensureBanner(history);
    const ids = [...history.querySelectorAll(".mention-badge")]
      .map((badge) => badge.closest<HTMLElement>(".message-row")?.dataset.id)
      .filter((id): id is string => !!id);
    const state = mentionBannerState(ids, this.viewed);
    this.pending = state.pending;
    const labelText = state.label ? t(state.label) : "";
    banner.hidden = state.pending.length === 0;
    // textContent writes replace text nodes, which the subtree observer would see
    // as new mutations; only write when the value actually changed.
    const label = banner.querySelector<HTMLElement>(".mention-banner-text");
    if (label && label.textContent !== labelText) label.textContent = labelText;
    const count = banner.querySelector<HTMLElement>(".mention-banner-count");
    if (count) {
      if (count.textContent !== state.count) count.textContent = state.count;
      count.hidden = !state.count;
    }
    const aria = state.pending.length ? `${labelText}（${state.pending.length}）` : "";
    if (banner.getAttribute("aria-label") !== aria) banner.setAttribute("aria-label", aria);
  }

  /// Each activation consumes the earliest unviewed mention; the next one advances.
  showNext(): void {
    this.sync();
    const target = this.pending[0];
    if (!target) return;
    this.viewed.add(target);
    this.writeViewed();
    this.sync();
    const node = this.root?.querySelector<HTMLElement>(`#group-messages [data-id="${target}"]`);
    if (!node) return;
    node.scrollIntoView({ block: "center" });
    node.classList.add("jump-target");
    window.setTimeout(() => node.classList.remove("jump-target"), 1600);
  }

  private ensureBanner(history: HTMLElement): HTMLButtonElement {
    const existing = history.querySelector<HTMLButtonElement>("#group-mention-banner");
    if (existing) return existing;
    const banner = document.createElement("button");
    banner.id = "group-mention-banner";
    banner.className = "mention-banner";
    banner.type = "button";
    banner.hidden = true;
    banner.dataset.action = "group-mention-next";
    const mark = document.createElement("span");
    mark.className = "mention-banner-mark";
    mark.textContent = "@";
    const label = document.createElement("span");
    label.className = "mention-banner-text";
    const count = document.createElement("span");
    count.className = "mention-banner-count";
    count.hidden = true;
    banner.append(mark, label, count);
    const list = history.querySelector("#group-messages");
    if (list) history.insertBefore(banner, list);
    else history.append(banner);
    return banner;
  }

  private readViewed(): Set<string> {
    try {
      return parseViewedMentions(localStorage.getItem(mentionStorageKey()));
    } catch {
      return new Set<string>();
    }
  }

  private writeViewed(): void {
    try {
      localStorage.setItem(mentionStorageKey(), serializeViewedMentions(this.viewed));
    } catch {
      // Storage can be disabled; in-memory state still advances this session.
    }
  }
}

new MentionBanner(document.querySelector<HTMLElement>("#app")).start();
