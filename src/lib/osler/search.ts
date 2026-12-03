/**
 * Osler global search — unified search across every content type and the
 * settings/navigation surface.
 *
 * Sources:
 *   - Articles        → from `@/lib/osler/articles` (markdown library)
 *   - Question packs  → from `@/lib/osler/content` tree (quiz / bank / written)
 *   - Flashcard decks → from `@/lib/osler/content` tree (flashcard)
 *   - OSCE stations   → from `@/lib/osler/content` tree (osce)
 *   - Videos          → from `@/lib/osler/videos`
 *   - Settings        → static catalog below (labels + descriptions)
 *   - Navigation      → static catalog of top-level views
 *
 * The async loader is cached — repeat calls during a session are cheap.
 * The search function itself is synchronous and case-insensitive, matching
 * against a precomputed haystack per item so we don't recompute it on every
 * keystroke.
 */

import { listAllArticles, type ArticleMeta } from "@/lib/osler/articles";
import { onContentVersionChange } from "@/lib/osler/content-version";
import { flattenTree, loadCategoryTrees, ENGINE_META } from "@/lib/osler/content";
import { loadConfig, enabledEngines } from "@/lib/osler/config";
import { listAllVideos } from "@/lib/osler/videos";
import { notes as notesStore, noteFolders, type NoteRecord } from "@/lib/osler/storage";
import type { ContentTreeNode, EngineType } from "@/lib/osler/types";
import type { UiLang, StringKey } from "@/lib/osler/i18n";

/* ───────────────────────── Result types ──────────────────────────────── */

export type SearchKind =
  | "article"
  | "qbank"
  | "flashcard"
  | "osce"
  | "video"
  | "note"
  | "setting"
  | "nav";

export interface SearchResult {
  kind: SearchKind;
  /** Stable identifier for keyboard navigation / React keys. */
  id: string;
  /** Primary title shown in the result row. */
  title: string;
  /** Secondary line (subtitle / specialty / description). */
  subtitle?: string;
  /** A short optional tag like "Cardiology · 5 min read". */
  meta?: string;
  /** Payload used by the consumer to dispatch navigation. */
  payload:
    | { type: "article"; file: string }
    | { type: "pack"; uid: string; engine: EngineType }
    | { type: "video"; id: string; nodeUid: string }
    | { type: "note"; id: string }
    | { type: "setting"; section: string }
    | { type: "nav"; view: string };
  /** Pre-computed lowercase haystack — used by `searchAll`. */
  _haystack: string;
}

/* ───────────────────────── Static catalogs ───────────────────────────── */

export interface NavCatalogItem {
  view: string;
  labelKey: StringKey;
  /** Localised keywords (EN/AR) for matching, joined into the haystack. */
  keywords: string;
}

export const NAV_CATALOG: NavCatalogItem[] = [
  { view: "dashboard", labelKey: "nav.dashboard", keywords: "dashboard home overview اللوحة الرئيسية" },
  { view: "qbank", labelKey: "nav.qbank", keywords: "qbank q-bank quiz question bank test exam بنك الأسئلة" },
  { view: "learn", labelKey: "nav.learn", keywords: "learn hub study تعلّم" },
  { view: "library", labelKey: "nav.library", keywords: "library articles reference notes المكتبة" },
  { view: "flashcards", labelKey: "nav.flashcards", keywords: "flashcards decks spaced repetition البطاقات التعليمية" },
  { view: "osce", labelKey: "nav.osce", keywords: "osce clinical skills stations exam OSCE" },
  { view: "videos", labelKey: "nav.videos", keywords: "videos lectures player الفيديوهات" },
  { view: "profile", labelKey: "nav.profile", keywords: "profile account stats الملف الشخصي" },
  { view: "settings", labelKey: "nav.settings", keywords: "settings preferences configuration الإعدادات" },
];

export interface SettingCatalogItem {
  section: string;
  /** i18n key for the section label. */
  labelKey: StringKey;
  /** i18n key for a short description (falls back gracefully if missing). */
  descKey?: StringKey;
  /** Localised keywords (EN/AR) for matching. */
  keywords: string;
}

