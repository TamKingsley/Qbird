import { t } from "./i18n";

export type SyncBannerData = {
  from: string;
  from_name: string;
  synced_at: number;
  first: number;
  last: number;
  count: number;
  truncated: boolean;
};

import { syncRangeLabel } from "./sync_range";

export { syncDay, syncRangeLabel } from "./sync_range";

/** Fill the banner host. Dismissal is delegated through data-action so it
 * survives the section being rebuilt on every render tick. */
export function renderSyncBanner(host: HTMLElement, banner: SyncBannerData | null): void {
  host.replaceChildren();
  if (!banner) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const text = document.createElement("div");
  text.className = "sync-banner-text";
  const title = document.createElement("strong");
  title.textContent = `${t("已同步最近消息")}（${banner.count}）`;
  const detail = document.createElement("span");
  const trimmed = banner.truncated ? ` · ${t("内容已截断")}` : "";
  detail.textContent = `${t("由")}${banner.from_name}${t("同步")} · ${new Date(banner.synced_at * 1000).toLocaleString()} · ${syncRangeLabel(banner.first, banner.last)}${trimmed}`;
  text.append(title, detail);
  const close = document.createElement("button");
  close.className = "outline sync-banner-close";
  close.dataset.action = "dismiss-sync-banner";
  close.textContent = t("关闭");
  close.setAttribute("aria-label", t("关闭"));
  host.append(text, close);
}
