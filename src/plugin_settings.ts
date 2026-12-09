// Settings → Plugins: card/list views plus the per-plugin detail panel.
//
// Everything here is a pure string builder so the layout can be unit tested
// without a DOM. main.ts owns the state and the event wiring; this module only
// renders the model it is given.

export type PluginRule = { extensions: string[]; max_bytes: number };

export type PluginEntry = {
  id: string;
  name: string;
  version: string;
  api: number;
  enabled: boolean;
  runtime: string;
  extensions: string[];
  rules: PluginRule[];
  disabled_extensions: string[];
  capabilities: string[];
  timeout_ms: number;
};

export type PluginPageModel = {
  /// Master switch; when off every plugin badge reads "not active".
  masterEnabled: boolean;
  plugins: PluginEntry[];
  notice: string;
  view: "card" | "list";
  /// Plugin id whose detail panel is open, if any.
  detail: string | null;
  /// Plugin id armed for removal; the second click really removes it.
  removePending: string;
  /// Install source waiting for the safety acknowledgement: "" when idle.
  /// Picking a file is the point of no return, so the warning comes first.
  safety: "" | "folder" | "zip";
};

type Translate = (key: string) => string;

const escape = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const formatBytes = (bytes: number): string => {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
};

const badge = (entry: PluginEntry, masterEnabled: boolean, tr: Translate): string => {
  if (!entry.enabled) return `<span class="plg-badge off">${escape(tr("plg.badgeOff"))}</span>`;
  if (!masterEnabled)
    return `<span class="plg-badge blocked">${escape(tr("plg.badgeBlocked"))}</span>`;
  return `<span class="plg-badge on">${escape(tr("plg.badgeOn"))}</span>`;
};

const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

/// Which formats another plugin already owns.
///
/// The host scans `plugins/<id>` in ascending order and takes the first rule
/// that claims the extension, so a smaller id always wins — and it wins
/// silently. Two plugins declaring the same format means one of them is
/// installed and does nothing, which reads as "that plugin is broken".
/// Reproducing the host's decision here is what lets the loser say so.
const shadowMap = (model: PluginPageModel): Map<string, { by: string; formats: string[] }[]> => {
  const byId = (a: PluginEntry, b: PluginEntry): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const enabled = model.plugins
    .filter((entry) => entry.enabled)
    .slice()
    .sort(byId);
  // A format switched off on a plugin is not a claim: the host's gate skips that
  // rule, so the next plugin claiming it takes over.
  const claims = (entry: PluginEntry): string[] =>
    entry.extensions.filter((extension) => !entry.disabled_extensions.includes(extension));
  const owner = new Map<string, PluginEntry>();
  for (const entry of enabled) {
    for (const extension of claims(entry)) if (!owner.has(extension)) owner.set(extension, entry);
  }
  const shadows = new Map<string, { by: string; formats: string[] }[]>();
  for (const entry of enabled) {
    const groups = new Map<string, string[]>();
    for (const extension of claims(entry)) {
      const winner = owner.get(extension);
      if (!winner || winner.id === entry.id) continue;
      groups.set(winner.name, [...(groups.get(winner.name) ?? []), extension]);
    }
    if (groups.size) {
      shadows.set(
        entry.id,
        [...groups].map(([by, formats]) => ({ by, formats })),
      );
    }
  }
  return shadows;
};

const shadowHtml = (
  entry: PluginEntry,
  shadows: ReturnType<typeof shadowMap>,
  tr: Translate,
): string => {
  const lines = shadows.get(entry.id);
  if (!lines) return "";
  const rows = lines
    .map((line) =>
      fill(escape(tr("plg.shadowLine")), {
        formats: escape(line.formats.join(" / ")),
        plugin: escape(line.by),
      }),
    )
    .map((line) => `<span>${line}</span>`)
    .join("");
  return `<p class="plg-shadow" role="status"><strong>${escape(tr("plg.shadowTitle"))}</strong>${rows}<small>${escape(
    tr("plg.shadowHint"),
  )}</small></p>`;
};

