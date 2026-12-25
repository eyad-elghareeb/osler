/**
 * Osler configuration system — build-baked public config, admin config on the
 * server.
 *
 * There are two configs, and the difference between them is the point:
 *
 *   1. `public/osler.config.json` in the instance repo is the ADMIN document.
 *      The Tauri admin app and the web admin write it; the Worker stores it at
 *      `_osler.config.json` in R2. It may hold privileged keys (`worker`), and
 *      it is never served as a file.
 *   2. What this module reads is the PUBLIC PROJECTION of that document
 *      (`public-config.ts`): site identity, engine toggles, themes, defaults,
 *      the API URL, the teaching plan. `next.config.ts` projects it at build
 *      time and bakes the result into the bundle as
 *      `NEXT_PUBLIC_OSLER_CONFIG`, and `scripts/strip-public-config.mjs`
 *      deletes the raw file from `out/` so the site does not serve a config
 *      document at all.
 *
 * So `GET /osler.config.json` returns 404 on a deployed instance, and there is
 * no key in the bundle that a student could not already see on screen. A
 * secret never belongs in either config: genuine secrets (API tokens,
 * JWT_SECRET, GEMINI_ENCRYPTION_KEY, AUDIT_HMAC_KEY, OAuth secrets,
 * Turnstile's *secret* key) live in the Worker's environment via
 * `wrangler secret put`. See docs/environment.md §4.0.
 *
 * When the instance has a Worker (`cloud.enabled`), the authoritative config
 * is the one in R2: `loadConfig()` overlays `GET /v1/config` on the baked copy,
 * so an admin who flips an engine toggle sees it take effect on the next page
 * load with no rebuild and no redeploy. A static-only instance runs on the
 * baked copy alone.
 *
 * The config drives:
 *   - Site name / tagline / short name (modular brand)
 *   - Engine plugin enable/disable (quiz, bank, written, flashcard, osce, library, video)
 *   - Default theme id (the palettes themselves are product code in
 *     `./themes`, not config — an instance may only replace the set)
 *   - Default UI / content language, AI model / gateway / written-grading
 *     mode for a student who has not chosen yet
 *   - GitHub repo reference (always surfaced in admin + about)
 *   - First-time wizard completion state (admin-only; never projected)
 *
 * Every field is inventoried in docs/feature-flags.md, including the
 * admin-only `worker.*` section this module never sees.
 *
 * Design rules:
 *   - Every field is OPTIONAL. The loader merges the user's config over a hard
 *     `DEFAULT_CONFIG`, so missing keys always fall back to a sane default.
 *   - The loader NEVER throws — a fetch failure or parse error returns the
 *     default config so the app always boots.
 *   - Consumers import `getConfig()` for the resolved config, or the typed
 *     helpers (`getSiteName()`, `isEngineEnabled()`, `getActiveTheme()`).
 */

import type { EngineType } from "./types";
import { resolveSameOriginApiUrl } from "./same-origin";
import { readLocal, writeLocal } from "./local";
import type { UiLang, ContentLangFilter } from "./i18n/languages";
import { BUILTIN_CUSTOM_THEMES, type CustomThemeConfig } from "./themes";
import { scopedPath } from "./scope-path";

/* The palettes live in `./themes`, not in the config document (see that
 * file's header). Re-exported so existing imports keep working. */
export { BUILTIN_THEME_IDS, type BuiltinThemeId, type CustomThemeConfig } from "./themes";

/* ─────────────────────────── Types ────────────────────────────────── */

/**
 * A plugin entry for an engine. The simplest form is `{ enabled: true }`.
 * Optional fields let the user override the default label/icon/color used in
 * `ENGINE_META` (useful for white-labelling).
 */
export interface EnginePluginConfig {
  /** Whether the engine is enabled. Disabled engines are hidden from the UI
   *  and their content is never loaded. */
  enabled: boolean;
  /** Optional override for the engine's display label (e.g. "Question Bank"
   *  instead of "Bank"). Falls back to `ENGINE_META[type].label`. */
  label?: string;
  /** Optional override for the engine's singular label. */
  singular?: string;
  /** Optional override for the engine's accent color (oklch string). */
  color?: string;
  /** Optional override for the engine's lucide icon name. */
  icon?: string;
}

/** Site identity — drives `<title>`, brand mark, PWA manifest name, etc. */
export interface SiteConfig {
  /** Full site name shown in the header and login screen. */
  name: string;
  /** Short name shown on mobile home screens / PWA install. */
  shortName: string;
  /** Tagline shown under the brand mark. */
  tagline: string;
  /** Canonical GitHub repo URL. Always surfaced in admin + about. */
  githubRepo: string;
  /** Optional organisation / author name. */
  organisation?: string;
  /** Optional support / contact email. */
  supportEmail?: string;
  /** Optional canonical site origin (e.g. "https://my-osler.pages.dev").
   *  Baked into og:image / twitter:image at build time as `metadataBase` —
   *  without it Next resolves those images against http://localhost:3000
   *  and social link previews render without an image. */
  url?: string;
}