export const SETTINGS_CATALOG: SettingCatalogItem[] = [
  { section: "account", labelKey: "settings.section.account", keywords: "account profile email password auth google sync status export delete logout cloud الحساب" },
  { section: "sessions", labelKey: "settings.section.sessions", keywords: "sessions devices sign out logout security active login revoke الجلسات والأجهزة" },
  { section: "appearance", labelKey: "settings.theme.title", keywords: "theme appearance dark light color palette custom السمة" },
  { section: "language", labelKey: "settings.section.language", keywords: "language arabic english rtl ui direction locale اللغة" },
  { section: "ai", labelKey: "settings.section.ai", keywords: "ai assistant gemini api key model osce voice مساعد الذكاء الاصطناعي" },
  { section: "agents", labelKey: "settings.section.agents", keywords: "ai agents mcp token connect claude cursor api assistant study planner notes attempts وكلاء الذكاء الاصطناعي" },
  { section: "flashcards", labelKey: "flash.settings.title", keywords: "flashcard card typography font size spacing algorithm sm2 scheduler interval align width study إعدادات البطاقة" },
  { section: "shortcuts", labelKey: "settings.section.shortcuts", keywords: "keyboard shortcuts hotkeys bindings لوحة المفاتيح" },
  { section: "downloads", labelKey: "settings.section.downloads", keywords: "downloads offline cache storage service worker التنزيلات" },
  { section: "sync", labelKey: "settings.section.sync", keywords: "sync peer webrtc qr sync devices المزامنة" },
  { section: "native", labelKey: "settings.section.native", keywords: "native haptics view transitions wake lock network ios pwa blur status bar low power battery الميزات الأصلية" },
  { section: "privacy", labelKey: "settings.section.privacy", keywords: "privacy analytics opt out telemetry tracking do not track dnt data collection الخصوصية والتحليلات" },
  { section: "support", labelKey: "settings.section.support", descKey: "support.section.desc", keywords: "support help report problem bug ticket feedback contact admin issue الدعم" },
  { section: "backup", labelKey: "settings.section.backup", keywords: "backup restore export import file النسخ والاستعادة" },
  { section: "about", labelKey: "settings.section.about", keywords: "about github repo version site name theme plugins config حول" },
  { section: "danger", labelKey: "settings.section.danger", keywords: "danger reset clear data delete wipe progress البيانات وإعادة التعيين" },
];

/* ───────────────────────── Index loader ──────────────────────────────── */

let indexCache: SearchResult[] | null = null;
let indexPromise: Promise<SearchResult[]> | null = null;

async function buildIndex(): Promise<SearchResult[]> {
  const out: SearchResult[] = [];

  // Articles
  try {
    const articles = await listAllArticles();
    for (const a of articles) {
      out.push(articleResult(a));
    }
  } catch {
    // ignore — search just yields fewer articles
  }

  // Content packs: manifests already include every field the search needs
  // (title, type, tags, description, and item counts). Loading pack bodies
  // here used to issue one request and JSON parse per pack merely to create a
  // search row, which made first search stall lower-end Chrome devices.
  try {
    await loadConfig();
    const trees = await loadCategoryTrees();
    const nodes = new Map<string, ContentTreeNode>();
    for (const type of enabledEngines()) {
      if (type === "library" || type === "video") continue;
      for (const node of flattenTree(trees[type] ?? [])) nodes.set(node.uid, node);
    }
    for (const node of nodes.values()) {
      const r = packResult(node);
      if (r) out.push(r);
    }
  } catch {
    // ignore
  }

  // Videos
  try {
    const videos = await listAllVideos();
    for (const v of videos) {
      out.push({
        kind: "video",
        id: `video:${v.id}`,
        title: v.title,
        subtitle: v.specialty,
        meta: [v.topic, v.instructor].filter(Boolean).join(" · "),
        payload: { type: "video", id: v.id, nodeUid: v.nodeUid },
        _haystack: `${v.title} ${v.specialty ?? ""} ${v.topic ?? ""} ${v.instructor ?? ""} ${(v.tags ?? []).join(" ")} ${v.description ?? ""} video`.toLowerCase(),
      });
    }
  } catch {
    // ignore
  }

  // Notes — the user's own notes (local IndexedDB). Run in the browser only;
  // the row includes the owning folder name in both the subtitle and the
  // haystack so "pharmacology Pathology" style queries find nested notes.
  if (typeof window !== "undefined") {
    try {
      const [allNotes, folders] = await Promise.all([
        notesStore.list(),
        noteFolders.list(),
      ]);
      const folderName = new Map(folders.map((f) => [f.id, f.name]));
      for (const n of allNotes) {
        out.push(noteResult(n, folderName.get(n.folderId ?? "")));
      }
    } catch {
      // ignore — search just yields fewer notes
    }
  }

  // Settings — pure metadata, no async work.
  for (const s of SETTINGS_CATALOG) {
    out.push({
      kind: "setting",
      id: `setting:${s.section}`,
      title: s.section, // the panel translates the label key live
      subtitle: s.keywords,
      payload: { type: "setting", section: s.section },
      _haystack: `${s.section} ${s.keywords} setting`.toLowerCase(),
    });
  }

  // Navigation
  for (const n of NAV_CATALOG) {
    out.push({
      kind: "nav",
      id: `nav:${n.view}`,
      title: n.view,
      subtitle: n.keywords,
      payload: { type: "nav", view: n.view },
      _haystack: `${n.view} ${n.keywords} navigate go`.toLowerCase(),
    });
  }

  return out;
}