const chips = (entry: PluginEntry, tr: Translate): string => {
  if (entry.extensions.length === 0)
    return `<span class="plg-chip muted">${escape(tr("plg.none"))}</span>`;
  return entry.extensions
    .map((extension) => `<span class="plg-chip">${escape(extension)}</span>`)
    .join("");
};

const detailHtml = (entry: PluginEntry, model: PluginPageModel, tr: Translate): string => {
  const formats = entry.extensions
    .map((extension) => {
      const off = entry.disabled_extensions.includes(extension);
      return `<li class="plg-format">
        <span class="plg-chip">${escape(extension)}</span>
        <label class="plg-switch"><input type="checkbox" data-plugin-ext="${escape(entry.id)}" data-ext="${escape(extension)}" ${off ? "" : "checked"} aria-label="${escape(extension)}"><span class="plg-track"></span></label>
      </li>`;
    })
    .join("");
  const budgets = entry.rules
    .map(
      (rule) =>
        `${rule.extensions.map((item) => escape(item)).join(" / ")} · ${formatBytes(rule.max_bytes)}`,
    )
    .join("，");
  return `<div class="plg-detail">
    <dl class="plg-facts">
      <div><dt>${escape(tr("plg.id"))}</dt><dd>${escape(entry.id)}</dd></div>
      <div><dt>${escape(tr("plg.version"))}</dt><dd>${escape(entry.version)}</dd></div>
      <div><dt>${escape(tr("plg.api"))}</dt><dd>${entry.api}</dd></div>
      <div><dt>${escape(tr("plg.runtime"))}</dt><dd>${escape(entry.runtime)}</dd></div>
      <div><dt>${escape(tr("plg.timeout"))}</dt><dd>${entry.timeout_ms} ms</dd></div>
      <div><dt>${escape(tr("plg.ruleBudget"))}</dt><dd>${budgets}</dd></div>
      <div><dt>${escape(tr("plg.capabilities"))}</dt><dd>${
        entry.capabilities.length === 0
          ? escape(tr("plg.noCapabilities"))
          : entry.capabilities.map((item) => escape(item)).join("，")
      }</dd></div>
    </dl>
    <h4>${escape(tr("plg.formats"))}</h4>
    <ul class="plg-formats">${formats}</ul>
    <small>${escape(tr("plg.formatHint"))}</small>
    <div class="plg-detail-foot">
      <button class="plg-danger" data-action="remove-plugin" data-id="${escape(entry.id)}">${escape(
        model.removePending === entry.id ? tr("plg.confirmRemove") : tr("plg.remove"),
      )}</button>
    </div>
  </div>`;
};

const cardHtml = (
  entry: PluginEntry,
  model: PluginPageModel,
  tr: Translate,
  shadows: ReturnType<typeof shadowMap>,
): string => {
  const dim = model.masterEnabled && entry.enabled ? "" : " dim";
  const open = model.detail === entry.id;
  return `<article class="plg-card${dim}">
    <header class="plg-card-head">
      <div class="plg-card-title"><strong>${escape(entry.name)}</strong><small>v${escape(entry.version)}</small></div>
      ${badge(entry, model.masterEnabled, tr)}
    </header>
    <div class="plg-card-exts">${chips(entry, tr)}</div>
    ${shadowHtml(entry, shadows, tr)}
    <footer class="plg-card-foot">
      <label class="plg-switch"><input type="checkbox" data-plugin-toggle="${escape(entry.id)}" ${entry.enabled ? "checked" : ""} aria-label="${escape(tr("plg.enable"))}"><span class="plg-track"></span><span class="plg-switch-label">${escape(tr("plg.enable"))}</span></label>
      <button class="plg-link" data-action="plugin-detail" data-id="${escape(entry.id)}">${escape(
        open ? tr("plg.hideDetail") : tr("plg.detail"),
      )}</button>
    </footer>
    ${open ? detailHtml(entry, model, tr) : ""}
  </article>`;
};