/** AI assistant defaults. */
export interface AiDefaultsConfig {
  /** Default Gemini model id for a student who has not picked one
   *  (getSelectedModel in grading.ts). */
  model: string;
  /**
   * Optional AI Gateway base URL for BYOK traffic, including the `/v1beta`
   * suffix (e.g. https://gateway.ai.cloudflare.com/v1/<acct>/<gw>/google-ai-studio/v1beta).
   * When set, browser-direct Gemini calls go through the gateway but STILL
   * send the user's own key, so no inference is billed to the instance owner.
   * Empty = call Google directly (unchanged default).
   */
  gatewayUrl?: string;
  /**
   * What a NEW student starts with when AI marks a written answer:
   * "decisions" (the Decisions API, the built-in default), "fast" (score and
   * rubric decisions, no prose) or "full" (adds strengths, gaps and
   * feedback). A default, not a lock - the student switches it in the quiz
   * settings panel and their own choice is what is used.
   */
  writtenGradeMode?: "fast" | "full" | "decisions";
}

/** Optional Cloudflare Worker account and progress-sync service. */
export interface CloudConfig {
  /** Cloud mode remains fully opt-in; local IndexedDB works when disabled. */
  enabled: boolean;
  /** Absolute Worker URL, for example https://study-api.example.com.
   *
   *  Worker-only hosting (one Worker serving the app and the API) writes
   *  "same-origin" here instead: the config loaders resolve it to the
   *  page's own origin, so every reader of this field still sees an
   *  absolute URL.
   *  An empty string keeps meaning "cloud is configured but has no address",
   *  which the app treats as cloud off. */
  apiUrl: string;
  /** Optional public Turnstile site key used to protect authentication forms. */
  turnstileSiteKey?: string;
  /** Hosts the app may load images from, for the Content-Security-Policy.
   *
   *  Question and flashcard images normally live in the content pack, which the
   *  Worker serves — those are always allowed. An authored image that points at
   *  an absolute URL on some other host is allowed too, and that is what this
   *  list is for: name the hosts your content actually uses and
   *  scripts/build-csp-headers.mjs will pin `img-src` to them, closing the
   *  `https:` fallback that otherwise lets an injected image reach any server.
   *  Leave it out and images keep loading from anywhere over https, which is
   *  the safe default for an instance that has not audited its content. */
  imageHosts?: string[];
  /** Sync only the requested learning data, keeping D1 writes small. */
  syncQbank: boolean;
  syncFlashcards: boolean;
  /** Sync the remaining content types (sessions, notes, highlights,
   *  article highlights, bookmarks) alongside qbank/flashcards. */
  syncContent: boolean;
}

/** Optional transactional email service (password resets + email verification). */
export interface EmailConfig {
  /** Master switch for transactional email. When false, the reset/verify
   *  forms are hidden in the UI and the worker refuses to send. */
  enabled: boolean;
}

/** First-time wizard state. */
export interface WizardConfig {
  /** Has the wizard been completed (either in admin or in-app)? */
  completed: boolean;
  /** ISO timestamp of completion. */
  completedAt?: string;
  /** Schema version for forward migrations. */
  version: number;
}

/* ─────────────────────────── Curriculum ────────────────────────────── */

/**
 * Instance-defined curriculum — the admin's course → lecture structure that
 * the study tracker imports as cards. This is ADMIN-controlled instance data
 * (like engines): students never edit it, they import lectures into their own
 * boards and can still add their own tasks on top.
 *
 * Lives in `osler.config.json` because that file is THE instance surface —
 * public, runtime-loaded, admin-editable via the Tauri panel's Config Editor
 * (which writes it through `write_config`). No worker/schema change needed;
 * every deployment's curriculum differs by design.
 */

/** Which Osler content a curriculum link deep-links to (exam packs excluded
 *  — they are not public content routes, same rule as the tracker picker). */
export type CurriculumLinkKind = "qbank" | "flashcard" | "osce" | "video" | "library" | "external";

/** One attachable link on a lecture — mirrors the tracker's `TrackerLink`. */
export interface CurriculumLink {
  kind: CurriculumLinkKind;
  /** Osler content uid (pack uid / video id / article file). */
  uid?: string;
  /** External href (kind === "external" only). */
  url?: string;
  /** Shown on the chip; falls back to the kind label when omitted. */
  title?: string;
}

/** A checklist row pre-seeded on imported lecture cards. */
export interface CurriculumTodo {
  text: string;
  /** Optional quick-jump target (e.g. "watch the video"). */
  link?: CurriculumLink;
}

/** One admin-named lecture — the unit students import as a tracker card. */
export interface CurriculumLecture {
  /** Stable id (unique within the course; slugs recommended). */
  id: string;
  /** The instance-specific lecture name, e.g. "Lecture 3: Heart Failure". */
  name: string;
  /** Optional subject label — imports match the board's subject by name. */
  subject?: string;
  /** Optional due date "YYYY-MM-DD" applied to the imported card. */
  date?: string;
  /** Pre-seeded checklist rows. */
  todos?: CurriculumTodo[];
  /** Pre-attached quick links to Osler content. */
  links?: CurriculumLink[];
}

/** A course/block grouping lectures (e.g. "GI Block 2026"). Legacy flat
 *  form — modern configs carry `tree`; this stays for older student builds
 *  that still read `courses` directly. */
export interface CurriculumCourse {
  /** Stable id, unique across the curriculum. */
  id: string;
  /** Course display name. */
  name: string;
  lectures: CurriculumLecture[];
}

/** A nested curriculum node: either a folder (Subject → Chapter → …, any
 *  depth) or a lecture leaf. Folders carry children; lectures carry the
 *  same importable payload as before. */
