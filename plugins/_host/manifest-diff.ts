import type { LocalizedText, PluginManifest } from "./types";

/**
 * Full manifest diff for the pending-update review. Approving an
 * update re-consents to the whole manifest, so the review must show
 * every consent-relevant field — permissions, domains, surfaces,
 * actions (with destinations), pages, settings (incl. secret
 * fields), search/dashboard/theme contributions and the identity
 * fields — not just the handful that happened to be rendered before.
 * Pure and dependency-free so scripts/test-plugins-sec-r2.mjs can
 * exercise it directly.
 */
export interface ManifestDiffRow {
  key: string;
  /** i18n key for the row label. */
  labelKey: string;
  before: string;
  after: string;
  changed: boolean;
  added: string[];
  removed: string[];
  modified: string[];
}

function localized(value: LocalizedText | undefined, lang: string): string {
  if (!value) return "";
  return lang === "ar" ? value.ar : value.en;
}

function hostOf(target: string | undefined): string | null {
  if (!target) return null;
  try {
    return new URL(target).hostname;
  } catch {
    return null;
  }
}

function setDiff(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const b = new Set(before);
  const a = new Set(after);
  return {
    added: [...a].filter((x) => !b.has(x)).sort(),
    removed: [...b].filter((x) => !a.has(x)).sort(),
  };
}

function scalarRow(
  key: string, labelKey: string, before: string, after: string,
): ManifestDiffRow {
  return { key, labelKey, before, after, changed: before !== after, added: [], removed: [], modified: [] };
}

function listRow(
  key: string, labelKey: string, before: string[], after: string[],
): ManifestDiffRow {
  const { added, removed } = setDiff(before, after);
  return {
    key, labelKey,
    before: before.join(", "), after: after.join(", "),
    changed: added.length > 0 || removed.length > 0,
    added, removed, modified: [],
  };
}

/** Items keyed by id: added/removed ids plus ids whose rendered
 *  description changed (a retargeted action, a text→secret field). */
function keyedRow(
  key: string, labelKey: string,
  before: Array<{ id: string; text: string }>,
  after: Array<{ id: string; text: string }>,
): ManifestDiffRow {
  const b = new Map(before.map((item) => [item.id, item.text]));
  const a = new Map(after.map((item) => [item.id, item.text]));
  const added = [...a.keys()].filter((id) => !b.has(id)).sort();
  const removed = [...b.keys()].filter((id) => !a.has(id)).sort();
  const modified = [...a.keys()]
    .filter((id) => b.has(id) && b.get(id) !== a.get(id)).sort();
  return {
    key, labelKey,
    before: before.map((item) => item.text).join("; "),
    after: after.map((item) => item.text).join("; "),
    changed: added.length > 0 || removed.length > 0 || modified.length > 0,
    added, removed, modified,
  };
}

/** Surfaces a manifest can appear on, derived the same way the host
 *  gates them: a ui.* permission plus the matching contribution. */
export function manifestSurfaces(manifest: PluginManifest): string[] {
  const perms = new Set(manifest.permissions);
  const c = manifest.contributes;
  const surfaces: string[] = [];
  if (perms.has("ui.action") && c.actions.length) surfaces.push("actions");
  if (perms.has("ui.page") && c.pages.length) surfaces.push("pages");
  if (perms.has("ui.search") && (c.searchItems?.length ?? 0)) surfaces.push("search");
  if (perms.has("ui.contextMenu")) surfaces.push("contextMenu");
  if (perms.has("ui.dashboard") && (c.dashboardCards?.length ?? 0)) surfaces.push("dashboard");
  if (perms.has("ui.navigation") && c.pages.some((page) => page.navigation)) surfaces.push("navigation");
  if (perms.has("ui.quizTheme") && (c.quizThemes?.length ?? 0)) surfaces.push("quizTheme");
  if (perms.has("plugin.settings") && c.settings.length) surfaces.push("settings");
  return surfaces;
}