function articleResult(a: ArticleMeta): SearchResult {
  const meta = [a.specialty, a.system, a.readTimeMin ? `${a.readTimeMin} min` : ""]
    .filter(Boolean)
    .join(" · ");
  return {
    kind: "article",
    id: `article:${a.file}`,
    title: a.title,
    subtitle: a.specialty,
    meta,
    payload: { type: "article", file: a.file },
    _haystack: `${a.title} ${a.specialty ?? ""} ${a.system ?? ""} ${(a.tags ?? []).join(" ")} article`.toLowerCase(),
  };
}

function packResult(node: ContentTreeNode): SearchResult | null {  const engine = node.type as EngineType;
  // Branch nodes (no files) aren't openable directly — skip.
  if ((node.files ?? []).length === 0 && node.items.length > 0) return null;
  const meta = ENGINE_META[engine];
  const itemCount =
    engine === "quiz" || engine === "bank" || engine === "mixed"
      ? (node.questionCount ?? node.itemCount ?? 0)
      : (node.itemCount ?? node.questionCount ?? 0);
  return {
    kind: engine === "flashcard" ? "flashcard" :
          engine === "osce" ? "osce" :
          engine === "video" ? "video" : "qbank",
    id: `pack:${node.uid}`,
    title: node.title,
    subtitle: node.description ?? meta?.label,
    meta: `${meta?.singular ?? engine} · ${itemCount} item${itemCount === 1 ? "" : "s"}`,
    payload: { type: "pack", uid: node.uid, engine },
    _haystack: `${node.title} ${node.description ?? ""} ${(node.tags ?? []).join(" ")} ${meta?.label ?? ""} ${engine} pack`.toLowerCase(),
  };
}

/** Body text flattened to a short plain-text preview for the subtitle row
 *  and the haystack (notes pages themselves may carry markdown/images). */