export type CurriculumNode =
  | { id: string; type: "folder"; name: string; children: CurriculumNode[] }
  | (CurriculumLecture & { type: "lecture" });

export interface CurriculumConfig {
  /** Nested folder structure — the qbank-manifest-style organization. */
  tree?: CurriculumNode[];
  /** Legacy flat courses. Derived from `tree` on save for older builds. */
  courses: CurriculumCourse[];
}

/** Flatten the whole curriculum (tree + legacy courses) into lecture nodes
 *  with their folder path. Duplicate lecture ids: the first occurrence wins. */
export function flattenCurriculum(
  config?: { tree?: CurriculumNode[]; courses?: CurriculumCourse[] } | null,
): Array<{
  lecture: CurriculumLecture;
  /** Folder names from root to the lecture's parent, record order. */
  path: string[];
  /** Id of the root folder (equals the legacy course id for migrated ones). */
  rootId: string;
}> {
  const out: Array<{ lecture: CurriculumLecture; path: string[]; rootId: string }> = [];
  const seen = new Set<string>();
  const walk = (nodes: CurriculumNode[], path: string[], rootId: string) => {
    for (const node of nodes) {
      if (node.type === "folder") {
        walk(node.children, [...path, node.name], rootId || node.id);
      } else if (!seen.has(node.id)) {
        seen.add(node.id);
        const { type: _t, ...lecture } = node;
        out.push({ lecture, path, rootId: rootId || node.id });
      }
    }
  };
  walk(config?.tree ?? [], [], "");
  for (const course of config?.courses ?? []) {
    for (const lecture of course.lectures) {
      if (!seen.has(lecture.id)) {
        seen.add(lecture.id);
        out.push({ lecture, path: [course.name], rootId: course.id });
      }
    }
  }
  return out;
}

/** Derive the legacy flat `courses` array from a tree: one course per root
 *  folder, holding every descendant lecture in document order. */
export function coursesFromTree(
  source: CurriculumNode[] | { tree?: CurriculumNode[] } | undefined,
): CurriculumCourse[] {
  const tree = Array.isArray(source) ? source : source?.tree;
  if (!tree?.length) return [];
  return tree
    .filter((n): n is Extract<CurriculumNode, { type: "folder" }> => n.type === "folder")
    .map((root) => ({
      id: root.id,
      name: root.name,
      lectures: flattenCurriculum({ courses: [], tree: [root] }).map((f) => f.lecture),
    }));
}

/** Migrate a legacy flat courses config into the nested tree: each course
 *  becomes a root folder holding its lectures verbatim. */
export function coursesToTree(courses: CurriculumCourse[] | undefined): CurriculumNode[] {
  if (!courses?.length) return [];
  return courses.map((course) => ({
    type: "folder",
    id: course.id,
    name: course.name,
    children: course.lectures.map((l) => ({ type: "lecture" as const, ...l })),
  }));
}

/** Default options for content language filter and UI language. */
export interface LanguageDefaultsConfig {
  /** Default UI language code (must exist in LANGUAGES). */
  ui: UiLang;
  /** Default content-language filter. */
  content: ContentLangFilter;
}

/** Top-level Osler config shape. */
export interface OslerConfig {
  /** Schema version of the config file itself. */
  schemaVersion: number;
  site: SiteConfig;
  /** Engine plugins — keyed by EngineType. Missing = default enabled. */
  engines: Partial<Record<EngineType, EnginePluginConfig>>;
  /**
   * Theme selection. The palettes themselves are product code
   * (`src/lib/osler/themes.ts`), not config: an instance only names its
   * default here, and may replace the whole built-in set with a non-empty
   * `custom` array (absent/empty = the built-in set). See
   * docs/feature-flags.md.
   */
  themes: {
    /** Default theme id (must match a built-in id or a custom theme id). */
    default: string;
    /** Palette override in addition to dark/light. */
    custom: CustomThemeConfig[];
  };
  /**
   * Instance defaults for a student who has not chosen yet. Every field
   * here is read by the client (language in i18n, ai in grading/gemini-url);
   * a field with no reader does not belong in this section.
   */
  defaults: {
    language: LanguageDefaultsConfig;
    ai: AiDefaultsConfig;
  };
  /** Optional cloud accounts and cross-device progress sync. */
  cloud: CloudConfig;
  /** Optional transactional email service (password resets + verification). */
  email: EmailConfig;
  /** First-time wizard state. */
  wizard: WizardConfig;
  /** Admin-defined course → lecture structure imported into the study
   *  tracker. Defaults to empty; students' own tasks are unaffected. */
  curriculum: CurriculumConfig;
  /**
   * Manual display order for content folders and packs, keyed by
   * `<category>/<relative path>` (e.g. `qbank/cardiology/acute-coronary`).
   * Lower numbers appear first; entries absent from the map fall back to
   * alphabetical order. Written by the Content Studio's reorder controls.
   */
  contentOrder?: Record<string, number>;
  /**
   * Folder icons, keyed by the same `<category>/<relative path>` shape as
   * `contentOrder` (e.g. `qbank/cardiology` → `heart`). Values are names from
   * the curated set in `@/lib/osler/folder-icons`; the Worker re-checks them
   * against its own copy of the set and stamps the name onto the manifest
   * node, which is how the student app renders it. Written by the Content
   * Studio's icon picker and by the MCP `set_folder_icon` tool.
   */
  folderIcons?: Record<string, string>;
}

/* ─────────────────────────── Defaults ─────────────────────────────── */