export function diffManifests(
  before: PluginManifest, after: PluginManifest, lang: string,
): ManifestDiffRow[] {
  const b = before.contributes;
  const a = after.contributes;
  return [
    scalarRow("name", "plugins.diffName", localized(before.name, lang), localized(after.name, lang)),
    scalarRow("description", "plugins.diffDescription",
      localized(before.description, lang), localized(after.description, lang)),
    scalarRow("author", "plugins.diffAuthor", before.author, after.author),
    scalarRow("license", "plugins.license", before.license, after.license),
    scalarRow("trust", "plugins.trust", before.trust, after.trust),
    scalarRow("homepage", "plugins.homepage", before.homepage ?? "", after.homepage ?? ""),
    scalarRow("repository", "plugins.repository", before.repository ?? "", after.repository ?? ""),
    scalarRow("offline", "plugins.offline", before.offline?.mode ?? "", after.offline?.mode ?? ""),
    scalarRow("quota", "plugins.diffQuota",
      String(before.storageQuotaBytes), String(after.storageQuotaBytes)),
    listRow("permissions", "plugins.permissions", before.permissions, after.permissions),
    listRow("networkDomains", "plugins.networkDomains", before.networkDomains, after.networkDomains),
    listRow("surfaces", "plugins.diffSurfaces", manifestSurfaces(before), manifestSurfaces(after)),
    keyedRow("actions", "plugins.actions",
      b.actions.map((action) => ({ id: action.id, text: actionText(action, lang) })),
      a.actions.map((action) => ({ id: action.id, text: actionText(action, lang) }))),
    keyedRow("pages", "plugins.pages",
      b.pages.map((page) => ({ id: page.id, text: pageText(page, lang) })),
      a.pages.map((page) => ({ id: page.id, text: pageText(page, lang) }))),
    keyedRow("settings", "plugins.settings",
      b.settings.map((field) => ({ id: field.key, text: settingText(field, lang) })),
      a.settings.map((field) => ({ id: field.key, text: settingText(field, lang) }))),
    listRow("exporters", "plugins.exporters", b.exporters, a.exporters),
    listRow("webhookEvents", "plugins.events", b.webhookEvents, a.webhookEvents),
    keyedRow("searchItems", "plugins.searchItems",
      (b.searchItems ?? []).map((item) => ({ id: item.id, text: localized(item.label, lang) })),
      (a.searchItems ?? []).map((item) => ({ id: item.id, text: localized(item.label, lang) }))),
    keyedRow("dashboardCards", "plugins.dashboardCards",
      (b.dashboardCards ?? []).map((card) => ({ id: card.id, text: localized(card.title, lang) })),
      (a.dashboardCards ?? []).map((card) => ({ id: card.id, text: localized(card.title, lang) }))),
    keyedRow("quizThemes", "plugins.quizThemes",
      (b.quizThemes ?? []).map((theme) => ({ id: theme.id, text: `${localized(theme.label, lang)} (${theme.base})` })),
      (a.quizThemes ?? []).map((theme) => ({ id: theme.id, text: `${localized(theme.label, lang)} (${theme.base})` }))),
  ];
}

function actionText(
  action: PluginManifest["contributes"]["actions"][number], lang: string,
): string {
  const parts = [localized(action.label, lang), action.kind, action.slot];
  const host = action.kind === "link" ? hostOf(action.target) : null;
  if (host) parts.push(host);
  else if (action.target) parts.push(action.target);
  if (action.destructive) parts.push("destructive");
  return parts.join(" · ");
}

function pageText(
  page: PluginManifest["contributes"]["pages"][number], lang: string,
): string {
  const parts = [localized(page.label, lang), page.path];
  if (page.navigation) parts.push("navigation");
  const hosts = [...new Set(page.blocks
    .filter((block) => block.type === "link" && block.href)
    .map((block) => hostOf(block.href)).filter(Boolean))];
  if (hosts.length) parts.push(hosts.join(", "));
  return parts.join(" · ");
}

function settingText(
  field: PluginManifest["contributes"]["settings"][number], lang: string,
): string {
  const parts = [localized(field.label, lang), field.type];
  if (field.default !== undefined && field.type !== "secret") {
    parts.push(`default: ${String(field.default)}`);
  }
  if (field.options?.length) {
    parts.push(field.options.map((option) => option.value).join("/"));
  }
  return parts.join(" · ");
}
