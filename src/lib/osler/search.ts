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
import { editDistance, foldText, parseQuery, queryVariants, tokenVariants, typoBudget } from "@/lib/osler/search-normalise";
import { onContentVersionChange } from "@/lib/osler/content-version";
import { flattenTree, loadCategoryTrees, ENGINE_META } from "@/lib/osler/content";
import { loadConfig, enabledEngines } from "@/lib/osler/config";
import { listAllVideos } from "@/lib/osler/videos";
import { notes as notesStore, noteFolders, type NoteRecord } from "@/lib/osler/storage";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import type { ContentTreeNode, EngineType } from "@/lib/osler/types";
import type { UiLang, StringKey } from "@/lib/osler/i18n";

/* ───────────────────────── Result types ──────────────────────────────── */

export type SearchKind =
  | "question"
  | "ticket"
  | "article"
  | "pdf"
  | "qbank"
  | "flashcard"
  | "osce"
  | "video"
  | "note"
  | "setting"
  | "plugin"
  | "mycontent"
  | "nav";

export interface SearchResult {
  kind: SearchKind;
  /** Stable identifier for keyboard navigation / React keys. */
  id: string;
  /** Primary title shown in the result row. */
  title: string;
  /**
   * i18n key for a title that is UI copy, not content ("Untitled note").
   * The index is built once and cached language-agnostically, so baking
   * the English string in at build time showed it in the Arabic UI too;
   * `localiseResultTitle` resolves the key at render instead. `title`
   * keeps the English fallback for consumers that do not localise.
   */
  titleKey?: StringKey;
  /** Secondary line (subtitle / specialty / description). */
  subtitle?: string;
  /** i18n key appended to `subtitle` at render (e.g. the Drawing badge). */
  subtitleKey?: StringKey;
  /** A short optional tag like "Cardiology · 5 min read". */
  meta?: string;
  /**
   * Pack rows: the engine and item count behind the meta line, resolved
   * at render by `localiseResultMeta` so the count pluralises in the UI
   * language instead of shipping a baked "15 items" into Arabic rows.
   */
  engine?: EngineType;
  itemCount?: number;
  /** Article rows: reading time, appended to `meta` at render. */
  readTimeMin?: number;
  /** Payload used by the consumer to dispatch navigation. */
  payload:
    | { type: "question"; packUid: string; itemId: string | null; itemIndex: number | null; qid?: string }
    | { type: "ticket"; ticketId: string; ticketNo: number }
    | { type: "article"; file: string }
    | { type: "pack"; uid: string; engine: EngineType }
    | { type: "video"; id: string; nodeUid: string }
    | { type: "note"; id: string }
    | { type: "setting"; section: string }
    | { type: "plugin"; pluginId: string; actionId: string; surface?: "search" | "commandPalette" }
    | { type: "my-content"; itemId: string; itemKind: "question" | "article" }
    | { type: "nav"; view: string };
  /** The question's site-wide number, when the hit carries one. The panel
   *  labels it ("سؤال 1042"); a bare number is never shown on its own. */
  qid?: string;
  /** The ticket's human-facing number, when the hit is a ticket. */
  ticketNo?: number;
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
  { section: "dashboard", labelKey: "settings.section.dashboard", descKey: "settings.section.dashboard.desc", keywords: "dashboard cards customize reorder hide show sections home widgets extra الداشبورد تخصيص كروت ترتيب إخفاء" },
  { section: "language", labelKey: "settings.section.language", keywords: "language arabic english rtl ui direction locale اللغة" },
  { section: "ai", labelKey: "settings.section.ai", keywords: "ai assistant gemini api key model osce voice مساعد الذكاء الاصطناعي" },
  { section: "aiKeys", labelKey: "settings.section.aiKeys", keywords: "ai provider key deepseek openai google usage tokens allowance bring your own مزوّدو الذكاء الاصطناعي" },
  { section: "agents", labelKey: "settings.section.agents", keywords: "ai agents mcp token connect claude cursor api assistant study planner notes attempts وكلاء الذكاء الاصطناعي" },
  { section: "flashcards", labelKey: "flash.settings.title", keywords: "flashcard card typography font size spacing algorithm sm2 scheduler interval align width study إعدادات البطاقة" },
  { section: "shortcuts", labelKey: "settings.section.shortcuts", keywords: "keyboard shortcuts hotkeys bindings لوحة المفاتيح" },
  { section: "downloads", labelKey: "settings.section.downloads", keywords: "downloads offline cache storage service worker التنزيلات" },
  { section: "sync", labelKey: "settings.section.sync", keywords: "sync peer webrtc devices المزامنة" },
  { section: "native", labelKey: "settings.section.native", keywords: "native haptics view transitions wake lock network ios pwa blur status bar low power battery الميزات الأصلية" },
  { section: "notifications", labelKey: "settings.section.notifications", keywords: "notifications push reminder due review alerts الإشعارات التذكير" },
  { section: "privacy", labelKey: "settings.section.privacy", keywords: "privacy analytics opt out telemetry tracking do not track dnt data collection الخصوصية والتحليلات" },
  { section: "support", labelKey: "settings.section.support", descKey: "support.section.desc", keywords: "support help report problem bug ticket feedback contact admin issue الدعم" },
  { section: "backup", labelKey: "settings.section.backup", keywords: "backup restore export import file النسخ والاستعادة" },
  { section: "plugins", labelKey: "settings.section.plugins", descKey: "settings.section.plugins.desc", keywords: "plugins anki addons install zip local sources webhooks إضافات تثبيت" },
  { section: "about", labelKey: "settings.section.about", keywords: "about github repo version site name theme config حول" },
  { section: "danger", labelKey: "settings.section.danger", keywords: "danger reset clear data delete wipe progress البيانات وإعادة التعيين" },
];