export const DEFAULT_CONFIG: OslerConfig = {
  schemaVersion: 1,
  site: {
    name: "Osler",
    shortName: "Osler",
    tagline: "Medical Study Platform",
    githubRepo: "https://github.com/eyad-elghareeb/osler",
    organisation: "Osler Team",
  },
  engines: {
    quiz: { enabled: true },
    bank: { enabled: true },
    written: { enabled: true },
    flashcard: { enabled: true },
    osce: { enabled: true },
    library: { enabled: true },
    video: { enabled: true },
    /* Opt-in: exams need the dedicated EXAMS_DB binding on the worker (no
     * core-DB fallback — see cloudflare/worker/src/exams.ts). When enabled,
     * students get the Exams tab in the QBank hub and admins the Exams
     * console; when the DB is missing the surfaces show a "not configured"
     * state instead of errors. Not in ENGINE_PLUGIN_IDS: exams are
     * cloud-scheduled, never folder content, so no content loader walks it. */
    exam: { enabled: false },
  },
  themes: {
    default: "dark",
    /* The built-in palettes (src/lib/osler/themes.ts). An instance
     * `themes.custom` replaces this list; absent/empty keeps it. */
    custom: BUILTIN_CUSTOM_THEMES,
  },
  defaults: {
    language: {
      ui: "en",
      content: "all",
    },
    ai: {
      model: "gemini-3.5-flash-lite",
      gatewayUrl: "",
      /**
       * What a NEW student starts with when AI marks a written answer:
       * "decisions" (the Decisions API, the default), "fast" or "full". A
       * default, not a lock - the student switches it in the quiz settings
       * panel, and their own choice is what is used.
       */
      writtenGradeMode: "decisions",
    },
  },
  cloud: {
    enabled: false,
    apiUrl: "",
    syncQbank: true,
    syncFlashcards: true,
    syncContent: true,
  },
  email: {
    enabled: true,
  },
  wizard: {
    completed: false,
    version: 1,
  },
  curriculum: {
    courses: [],
  },
  contentOrder: {},
  folderIcons: {},
};

/** The 7 engine plugin ids in canonical order. */
export const ENGINE_PLUGIN_IDS: EngineType[] = [
  "quiz",
  "bank",
  "written",
  "flashcard",
  "osce",
  "library",
  "video",
];

/* ─────────────────────────── Loader ───────────────────────────────── */

let cached: OslerConfig | null = null;
let loadingPromise: Promise<OslerConfig> | null = null;
let bootPromise: Promise<OslerConfig> | null = null;

/**
 * Deep clone for config-shaped data.
 *
 * This used to be `structuredClone`, which is a **WebKit 15.4 / iOS 15.4**
 * global (Sept 2021) and is absent on everything older. It was called
 * unguarded from `mergeConfig()` and `loadConfig()`, and `getConfig()` calls
 * `mergeConfig()` *synchronously from React render* — so on an older iOS the
 * very first config read threw `structuredClone is not a function` inside the
 * root layout's provider chain. Nothing above `error.tsx` can catch that, so
 * React unmounted the tree and the student got a blank white page with no
 * message. It only reproduced on a *returning* device, because the
 * `structuredClone` call is only reached when a config cache exists.
 *
 * A JSON round-trip is exactly equivalent here and needs no polyfill: the
 * config is JSON by contract — it arrives from `response.json()` and is
 * already persisted with `JSON.stringify`. `DEFAULT_CONFIG` declares no
 * explicit `undefined` values, which is the only case where the two differ.
 */
function cloneConfig<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Deep-merge a partial user config over the defaults. Arrays are replaced,
 * not concatenated (themes.custom is taken from the user config verbatim
 * if present).
 */