const rowHtml = (
  entry: PluginEntry,
  model: PluginPageModel,
  tr: Translate,
  shadows: ReturnType<typeof shadowMap>,
): string => {
  const dim = model.masterEnabled && entry.enabled ? "" : " dim";
  const open = model.detail === entry.id;
  return `<li class="plg-row${dim}">
    <div class="plg-row-main">
      <div class="plg-card-title"><strong>${escape(entry.name)}</strong><small>v${escape(entry.version)}</small></div>
      <div class="plg-card-exts">${chips(entry, tr)}</div>
      ${shadowHtml(entry, shadows, tr)}
    </div>
    ${badge(entry, model.masterEnabled, tr)}
    <label class="plg-switch"><input type="checkbox" data-plugin-toggle="${escape(entry.id)}" ${entry.enabled ? "checked" : ""} aria-label="${escape(tr("plg.enable"))}"><span class="plg-track"></span></label>
    <button class="plg-link" data-action="plugin-detail" data-id="${escape(entry.id)}">${escape(
      open ? tr("plg.hideDetail") : tr("plg.detail"),
    )}</button>
    ${open ? `<div class="plg-row-detail">${detailHtml(entry, model, tr)}</div>` : ""}
  </li>`;
};

export function pluginSettingsHtml(model: PluginPageModel, tr: Translate): string {
  const count = model.plugins.length;
  const shadows = shadowMap(model);
  const body =
    count === 0
      ? `<div class="plg-empty"><strong>${escape(tr("plg.empty"))}</strong><small>${escape(
          tr("plg.emptyHint"),
        )}</small></div>`
      : model.view === "list"
        ? `<ul class="plg-list">${model.plugins.map((entry) => rowHtml(entry, model, tr, shadows)).join("")}</ul>`
        : `<div class="plg-grid">${model.plugins.map((entry) => cardHtml(entry, model, tr, shadows)).join("")}</div>`;
  const offNote = model.masterEnabled
    ? ""
    : `<p class="plg-banner" role="status">${escape(tr("plg.masterOff"))}</p>`;
  // Shown before the file picker, not after: once a plugin is installed the
  // decision has already been made. It says what the sandbox does not stop, so
  // "read-only" is not mistaken for "harmless".
  const safety = model.safety
    ? `<div class="plg-safety" role="alert">
      <strong>${escape(tr("plg.safetyTitle"))}</strong>
      <ul>
        <li>${escape(tr("plg.safetyReads"))}</li>
        <li>${escape(tr("plg.safetyBlocked"))}</li>
        <li>${escape(tr("plg.safetyCost"))}</li>
      </ul>
      <small>${escape(tr("plg.safetySource"))}</small>
    </div>`
    : "";
  return `<div class="plg-page">
    <div class="plg-master">
      <div class="plg-master-copy"><strong>${escape(tr("plg.master"))}</strong><small>${escape(
        tr("plg.masterDesc"),
      )}</small></div>
      <label class="plg-switch"><input type="checkbox" data-plugin-master ${model.masterEnabled ? "checked" : ""} aria-label="${escape(tr("plg.master"))}"><span class="plg-track"></span></label>
    </div>
    ${offNote}
    <div class="plg-toolbar">
      <span class="plg-count">${escape(tr("plg.count").replace("{count}", String(count)))}</span>
      <div class="plg-views" role="group" aria-label="${escape(tr("plg.viewLabel"))}">
        <button data-action="plugin-view" data-view="card" class="${model.view === "card" ? "selected" : ""}" aria-pressed="${model.view === "card"}">${escape(tr("plg.viewCard"))}</button>
        <button data-action="plugin-view" data-view="list" class="${model.view === "list" ? "selected" : ""}" aria-pressed="${model.view === "list"}">${escape(tr("plg.viewList"))}</button>
      </div>
    </div>
    ${model.notice ? `<p class="plg-notice" role="status">${escape(model.notice)}</p>` : ""}
    ${body}
    ${safety}
    <div class="plg-actions">${model.safety ? `<button class="outline" data-action="install-safety-cancel">${escape(tr("plg.safetyCancel"))}</button><button class="primary" data-action="install-safety-continue">${escape(tr("plg.safetyContinue"))}</button>` : `<button class="outline" data-action="install-plugin">${escape(tr("plg.install"))}</button><button class="outline" data-action="install-plugin-zip">${escape(tr("plg.installZip"))}</button>`}</div>
    <small class="plg-foot">${escape(tr("plg.footHint"))}</small>
  </div>`;
}