function notePreview(body: string): string {
  return body
    .replace(/^[ \t]*>[ \t]*\[![a-z-]+\][+-]?\s*/gim, "")
    .replace(/\s+/g, " ")
    .replace(/[#*`>]|\[|\]|\(|\)/g, "")
    .trim()
    .slice(0, 120);
}

function noteResult(n: NoteRecord, folderName?: string): SearchResult {
  const preview = notePreview(n.body || "");
  const tags = (n.tags ?? []).join(" ");
  return {
    kind: "note",
    id: `note:${n.id}`,
    title: n.title || preview || "Untitled note",
    subtitle: folderName ?? preview,
    meta: preview && folderName ? preview : undefined,
    payload: { type: "note", id: n.id },
    _haystack: `${n.title} ${preview} ${tags} ${folderName ?? ""} note`.toLowerCase(),
  };
}

/**
 * Load (and cache) the global search index. Safe to call repeatedly.
 * Returns the full list of searchable items — call `searchAll` to filter.
 */
export function loadSearchIndex(): Promise<SearchResult[]> {
  if (indexCache) return Promise.resolve(indexCache);
  if (indexPromise) return indexPromise;
  indexPromise = buildIndex().then((idx) => {
    indexCache = idx;
    indexPromise = null;
    return idx;
  });
  return indexPromise;
}

/**
 * Clear the cached index — call after content refresh so the next search
 * re-reads the manifests.
 */
export function clearSearchIndex(): void {
  indexCache = null;
  indexPromise = null;
}

// Notes live locally and change without a manifest refresh, so their cached
// index rows would go stale — drop the cache whenever the notes store fires.
if (typeof window !== "undefined") {
  window.addEventListener("osler-notes-changed", clearSearchIndex);
  // Published/renamed/deleted content bumps the version stamp — without an
  // invalidation the old index lives for the rest of the session.
  onContentVersionChange(() => clearSearchIndex());
}

/* ───────────────────────── Search ────────────────────────────────────── */

/**
 * Synchronous filter over the (already-loaded) index.
 *
 * Matching rules:
 *  - Empty query returns an empty array (callers show the "start typing"
 *    placeholder instead of a giant list).
 *  - Otherwise every whitespace-separated token must appear somewhere in
 *    the item's haystack. This gives AND-style multi-word search.
 *  - Results are sorted: title-prefix matches first, then title-contains,
 *    then everything else. Within a tier, shorter titles rank higher.
 */
export function searchAll(index: SearchResult[], query: string): SearchResult[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const scored: Array<{ r: SearchResult; score: number }> = [];
  for (const r of index) {
    const hay = r._haystack;
    if (!tokens.every((t) => hay.includes(t))) continue;
    const title = r.title.toLowerCase();
    let score = 0;
    if (title.startsWith(q)) score += 100;
    else if (title.includes(q)) score += 50;
    // Token-level title match (helps multi-word queries).
    for (const t of tokens) {
      if (title.startsWith(t)) score += 10;
      else if (title.includes(t)) score += 4;
    }
    // Shorter titles rank higher when scores tie (more specific match).
    score -= r.title.length / 1000;
    scored.push({ r, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.r);
}

/**
 * Group results by kind, preserving the score-based order within each group.
 * The group order matches `SEARCH_GROUP_ORDER` so the UI renders a stable
 * layout regardless of which kinds happen to have matches.
 */
export const SEARCH_GROUP_ORDER: SearchKind[] = [
  "nav",
  "article",
  "qbank",
  "flashcard",
  "osce",
  "video",
  "note",
  "setting",
];

export function groupResults(results: SearchResult[]): Array<{ kind: SearchKind; items: SearchResult[] }> {
  const groups: Record<SearchKind, SearchResult[]> = {
    nav: [],
    article: [],
    qbank: [],
    flashcard: [],
    osce: [],
    video: [],
    note: [],
    setting: [],
  };
  for (const r of results) groups[r.kind].push(r);
  return SEARCH_GROUP_ORDER
    .map((kind) => ({ kind, items: groups[kind] }))
    .filter((g) => g.items.length > 0);
}

/* ───────────────────────── i18n helpers ──────────────────────────────── */

export const SEARCH_GROUP_LABEL_KEY: Record<SearchKind, StringKey> = {
  article: "search.group.articles",
  qbank: "search.group.qbank",
  flashcard: "search.group.flashcards",
  osce: "search.group.osce",
  video: "search.group.videos",
  note: "search.group.notes",
  setting: "search.group.settings",
  nav: "search.group.navigation",
};

/* ───────────────────── View-aware filtering ────────────────────────── */

/** Which SearchKinds are relevant for each OslerView. */
const VIEW_KINDS: Record<string, SearchKind[]> = {
  dashboard: ["article", "qbank", "flashcard", "osce", "video", "note", "setting", "nav"],
  learn:     ["article", "qbank", "flashcard", "osce", "video", "note", "nav"],
  library:   ["article", "nav"],
  qbank:     ["qbank", "nav"],
  notes:     ["note", "nav"],
  flashcards:["flashcard", "nav"],
  osce:      ["osce", "nav"],
  videos:    ["video", "nav"],
  profile:   ["nav", "setting"],
  settings:  ["setting", "nav"],
};

/**
 * Filter search results to only kinds relevant to the current view.
 * Falls back to showing everything if the view is unknown.
 */
export function filterByView(
  results: SearchResult[],
  view: string | undefined,
): SearchResult[] {
  if (!view) return results;
  const kinds = VIEW_KINDS[view];
  if (!kinds) return results;
  return results.filter((r) => kinds.includes(r.kind));
}

/** Translate the static catalog titles (settings sections + nav labels). */
export function localiseResultTitle(
  r: SearchResult,
  t: (key: StringKey) => string,
  lang: UiLang,
): string {
  if (r.kind === "nav") {
    const item = NAV_CATALOG.find((n) => n.view === r.id.slice(4));
    return item ? t(item.labelKey) : r.title;
  }
  if (r.kind === "setting") {
    const item = SETTINGS_CATALOG.find((s) => s.section === r.id.slice(8));
    return item ? t(item.labelKey) : r.title;
  }
  // Articles / packs / videos have natural-language titles already.
  return r.title;
}