function mergeConfig(user: unknown): OslerConfig {
  if (!user || typeof user !== "object") return cloneConfig(DEFAULT_CONFIG);
  const u = user as Partial<OslerConfig>;
  const out: OslerConfig = cloneConfig(DEFAULT_CONFIG);

  // schemaVersion — take user value if present
  if (typeof u.schemaVersion === "number") out.schemaVersion = u.schemaVersion;

  // site — merge field-by-field
  if (u.site && typeof u.site === "object") {
    out.site = { ...out.site, ...u.site };
  }

  // engines - merge per-engine
  if (u.engines && typeof u.engines === "object") {
    const uEngines = u.engines as Record<string, unknown>;
    for (const id of ENGINE_PLUGIN_IDS) {
      const incoming = uEngines[id];
      if (incoming && typeof incoming === "object") {
        const base = out.engines[id] ?? { enabled: true };
        out.engines[id] = { ...base, ...(incoming as EnginePluginConfig) };
      }
    }
    // `exam` is config-gated but deliberately NOT in ENGINE_PLUGIN_IDS (it is
    // cloud-scheduled, never folder content) — merge it explicitly or the
    // instance's `engines.exam.enabled` is silently dropped and the plugin
    // stays off.
    const exam = uEngines.exam;
    if (exam && typeof exam === "object") {
      out.engines.exam = { ...(out.engines.exam ?? { enabled: false }), ...(exam as EnginePluginConfig) };
    }
  }

  // themes — a NON-EMPTY custom array replaces the built-in palettes
  // (themes.ts); absent or empty keeps them. Empty used to mean "no custom
  // themes at all", which turned every config save that wrote `custom: []`
  // (the native editor did, for a file with no palettes of its own) into a
  // silent loss of all 14 palettes. An instance that wants a subset names
  // the subset; there is no spelling for "none".
  if (u.themes && typeof u.themes === "object") {
    if (typeof u.themes.default === "string" && u.themes.default) out.themes.default = u.themes.default;
    if (Array.isArray(u.themes.custom) && u.themes.custom.length > 0) {
      out.themes.custom = u.themes.custom;
    }
  }

  // defaults — only the fields the client actually reads, validated, so a
  // legacy document carrying the removed view/quiz/sync/ai.enabled/
  // ai.temperature keys (or a typo) merges to the same config as one
  // without them. See docs/feature-flags.md.
  if (u.defaults && typeof u.defaults === "object") {
    const language = u.defaults.language;
    if (language && typeof language === "object") {
      if (typeof language.ui === "string" && language.ui) out.defaults.language.ui = language.ui;
      if (typeof language.content === "string" && language.content) {
        out.defaults.language.content = language.content;
      }
    }
    const ai = u.defaults.ai;
    if (ai && typeof ai === "object") {
      if (typeof ai.model === "string" && ai.model.trim()) out.defaults.ai.model = ai.model.trim();
      if (typeof ai.gatewayUrl === "string") out.defaults.ai.gatewayUrl = ai.gatewayUrl;
      if (ai.writtenGradeMode === "fast" || ai.writtenGradeMode === "full" || ai.writtenGradeMode === "decisions") {
        out.defaults.ai.writtenGradeMode = ai.writtenGradeMode;
      }
    }
  }

  if (u.cloud && typeof u.cloud === "object") {
    out.cloud = { ...out.cloud, ...u.cloud };
  }

  // email
  if (u.email && typeof u.email === "object") {
    out.email = { ...out.email, ...u.email };
  }

  // wizard
  if (u.wizard && typeof u.wizard === "object") {
    out.wizard = { ...out.wizard, ...u.wizard };
  }

  // curriculum — normalized (never trusted raw): bounded arrays, safe ids,
  // valid link kinds. A malformed course/lecture/link is dropped, not fatal.
  if (u.curriculum !== undefined) {
    out.curriculum = normalizeCurriculum(u.curriculum);
  }

  // contentOrder — a bounded path → rank map. Only finite numbers under
  // sane-length keys survive, so a malformed config can never inject NaN
  // ranks or an unbounded object into the manifest builders.
  if (u.contentOrder && typeof u.contentOrder === "object" && !Array.isArray(u.contentOrder)) {
    out.contentOrder = Object.fromEntries(
      Object.entries(u.contentOrder as Record<string, unknown>)
        .filter(([key, rank]) => key.length <= 200 && typeof rank === "number" && Number.isFinite(rank))
        .slice(0, 2000),
    ) as Record<string, number>;
  }

  // folderIcons — the same bounded path → name map as contentOrder. The name
  // is checked against the curated vocabulary by the Worker (the only writer
  // students' manifests ever see); here we only keep the map from growing
  // unbounded or carrying non-string junk, so a hand-edited config cannot
  // bloat the shared document or inject an object into a manifest node.
  if (u.folderIcons && typeof u.folderIcons === "object" && !Array.isArray(u.folderIcons)) {
    out.folderIcons = Object.fromEntries(
      Object.entries(u.folderIcons as Record<string, unknown>)
        .filter(([key, name]) => key.length <= 200 && typeof name === "string" && /^[a-z0-9-]{1,40}$/.test(name))
        .slice(0, 2000),
    ) as Record<string, string>;
  }

  return out;
}

/* ─────────────────── Curriculum normalization ─────────────────────── */

const CURRICULUM_LINK_KINDS: readonly CurriculumLinkKind[] = ["qbank", "flashcard", "osce", "video", "library", "external"];

function validCurriculumKind(v: unknown): v is CurriculumLinkKind {
  return typeof v === "string" && (CURRICULUM_LINK_KINDS as readonly string[]).includes(v);
}

/** Coerce a config-supplied id to a bounded, sync-safe string. */
function curriculumId(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const clean = v.trim().slice(0, 80);
  return clean || fallback;
}

function normalizeCurriculumLink(input: unknown): CurriculumLink | null {
  if (!input || typeof input !== "object") return null;
  const l = input as Partial<CurriculumLink>;
  if (!validCurriculumKind(l.kind)) return null;
  if (l.kind === "external") {
    if (typeof l.url !== "string" || !/^https?:\/\/\S+/.test(l.url)) return null;
    return { kind: "external", url: l.url.slice(0, 500), ...(l.title ? { title: l.title.slice(0, 300) } : {}) };
  }
  if (typeof l.uid !== "string" || !l.uid.trim()) return null;
  return { kind: l.kind, uid: l.uid.slice(0, 200), ...(l.title ? { title: l.title.slice(0, 300) } : {}) };
}

function normalizeCurriculumLinks(input: unknown, cap: number): CurriculumLink[] {
  if (!Array.isArray(input)) return [];
  const out: CurriculumLink[] = [];
  for (const raw of input) {
    const link = normalizeCurriculumLink(raw);
    if (link) out.push(link);
    if (out.length >= cap) break;
  }
  return out;
}

