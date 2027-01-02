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

/** Localized consent text: display the student's language, but a
 *  change in EITHER language flags the row — approving re-consents to
 *  both, and the other language is what another account/device reads. */
function localizedRow(
  key: string, labelKey: string,
  before: LocalizedText | undefined, after: LocalizedText | undefined, lang: string,
): ManifestDiffRow {
  const row = scalarRow(key, labelKey, localized(before, lang), localized(after, lang));
  row.changed = (before?.en ?? "") !== (after?.en ?? "")
    || (before?.ar ?? "") !== (after?.ar ?? "");
  return row;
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
  if (perms.has("ui.questionActions") && c.actions.some((a) => a.slot === "question.actions")) surfaces.push("questionActions");
  if (perms.has("ui.flashcardActions") && c.actions.some((a) => a.slot === "flashcard.actions")) surfaces.push("flashcardActions");
  if (perms.has("ui.lessonToolbar") && c.actions.some((a) => a.slot === "lesson.toolbar")) surfaces.push("lessonToolbar");
  if (perms.has("ui.commandPalette") && c.actions.some((a) => a.slot === "command.palette")) surfaces.push("commandPalette");
  if (perms.has("ui.notesActions") && c.actions.some((a) => a.slot === "notes.actions")) surfaces.push("notesActions");
  if (perms.has("ui.videoToolbar") && c.actions.some((a) => a.slot === "video.toolbar")) surfaces.push("videoToolbar");
  if (perms.has("ui.planActions") && c.actions.some((a) => a.slot === "plan.actions")) surfaces.push("planActions");
  if (perms.has("plugin.settings") && c.settings.length) surfaces.push("settings");
  return surfaces;
}

export function diffManifests(
  before: PluginManifest, after: PluginManifest, lang: string,
): ManifestDiffRow[] {
  const b = before.contributes;
  const a = after.contributes;
  return [
    scalarRow("version", "plugins.diffVersion", before.version, after.version),
    scalarRow("apiVersion", "plugins.diffApiVersion",
      String(before.apiVersion), String(after.apiVersion)),
    scalarRow("defaultInstalled", "plugins.diffDefaultInstalled",
      before.defaultInstalled ? "yes" : "no", after.defaultInstalled ? "yes" : "no"),
    localizedRow("name", "plugins.diffName", before.name, after.name, lang),
    localizedRow("description", "plugins.diffDescription",
      before.description, after.description, lang),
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
      (b.searchItems ?? []).map((item) => ({ id: item.id, text: searchText(item, lang) })),
      (a.searchItems ?? []).map((item) => ({ id: item.id, text: searchText(item, lang) }))),
    keyedRow("dashboardCards", "plugins.dashboardCards",
      (b.dashboardCards ?? []).map((card) => ({ id: card.id, text: cardText(card, lang) })),
      (a.dashboardCards ?? []).map((card) => ({ id: card.id, text: cardText(card, lang) }))),
    keyedRow("quizThemes", "plugins.quizThemes",
      (b.quizThemes ?? []).map((theme) => ({ id: theme.id, text: themeText(theme, lang) })),
      (a.quizThemes ?? []).map((theme) => ({ id: theme.id, text: themeText(theme, lang) }))),
  ];
}

function bothLangs(value: LocalizedText | undefined, lang: string): string {
  if (!value) return "";
  // Current language first; the other rides along when it differs so
  // a change there is visible (and flags the item modified), not
  // silently re-consented.
  const primary = localized(value, lang);
  const other = lang === "ar" ? value.en : value.ar;
  return other && other !== primary ? `${primary} / ${other}` : primary;
}

function actionText(
  action: PluginManifest["contributes"]["actions"][number], lang: string,
): string {
  const parts = [bothLangs(action.label, lang), action.kind, action.slot];
  if (action.description) parts.push(bothLangs(action.description, lang));
  // Full target, not just the host: a link retargeted within the same
  // domain is still a new destination the student approves.
  if (action.target) parts.push(action.target);
  if (action.destructive) parts.push("destructive");
  return parts.join(" · ");
}

function pageText(
  page: PluginManifest["contributes"]["pages"][number], lang: string,
): string {
  const parts = [bothLangs(page.label, lang), page.path];
  if (page.description) parts.push(bothLangs(page.description, lang));
  if (page.navigation) parts.push("navigation");
  // The blocks ARE the page the student will read: their text and
  // link destinations render in the diff, so a body-only rewrite
  // cannot hide behind an unchanged label/path.
  for (const block of page.blocks) {
    const bits: string[] = [block.type];
    if (block.title) bits.push(bothLangs(block.title, lang));
    if (block.body) bits.push(bothLangs(block.body, lang));
    if (block.href) bits.push(block.href);
    for (const item of block.items ?? []) bits.push(bothLangs(item, lang));
    parts.push(bits.join(": "));
  }
  return parts.join(" · ");
}

function settingText(
  field: PluginManifest["contributes"]["settings"][number], lang: string,
): string {
  const parts = [bothLangs(field.label, lang), field.type];
  if (field.description) parts.push(bothLangs(field.description, lang));
  if (field.default !== undefined && field.type !== "secret") {
    parts.push(`default: ${String(field.default)}`);
  }
  if (field.options?.length) {
    parts.push(field.options
      .map((option) => `${option.value} (${bothLangs(option.label, lang)})`).join("/"));
  }
  if (field.min !== undefined) parts.push(`min: ${field.min}`);
  if (field.max !== undefined) parts.push(`max: ${field.max}`);
  if (field.step !== undefined) parts.push(`step: ${field.step}`);
  return parts.join(" · ");
}

function searchText(
  item: PluginManifest["contributes"]["searchItems"][number], lang: string,
): string {
  const parts = [bothLangs(item.label, lang), `→ ${item.actionId}`];
  if (item.description) parts.push(bothLangs(item.description, lang));
  const keywords = [...(item.keywords?.en ?? []), ...(item.keywords?.ar ?? [])];
  if (keywords.length) parts.push(keywords.join(", "));
  return parts.join(" · ");
}

function cardText(
  card: PluginManifest["contributes"]["dashboardCards"][number], lang: string,
): string {
  const parts = [bothLangs(card.title, lang)];
  if (card.body) parts.push(bothLangs(card.body, lang));
  for (const item of card.items ?? []) parts.push(bothLangs(item, lang));
  if (card.actionId) parts.push(`→ ${card.actionId}`);
  if (card.source) parts.push(card.source);
  return parts.join(" · ");
}

function themeText(
  theme: PluginManifest["contributes"]["quizThemes"][number], lang: string,
): string {
  const parts = [bothLangs(theme.label, lang), theme.base];
  if (theme.description) parts.push(bothLangs(theme.description, lang));
  parts.push(JSON.stringify(theme.tokens), JSON.stringify(theme.layout));
  return parts.join(" · ");
}