/* ───────────────────────── Index loader ──────────────────────────────── */

let indexCache: SearchResult[] | null = null;
let indexPromise: Promise<SearchResult[]> | null = null;
let indexGeneration = 0;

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

  // My Content — the student's own local questions/articles (official
  // plugin, off by default). Rows exist only while the plugin is
  // enabled for this account (offline: the device flag decides), so
  // disabling or uninstalling makes them vanish; the content itself is
  // shared on the device and never leaves it. Dynamic import keeps the
  // plugin out of the search bundle for everyone else.
  if (typeof window !== "undefined") {
    try {
      const userId = currentCloudUserId();
      const launch = await import("@plugins/my-content/src/launch");
      if (await launch.myContentEnabled() && currentCloudUserId() === userId) {
        const { listMyContent } = await import("@plugins/my-content/src/db");
        const { searchTextOf } = await import("@plugins/my-content/src/model");
        const { items, folders } = await listMyContent();
        // Account switched while the library was loading: these rows
        // were authorised for the previous account only.
        if (currentCloudUserId() !== userId) throw new Error("account changed");
        const folderName = new Map(folders.map((f) => [f.id, f.name]));
        for (const item of items) {
          const folder = item.folderId ? folderName.get(item.folderId) : undefined;
          const preview = (item.kind === "article" ? item.body ?? "" : item.stem)
            .replace(/\s+/g, " ").trim().slice(0, 160);
          out.push({
            kind: "mycontent",
            id: `my-content:${item.id}`,
            title: item.title,
            subtitle: folder ?? preview,
            meta: preview && folder ? preview : undefined,
            payload: { type: "my-content", itemId: item.id, itemKind: item.kind },
            // Full text, not just the preview: a word deep in an
            // article body, an option, a sub-stem or an explanation
            // must still find the item.
            _haystack: searchTextOf(item, folder),
          });
        }
      }
    } catch {
      // ignore — search just yields no My Content rows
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
  // Specialty/system are content strings; the reading time is UI copy and
  // rides as a number so `localiseResultMeta` can say it in either language
  // instead of a baked "5 min" in an Arabic row.
  const meta = [a.specialty, a.system].filter(Boolean).join(" · ") || undefined;
  const isPdf = a.contentType === "pdf" || /\.pdf$/i.test(a.file);
  return {
    kind: isPdf ? "pdf" : "article",
    id: `article:${a.file}`,
    title: a.title,
    subtitle: a.specialty,
    meta,
    readTimeMin: a.readTimeMin,
    payload: { type: "article", file: a.file },
    _haystack: `${a.title} ${a.specialty ?? ""} ${a.system ?? ""} ${(a.tags ?? []).join(" ")} ${isPdf ? "pdf" : "article"}`.toLowerCase(),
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
    // No engine-label fallback here: the meta line already names the
    // engine, and the fallback duplicated it ("Quiz · Quiz · 15 items").
    subtitle: node.description,
    engine,
    itemCount,
    payload: { type: "pack", uid: node.uid, engine },
    // The uid words stay in the haystack because the display title may be
    // the pack's authored meta title (an Arabic pack titled in Arabic):
    // a student typing the folder's English name must still find it.
    _haystack: `${node.title} ${node.uid.replace(/-/g, " ")} ${node.description ?? ""} ${(node.tags ?? []).join(" ")} ${meta?.label ?? ""} ${meta?.singular ?? ""} ${engine} pack`.toLowerCase(),
  };
}

/** Body text flattened to a short plain-text preview for the subtitle row
 *  (notes pages themselves may carry markdown/images). */
function notePreview(body: string): string {
  return body
    .replace(/^[ \t]*>[ \t]*\[![a-z-]+\][+-]?\s*/gim, "")
    .replace(/\s+/g, " ")
    .replace(/[#*`>]|\[|\]|\(|\)/g, "")
    .trim()
    .slice(0, 120);
}

/**
 * How much of a note body the haystack carries. The whole body, not
 * the 120-character preview: a word deep in a note must find it, the
 * same rule the student's own-content rows already follow. The cap
 * exists because the index and each row's folded form live in memory
 * for the session and every keystroke scans the haystack - a pasted
 * textbook chapter (or an inline base64 image, stripped below) must
 * not tax every search on a low-end phone. 20k characters is roughly
 * 3,000 words, far past a study note.
 */
const NOTE_BODY_HAYSTACK_CAP = 20_000;

function noteBodyText(body: string): string {
  return body
    // Inline images arrive as data URIs: kilobytes of base64 with no
    // searchable word in them. Keep the alt text, drop the payload.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, " $1 ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, " $1 ")
    .replace(/data:image\/[a-z+]+;base64,[a-z0-9+/=]+/gi, " ")
    .replace(/^[ \t]*>[ \t]*\[![a-z-]+\][+-]?\s*/gim, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NOTE_BODY_HAYSTACK_CAP);
}

function noteResult(n: NoteRecord, folderName?: string): SearchResult {
  const isDrawing = n.kind === "drawing";
  const preview = isDrawing ? "" : notePreview(n.body || "");
  const tags = (n.tags ?? []).join(" ");
  const untitled = !n.title && !preview;
  return {
    kind: "note",
    id: `note:${n.id}`,
    title: n.title || preview || (isDrawing ? "Untitled drawing" : "Untitled note"),
    // The untitled label is UI copy, resolved in the UI language at render;
    // the English `title` above is only the fallback for other consumers.
    titleKey: untitled ? (isDrawing ? "drawing.untitled" : "qbank.notes.card.untitled") : undefined,
    // In-drawing text is not indexed (the scene lives in plugin.data);
    // title/tags/folder find the page, and the subtitle says what it is.
    subtitle: isDrawing ? folderName : folderName ?? preview,
    subtitleKey: isDrawing ? "drawing.badge" : undefined,
    meta: preview && folderName ? preview : undefined,
    payload: { type: "note", id: n.id },
    _haystack: `${n.title} ${isDrawing ? "" : noteBodyText(n.body || "")} ${tags} ${folderName ?? ""} note${isDrawing ? " drawing excalidraw sketch رسم" : ""}${untitled ? " untitled بدون عنوان" : ""}`.toLowerCase(),
  };
}

/**
 * Load (and cache) the global search index. Safe to call repeatedly.
 * Returns the full list of searchable items — call `searchAll` to filter.
 */
export function loadSearchIndex(): Promise<SearchResult[]> {
  if (indexCache) return Promise.resolve(indexCache);
  if (indexPromise) return indexPromise;
  const generation = indexGeneration;
  indexPromise = buildIndex().then((idx) => {
    // A clear during the build (account switch, plugin disable,
    // content change) retires this build: it must not repopulate the
    // cache with rows authorised for the previous state, however
    // late it resolves relative to the replacement build.
    if (generation === indexGeneration) {
      indexCache = idx;
      indexPromise = null;
    }
    return idx;
  }, (error: unknown) => {
    if (generation === indexGeneration) indexPromise = null;
    throw error;
  });
  return indexPromise;
}

/**
 * Clear the cached index — call after content refresh so the next search
 * re-reads the manifests.
 */
export function clearSearchIndex(): void {
  indexGeneration += 1;
  indexCache = null;
  indexPromise = null;
}

// Notes live locally and change without a manifest refresh, so their cached
// index rows would go stale — drop the cache whenever the notes store fires.
if (typeof window !== "undefined") {
  window.addEventListener("osler-notes-changed", clearSearchIndex);
  // My Content rows depend on local content AND on the plugin being
  // enabled for the current account: any of these changing must drop
  // the cached rows (disable/uninstall/account switch included).
  window.addEventListener("osler-my-content-changed", clearSearchIndex);
  window.addEventListener("osler-plugins-changed", clearSearchIndex);
  window.addEventListener("osler-account-scope-changed", clearSearchIndex);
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
 *  - Every whitespace-separated token must match somewhere in the item's
 *    haystack (AND, not OR).
 *  - Text is compared FOLDED, through the same function the Worker uses to
 *    build its index: Arabic letter variants, taa marbuta, alef maqsura,
 *    harakat, tatweel and Arabic-Indic digits all collapse, and Latin is
 *    case- and accent-folded. Without that, a search for `الم` misses `ألم`
 *    and `كليه` misses `كلية` — on this device exactly as on the server.
 *  - A token matches a row when it (or one of its query variants — article,
 *    clitic and plural forms, the same set the Worker searches) is a PREFIX
 *    of a word in the row's haystack, where haystack words are expanded with
 *    their indexed variants (`والسكر` also counts as `سكر`). This used to be
 *    a substring test, which made `mi` match every row mentioning `vitamin`
 *    and `art` every row mentioning `heart` — thousands of false rows ranked
 *    by title length. Word-prefix is also what the server does, so the two
 *    halves of search now agree on what a match is.
 *  - A token that matches nothing directly is retried against the row's own
 *    words within a small edit budget (Latin only, four characters and up), so
 *    a typo still finds its row. Those hits score below every exact hit.
 *  - Results are sorted: title-prefix matches first, then title-contains, then
 *    everything else. Within a tier, shorter titles rank higher.
 */
export function searchAll(index: SearchResult[], query: string): SearchResult[] {
  const parsed = parseQuery(query ?? "");
  if (!parsed) return [];
  const foldedQuery = parsed.folded;
  // Everything that depends only on the query is computed once, not once per
  // row: variant expansion and the typo budget used to be re-derived inside
  // the row loop, thousands of times per keystroke.
  const queryTokens = parsed.tokens.map((token) => ({
    token,
    variants: queryVariants(token),
    budget: typoBudget(token),
  }));

  const scored: Array<{ r: SearchResult; score: number }> = [];
  for (const r of index) {
    const { hayPadded, title, titlePadded, titleFirst, words } = foldedFor(r);
    let fuzzyOnly = 0;
    let matched = true;
    for (const { token, variants, budget } of queryTokens) {
      if (variants.some((variant) => hayPadded.includes(` ${variant}`))) continue;
      const near = budget > 0 && words.some((word) => word.length >= 3 && editDistance(token, word, budget) <= budget);
      if (near) {
        fuzzyOnly += 1;
        continue;
      }
      matched = false;
      break;
    }
    if (!matched) continue;

    let score = 0;
    if (fuzzyOnly === 0) {
      if (title === foldedQuery) score += 120;
      else if (title.startsWith(foldedQuery)) score += 100;
      else if (` ${title} `.includes(` ${foldedQuery} `)) score += 50;
      // Token-level title match (helps multi-word queries). Word-prefix, not
      // substring, for the same reason as the match itself.
      for (const { variants } of queryTokens) {
        if (variants.some((variant) => titleFirst.some((word) => word.startsWith(variant)))) score += 10;
        else if (variants.some((variant) => titlePadded.includes(` ${variant}`))) score += 4;
      }
    } else {
      // A typo-only match must never outrank a row that matched what was typed.
      score -= 20 * fuzzyOnly;
    }
    // Shorter titles rank higher when scores tie (more specific match).
    score -= r.title.length / 1000;
    scored.push({ r, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.r);
}

/**
 * Folded forms of a row, cached per row object.
 *
 * Folding on every keystroke across a few thousand rows is the kind of work
 * that turns a search box into a stutter on a low-end phone, and a row object
 * is stable for the life of an index build (a content refresh replaces the
 * whole array, which drops these with it).
 */
interface FoldedRow {
  /** Haystack words, variant-expanded and space-padded (` word word `), so a
   *  word-prefix test is one anchored substring search — ` mi` cannot match
   *  inside `vitamin`, and the native search beats a JS loop over words. */
  hayPadded: string;
  title: string;
  /** Title words, variant-expanded and space-padded, for the ranking tiers. */
  titlePadded: string;
  /** The first title word's variants, so `صدر` counts as starting a title
   *  that begins `الصدر`. */
  titleFirst: string[];
  /** Title/subtitle/meta words: what a typo is measured against. */
  words: string[];
}

const foldedCache = new WeakMap<object, FoldedRow>();

function expandedWords(folded: string): string[] {
  const out = new Set<string>();
  for (const word of folded.split(" ")) {
    if (!word) continue;
    for (const variant of tokenVariants(word)) out.add(variant);
  }
  return Array.from(out);
}

function foldedFor(r: SearchResult): FoldedRow {
  const cached = foldedCache.get(r);
  if (cached) return cached;
  const title = foldText(r.title);
  const value: FoldedRow = {
    hayPadded: ` ${expandedWords(foldText(r._haystack ?? r.title)).join(" ")} `,
    title,
    titlePadded: ` ${expandedWords(title).join(" ")} `,
    titleFirst: tokenVariants(title.split(" ")[0] ?? ""),
    // The words a typo is measured against: the title, the subtitle and the
    // meta line, not the whole haystack — correcting against body text is how
    // a typo starts matching a different row's paragraph.
    words: Array.from(
      new Set(`${title} ${foldText(r.subtitle ?? "")} ${foldText(r.meta ?? "")}`.split(" ").filter(Boolean)),
    ),
  };
  foldedCache.set(r, value);
  return value;
}

/**
 * Group results by kind, preserving the score-based order within each group.
 * The group order matches `SEARCH_GROUP_ORDER` so the UI renders a stable
 * layout regardless of which kinds happen to have matches.
 */
export const SEARCH_GROUP_ORDER: SearchKind[] = [
  // Questions first: a student searching mid-revision is usually looking for
  // the question they remember, not for a settings screen.
  "question",
  "ticket",
  "nav",
  "article",
  "pdf",
  "qbank",
  "flashcard",
  "osce",
  "video",
  "note",
  "mycontent",
  "plugin",
  "setting",
];

export function groupResults(results: SearchResult[]): Array<{ kind: SearchKind; items: SearchResult[] }> {
  const groups: Record<SearchKind, SearchResult[]> = {
    question: [],
    ticket: [],
    nav: [],
    article: [],
    pdf: [],
    qbank: [],
    flashcard: [],
    osce: [],
    video: [],
    note: [],
    mycontent: [],
    plugin: [],
    setting: [],
  };
  for (const r of results) groups[r.kind].push(r);
  return SEARCH_GROUP_ORDER
    .map((kind) => ({ kind, items: groups[kind] }))
    .filter((g) => g.items.length > 0);
}

/* ───────────────────────── i18n helpers ──────────────────────────────── */

export const SEARCH_GROUP_LABEL_KEY: Record<SearchKind, StringKey> = {
  question: "search.group.questions",
  ticket: "search.group.tickets",
  article: "search.group.articles",
  pdf: "search.group.pdfs",
  qbank: "search.group.qbank",
  flashcard: "search.group.flashcards",
  osce: "search.group.osce",
  video: "search.group.videos",
  note: "search.group.notes",
  plugin: "search.group.plugins",
  mycontent: "search.group.myContent",
  setting: "search.group.settings",
  nav: "search.group.navigation",
};

/* ───────────────────── View-aware filtering ────────────────────────── */

/** Which SearchKinds are relevant for each OslerView. */
const VIEW_KINDS: Record<string, SearchKind[]> = {
  dashboard: ["question", "article", "pdf", "qbank", "flashcard", "osce", "video", "note", "mycontent", "plugin", "setting", "nav"],
  learn:     ["question", "article", "pdf", "qbank", "flashcard", "osce", "video", "note", "mycontent", "plugin", "nav"],
  library:   ["article", "pdf", "mycontent", "nav"],
  qbank:     ["question", "qbank", "mycontent", "nav"],
  notes:     ["note", "nav"],
  flashcards:["flashcard", "nav"],
  osce:      ["osce", "nav"],
  videos:    ["video", "nav"],
  profile:   ["nav", "plugin", "setting"],
  settings:  ["setting", "plugin", "nav"],
  plan:      ["question", "article", "pdf", "qbank", "flashcard", "osce", "video", "note", "mycontent", "plugin", "nav"],
  pdfs:      ["pdf", "article", "nav"],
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
  // A ticket hit is never text relevance: the Worker returns one only for a
  // typed reference ("1042", "Ticket 1042"), which is an explicit request for
  // that ticket from whichever view the student happens to be on. Narrowing
  // it by view dropped it on every known view - the bare-number search showed
  // the question and silently swallowed the ticket it was designed to label
  // beside it.
  return results.filter((r) => r.kind === "ticket" || kinds.includes(r.kind));
}

/** Translate the static catalog titles (settings sections + nav labels). */
export function localiseResultTitle(
  r: SearchResult,
  t: (key: StringKey) => string,
  lang: UiLang,
): string {
  if (r.titleKey) return t(r.titleKey);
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

/** Subtitle with its UI-copy segment (the Drawing badge) in the UI language. */
export function localiseResultSubtitle(
  r: SearchResult,
  t: (key: StringKey) => string,
): string | undefined {
  const parts = [r.subtitle, r.subtitleKey ? t(r.subtitleKey) : undefined].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/**
 * Meta line in the UI language. Pack rows name their engine and pluralise
 * the item count by the language's own rules - Arabic needs four forms
 * (عنصر واحد / عنصران / ٣ عناصر / ١١ عنصر), so one baked "{n} items"
 * string was wrong in both languages at some count. Article rows append
 * the reading time the same way.
 */
export function localiseResultMeta(
  r: SearchResult,
  t: (key: StringKey, params?: Record<string, string | number>) => string,
  lang: UiLang,
): string | undefined {
  if (r.engine && typeof r.itemCount === "number") {
    const category = new Intl.PluralRules(lang).select(r.itemCount);
    const key = {
      one: "search.countItemsOne",
      two: "search.countItemsTwo",
      few: "search.countItemsFew",
    }[category as "one" | "two" | "few"] ?? "search.countItemsOther";
    return `${t(`engine.${r.engine}` as StringKey)} · ${t(key as StringKey, { n: r.itemCount })}`;
  }
  const parts = [
    r.meta,
    r.readTimeMin ? t("library.readTimeShort", { n: r.readTimeMin }) : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}