function normalizeCurriculumLecture(input: unknown, courseIndex: number, index: number): CurriculumLecture | null {
  if (!input || typeof input !== "object") return null;
  const l = input as Partial<CurriculumLecture>;
  const name = typeof l.name === "string" ? l.name.trim().slice(0, 300) : "";
  if (!name) return null;
  const todos = Array.isArray(l.todos)
    ? l.todos
        .filter((td): td is CurriculumTodo => !!td && typeof td === "object" && typeof (td as CurriculumTodo).text === "string" && !!(td as CurriculumTodo).text.trim())
        .map((td) => {
          const link = normalizeCurriculumLink(td.link);
          return { text: td.text.trim().slice(0, 500), ...(link ? { link } : {}) };
        })
        .slice(0, 100)
    : [];
  return {
    id: curriculumId(l.id, `lec-${courseIndex + 1}-${index + 1}`),
    name,
    ...(typeof l.subject === "string" && l.subject.trim() ? { subject: l.subject.trim().slice(0, 60) } : {}),
    ...(typeof l.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(l.date) ? { date: l.date } : {}),
    ...(todos.length ? { todos } : {}),
    links: normalizeCurriculumLinks(l.links, 30),
  };
}

/** Depth/fan-out caps keep a hostile config from exploding the bundle. */
const CURRICULUM_TREE_DEPTH = 6;
const CURRICULUM_TREE_NODES = 800;

function normalizeCurriculumNodes(
  input: unknown,
  depth: number,
  seq: { folder: number; lecture: number },
  stats: { lectureCount: number },
): CurriculumNode[] {
  if (depth > CURRICULUM_TREE_DEPTH || !Array.isArray(input) || stats.lectureCount >= CURRICULUM_TREE_NODES) return [];
  const nodes: CurriculumNode[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || nodes.length >= CURRICULUM_TREE_NODES) break;
    const n = raw as Partial<CurriculumNode>;
    if (n.type === "folder") {
      const name = typeof n.name === "string" ? n.name.trim().slice(0, 200) : "";
      if (!name) continue;
      seq.folder += 1;
      nodes.push({
        type: "folder",
        id: curriculumId(n.id, `folder-${seq.folder}`),
        name,
        children: normalizeCurriculumNodes(n.children, depth + 1, seq, stats),
      });
    } else {
      const lecture = normalizeCurriculumLecture(n, 0, seq.lecture);
      if (!lecture) continue;
      seq.lecture += 1;
      stats.lectureCount += 1;
      nodes.push({ type: "lecture", ...lecture });
    }
  }
  return nodes;
}

function normalizeCurriculum(input: unknown): CurriculumConfig {
  if (!input || typeof input !== "object") return { courses: [] };
  const raw = (input as { tree?: unknown; courses?: unknown }) ?? {};

  // An empty `tree` array is what a legacy courses-only seed looks like once
  // the Worker overlays the curriculum doc — treating it as "authoritative
  // empty" used to wipe the picker. Only a NON-EMPTY tree wins.
  if (Array.isArray(raw.tree) && raw.tree.length > 0) {
    const seq = { folder: 0, lecture: 0 };
    const stats = { lectureCount: 0 };
    const tree = normalizeCurriculumNodes(raw.tree, 0, seq, stats);
    return { tree, courses: coursesFromTree({ tree }) };
  }

  if (!Array.isArray(raw.courses)) return { courses: [] };
  const legacy = raw.courses;
  const courses: CurriculumCourse[] = [];
  for (let ci = 0; ci < legacy.length && courses.length < 50; ci++) {
    const c = legacy[ci];
    if (!c || typeof c !== "object") continue;
    const name = typeof (c as CurriculumCourse).name === "string" ? (c as CurriculumCourse).name.trim().slice(0, 200) : "";
    if (!name) continue;
    const rawLectures = (c as { lectures?: unknown }).lectures;
    const lectures: CurriculumLecture[] = [];
    if (Array.isArray(rawLectures)) {
      for (let li = 0; li < rawLectures.length && lectures.length < 300; li++) {
        const lecture = normalizeCurriculumLecture(rawLectures[li], ci, li);
        if (lecture) lectures.push(lecture);
      }
    }
    courses.push({
      id: curriculumId((c as CurriculumCourse).id, `course-${ci + 1}`),
      name,
      lectures,
    });
  }
  return { courses };
}

/**
 * Warm the cloud API's socket the moment the API URL becomes known.
 *
 * Every page's first Worker call is `GET /v1/content-version`, fired by
 * `startContentVersionSync` — and that URL is only built once `getConfig()`
 * resolves, so this is the earliest point at which the origin exists. Without
 * the hint the first call pays a full DNS + TCP + TLS handshake (2–3 RTTs,
 * measured 254ms p50 / 12.6s p95 on the live instance) before a single byte of
 * work happens; with it the handshake overlaps config load and rendering.
 *
 * The layout's static resource hints can't cover this: `cloud.apiUrl` lives in
 * `/osler.config.json`, which a static export has no build-time access to.
 * `crossorigin` is required, not decorative — the API is called with
 * `credentials: "omit"` against `Access-Control-Allow-Origin: *`, so an
 * anonymous connection is the one the browser can actually reuse.
 */
function preconnectCloudApi(cfg: OslerConfig): void {
  if (typeof document === "undefined") return;
  const apiUrl = cfg.cloud?.enabled ? cfg.cloud.apiUrl : "";
  if (!apiUrl) return;
  let origin: string;
  try {
    origin = new URL(apiUrl).origin;
  } catch {
    return;
  }
  // One id per hint: two elements sharing an id is invalid HTML, and the
  // guard below must be able to tell "preconnect installed" from
  // "only dns-prefetch installed".
  const hintIds = { "dns-prefetch": "osler-dns-prefetch-api", "preconnect": "osler-preconnect-api" } as const;
  if (document.getElementById(hintIds.preconnect)) return;
  for (const [rel, crossOrigin] of [["dns-prefetch", false], ["preconnect", true]] as const) {
    if (document.getElementById(hintIds[rel])) continue;
    const link = document.createElement("link");
    link.id = hintIds[rel];
    link.rel = rel;
    link.href = origin;
    if (crossOrigin) link.crossOrigin = "anonymous";
    document.head.appendChild(link);
  }
}

/**
 * The config the build baked in — `NEXT_PUBLIC_OSLER_CONFIG`, produced by
 * `next.config.ts` from the public projection of the instance config. Reading
 * it costs nothing: no request, no parse of a served file, and it is available
 * on the very first render.
 */
function bundledRawConfig(): unknown {
  const raw = process.env.NEXT_PUBLIC_OSLER_CONFIG;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

/** Memoized merge of the bundled config over DEFAULT_CONFIG. */
let bundledMerged: OslerConfig | null = null;
function bundledConfig(): OslerConfig {
  // Resolve here, not only in `getConfig()`: `loadBootConfig()` hands this
  // object to session restoration, and a reader that builds a request URL
  // from it must never see the literal "same-origin" token.
  if (!bundledMerged) bundledMerged = resolveSameOriginApiUrl(mergeConfig(bundledRawConfig()));
  return bundledMerged;
}

/**
 * Boot-time config read: the baked copy ONLY, never the cross-origin
 * `/v1/config` overlay. Session restoration only needs to know whether cloud
 * is enabled and which session keys to look for; waiting for the Worker here
 * transferred its cold-start/RTT straight into first meaningful paint (a
 * 2-second delayed Worker cost ~16 seconds of LCP in an A/B run). The full
 * overlay still loads in the background via `loadConfig()`.
 *
 * Resolves synchronously — there is nothing to fetch any more.
 */
export function loadBootConfig(): Promise<OslerConfig> {
  if (bootPromise) return bootPromise;
  bootPromise = Promise.resolve(bundledConfig());
  return bootPromise;
}

/**
 * Load the authoritative config: the baked public copy, with the instance's
 * live config from the Worker overlaid on top when cloud is enabled.
 *
 * The overlay is deliberately awaited rather than fire-and-forget: consumers
 * resolve `.then()` on `loadConfig()` and must never see a pre-overlay config
 * (the Curriculum button latched empty that way). Any failure keeps the baked
 * copy, so the app always boots.
 *
 * Safe to call from client components only.
 */
export async function loadConfig(): Promise<OslerConfig> {
  if (cached) return cached;
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    const raw = bundledRawConfig();
    // Resolve the same-origin token BEFORE the overlay fetch and before
    // caching: this fresh merge is not the object `getConfig()` resolves,
    // so without this the async readers (cloud sync, content) built
    // relative "same-origin/v1/..." URLs, the Worker answered 401, and
    // the sync loop read that as a dead session — signed out on every
    // fresh page load of a Worker-only instance, with the server-side
    // session still live.
    const base = resolveSameOriginApiUrl(mergeConfig(raw));
    // No Worker, nothing to ask: the baked copy IS this instance's config.
    if (!base.cloud.enabled || !base.cloud.apiUrl) {
      cached = base;
      return cached;
    }
    // The overlay merge re-reads the baked cloud section, token and all,
    // so its result needs resolving again before anyone builds a URL.
    cached = resolveSameOriginApiUrl(await fetchCloudConfigOverlay(raw, base));
    return cached;
  })().then((cfg) => {
    // Applied to the STORED promise so every concurrent and later caller gets
    // the warmed socket, not just the one that won the race to start the load.
    preconnectCloudApi(cfg);
    return cfg;
  });

  return loadingPromise;
}

/**
 * Overlay the instance's live config (the Worker's `GET /v1/config`, which is
 * itself a public projection — see `public-config.ts`) over the baked copy.
 * Object sections merge shallowly (live keys win, baked sections kept), arrays
 * and scalars replace outright, then `mergeConfig` normalizes the layered
 * object exactly like the baked path did.
 *
 * Returns `base` unchanged on any failure; never throws.
 */
async function fetchCloudConfigOverlay(bundledRaw: unknown, base: OslerConfig): Promise<OslerConfig> {
  try {
    if (!base.cloud?.enabled || !base.cloud.apiUrl) return base;
    const apiBase = base.cloud.apiUrl.replace(/\/$/, "");
    // Bounded so an unreachable Worker never stalls boot. What stands in while
    // it is unreachable is decided below, and it is NOT the baked copy when a
    // live overlay has been seen before.
    const res = await fetch(`${apiBase}${scopedPath("/v1/config")}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return overlayOrBase(bundledRaw, base);
    const cloudRaw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    rememberOverlay(cloudRaw);
    const baseRaw = (bundledRaw && typeof bundledRaw === "object" && !Array.isArray(bundledRaw)
      ? bundledRaw
      : {}) as Record<string, unknown>;
    if (!cloudRaw || typeof cloudRaw !== "object" || Array.isArray(cloudRaw)) return overlayOrBase(bundledRaw, base);
    const layered: Record<string, unknown> = { ...baseRaw };
    for (const [key, val] of Object.entries(cloudRaw)) {
      const prev = layered[key];
      layered[key] =
        val && typeof val === "object" && !Array.isArray(val) &&
        prev && typeof prev === "object" && !Array.isArray(prev)
          ? { ...(prev as Record<string, unknown>), ...(val as Record<string, unknown>) }
          : val;
    }
    return mergeConfig(layered);
  } catch {
    return overlayOrBase(bundledRaw, base);
  }
}

/**
 * The last live overlay this browser saw, so a failed fetch cannot re-enable an
 * engine an admin turned off.
 *
 * THE RULE: a failed fetch must never re-enable something an admin turned off.
 * The baked config is a BUILD-TIME document and every engine in it reads
 * `enabled: true`; the admin's toggles live in the Worker. So falling back to
 * the baked copy on a timeout, a 5xx or an offline boot silently restored an
 * engine the owner had removed - the OSCE route opened, and the loader served
 * bundled /osler-content/ packs, which is the one thing "remove OSCE" promises
 * cannot happen.
 *
 * DELIBERATELY NO EXPIRY. A stale overlay can only be wrong in the direction of
 * showing something that was later disabled, and that direction is the one this
 * exists to prevent; any expiry added here would have to fall back to the
 * last-known-good overlay rather than the baked config, at which point it is the
 * same value with more moving parts. A fresh install has no overlay, and there
 * the baked copy is the correct first answer - the only case where it wins.
 *
 * Storage failures are not errors: a private-mode browser with no localStorage
 * behaves exactly as it did before this existed, on the baked copy.
 */
const OVERLAY_KEY = "osler-config-overlay:v1";

function rememberOverlay(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  // A browser with no storage keeps the live fetch for this page load and
  // nothing more, which is what it did before this existed.
  writeLocal(OVERLAY_KEY, JSON.stringify(raw));
}

function storedOverlay(): Record<string, unknown> | null {
  try {
    const raw = readLocal(OVERLAY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * What to serve when the live overlay could not be read: the last one this
 * browser saw, merged over the baked copy the same way a fresh one would be,
 * or the baked copy when there has never been one.
 */
function overlayOrBase(bundledRaw: unknown, base: OslerConfig): OslerConfig {
  const stored = storedOverlay();
  if (!stored) return base;
  const baseRaw = (bundledRaw && typeof bundledRaw === "object" && !Array.isArray(bundledRaw)
    ? bundledRaw
    : {}) as Record<string, unknown>;
  const layered: Record<string, unknown> = { ...baseRaw };
  for (const [key, val] of Object.entries(stored)) {
    const prev = layered[key];
    layered[key] =
      val && typeof val === "object" && !Array.isArray(val) &&
      prev && typeof prev === "object" && !Array.isArray(prev)
        ? { ...(prev as Record<string, unknown>), ...(val as Record<string, unknown>) }
        : val;
  }
  return mergeConfig(layered);
}

/**
 * Synchronously get the cached config. Returns the default config if
 * `loadConfig()` has not resolved yet. Use this in render paths where you
 * can't await; prefer `loadConfig()` in effects.
 */
export function getConfig(): OslerConfig {
  return resolveSameOriginApiUrl(getConfigUnresolved());
}

/**
 * The stored config. The same-origin token is resolved by the loaders that
 * produce these objects (`bundledConfig`, `loadConfig`) and again here, so
 * no reader of `cloud.apiUrl` ever has to know about it.
 */
function getConfigUnresolved(): OslerConfig {
  if (cached) return cached;
  // The build baked this instance's public config into the bundle, so the very
  // first paint already has the real site name, engine toggles and API URL —
  // no fetch, no flash of defaults. `loadConfig()` still overlays the live
  // Worker copy on top when there is one.
  return bundledConfig();
}

/**
 * True once real config is available synchronously — which, since the build
 * bakes the public config in, is always. Kept because first-paint code (theme,
 * session bootstrap) uses it to tell "the config says cloud is off" from
 * "the config hasn't arrived yet"; that distinction no longer exists.
 */
export function isConfigCached(): boolean {
  return true;
}

/* ─────────────────────────── Helpers ──────────────────────────────── */

/** True if the given engine plugin is enabled (defaults to true if absent). */
export function isEngineEnabled(type: EngineType): boolean {
  const cfg = getConfig();
  const entry = cfg.engines[type];
  return entry?.enabled ?? true;
}

/** List of enabled engine ids (in canonical order). */
export function enabledEngines(): EngineType[] {
  return ENGINE_PLUGIN_IDS.filter(isEngineEnabled);
}

/** Get the site name (falls back to default if config not loaded yet). */
export function getSiteName(): string {
  return getConfig().site.name;
}

/** Get the site tagline. */
export function getSiteTagline(): string {
  return getConfig().site.tagline;
}

/** Get the canonical GitHub repo URL. */
export function getGithubRepo(): string {
  return getConfig().site.githubRepo;
}

/** Get the default theme id. */
export function getDefaultTheme(): string {
  return getConfig().themes.default;
}

/** Get the list of custom themes (in addition to dark/light). */
export function getCustomThemes(): CustomThemeConfig[] {
  return getConfig().themes.custom;
}

/** Look up a specific engine plugin's override (label/icon/color) or null. */
export function getEngineOverride(type: EngineType): EnginePluginConfig | null {
  return getConfig().engines[type] ?? null;
}
