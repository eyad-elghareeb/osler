/**
 * Plugin platform contracts (Tier 0 connect + Tier 1 declarative).
 *
 * The MVP deliberately runs no plugin code on the Osler server and no
 * third-party code in the Osler page. A plugin is a validated manifest:
 * the host renders its actions/pages/settings with Osler's own UI, and any
 * real compute lives outside Osler (the maker's service, reached through
 * signed webhooks / scoped tokens) or locally in the student's browser.
 * Tier 2 sandboxed UI and OAuth-hosted apps are later phases in the plan;
 * their extension points are declared here so manifests written today do
 * not need a new schema tomorrow.
 */

import ankiManifest from "../../../plugins/anki/manifest.json";
import webhooksManifest from "../../../plugins/webhooks/manifest.json";
import pomodoroManifest from "../../../plugins/pomodoro/manifest.json";
import excalidrawManifest from "../../../plugins/excalidraw/manifest.json";
import calculatorManifest from "../../../plugins/calculator/manifest.json";
import urworldManifest from "../../../plugins/urworld/manifest.json";
import studyTrackerManifest from "../../../plugins/study-tracker/manifest.json";
import notionLibraryManifest from "../../../plugins/notion-library/manifest.json";
import googleTranslateManifest from "../../../plugins/google-translate/manifest.json";
import voiceDictationManifest from "../../../plugins/voice-dictation/manifest.json";
import spotlightManifest from "../../../plugins/spotlight/manifest.json";
import upsilonManifest from "../../../plugins/upsilon/manifest.json";
import myContentManifest from "../../../plugins/my-content/manifest.json";
import hostWidgetSlots from "../../../plugins/_schema/host-widget-slots.json";

export const PLUGIN_API_VERSION = 1;
export const OFFICIAL_PLUGIN_SOURCE_ID = "official";
export const OFFICIAL_PLUGIN_SOURCE_URL = "osler://official-plugins";

export const PLUGIN_TRUST_LEVELS = ["first-party", "reviewed", "community"] as const;
export type PluginTrust = (typeof PLUGIN_TRUST_LEVELS)[number];

export const PLUGIN_PERMISSIONS = [
  "content.read",
  "content.readPaid",
  "export.anki",
  "export.content",
  "import.content",
  "plugin.data",
  "plugin.settings",
  "ui.action",
  "ui.page",
  "ui.search",
  "ui.contextMenu",
  "ui.dashboard",
  "ui.navigation",
  "progress.read",
  "progress.write",
  "ui.quizTheme",
  "ui.contextSelection",
  "ui.questionActions",
  "ui.flashcardActions",
  "ui.lessonToolbar",
  "ui.commandPalette",
  "ui.notesActions",
  "ui.videoToolbar",
  "ui.planActions",
  "network.declared",
  "webhooks.send",
  "notifications.send",
  "ai.provider",
] as const;
export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export const PLUGIN_SLOTS = [
  "question.actions",
  "flashcard.actions",
  "dashboard.widgets",
  "navigation",
  "settings.sections",
  "command.palette",
  "lesson.toolbar",
  "admin.cohortTabs",
  "floating.widgets",
  "notes.actions",
  "video.toolbar",
  "plan.actions",
  "context.menu",
] as const;

/** Host-rendered surfaces a `widget` action may name, and the slot each
 *  one lives in. First-party only (validation below): the surface is
 *  Osler UI, so a community manifest must not put it behind its own
 *  consent card. Canonical table: plugins/_schema/host-widget-slots.json
 *  (the offline validator reads the same file — no mirrored copy). */
export const HOST_WIDGET_SLOTS: Record<string, readonly string[]> = hostWidgetSlots;
export type HostWidgetTarget = keyof typeof hostWidgetSlots;
export type PluginSlot = (typeof PLUGIN_SLOTS)[number];

/**
 * The live contextual action surfaces: one registry binding each host
 * surface to its manifest slot, the permission the student consents to
 * for it, and the per-student toggle that hides it. Validation, the
 * state route's advertising and action dispatch all read this table —
 * a new surface is one row here plus its host mount, never a second
 * hand-rolled check. `contextKeys` is the whole context that surface
 * may carry into an event/audit record: identifiers only, never
 * content bodies, titles or selections (selection stays context-menu
 * only, behind ui.contextSelection). Remaining declared-only slots
 * (dashboard.widgets, navigation, admin.cohortTabs) and the
 * official-widget-only slot (floating.widgets) is deliberately absent:
 * it never executes through this table. notes.actions is both: generic
 * declarative actions run through this table (note id only — never the
 * note title/body), while the official drawing host widget keeps its
 * own first-party door and needs no ui.notesActions consent.
 * video.toolbar context is the authored video id + its node uid only —
 * never the title, description, stream URL or source id, so a paid or
 * signed stream address cannot ride to a plugin service.
 * plan.actions carries no context at all: the study plan, due counts,
 * weak topics and exam pressure are the student's progress, and none
 * of it rides to a plugin — the action only learns it was tapped.
 */
export const PLUGIN_ACTION_SURFACES = {
  question: {
    slot: "question.actions",
    permission: "ui.questionActions",
    toggle: "questionActions",
    contextKeys: ["questionRef", "packUid"],
  },
  flashcard: {
    slot: "flashcard.actions",
    permission: "ui.flashcardActions",
    toggle: "flashcardActions",
    contextKeys: ["cardId", "packUid"],
  },
  lesson: {
    slot: "lesson.toolbar",
    permission: "ui.lessonToolbar",
    toggle: "lessonToolbar",
    contextKeys: ["articleRef"],
  },
  commandPalette: {
    slot: "command.palette",
    permission: "ui.commandPalette",
    toggle: "commandPalette",
    contextKeys: [],
  },
  notes: {
    slot: "notes.actions",
    permission: "ui.notesActions",
    toggle: "notesActions",
    contextKeys: ["noteId"],
  },
  video: {
    slot: "video.toolbar",
    permission: "ui.videoToolbar",
    toggle: "videoToolbar",
    contextKeys: ["videoRef", "packUid"],
  },
  plan: {
    slot: "plan.actions",
    permission: "ui.planActions",
    toggle: "planActions",
    contextKeys: [],
  },
} as const;
export type PluginActionSurface = keyof typeof PLUGIN_ACTION_SURFACES;
/** The dedicated official export action kind (its own host door). */
const EXPORT_ACTION_KIND = "anki-export";
/** Per-plugin cap per contextual slot, mirroring the context menu. */
export const MAX_ACTIONS_PER_CONTEXTUAL_SLOT = 3;

export const PLUGIN_EVENTS = [
  "plugin.installed",
  "plugin.updated",
  "plugin.enabled",
  "plugin.disabled",
  "plugin.action",
  "anki.exported",
  "content.published",
  "user.registered",
] as const;
export type PluginEvent = (typeof PLUGIN_EVENTS)[number];

/** Declared in the schema so manifests written today keep their shape,
 *  but nothing consumes them yet. A community manifest requesting one is
 *  refused at validation: consent must never be collected for a
 *  capability the host cannot honour (or audit). Official manifests
 *  are held to the same rule; the allowance exists only so legacy
 *  stored installs are stripped on read instead of quarantined. */
export const DECLARED_ONLY_PERMISSIONS: readonly PluginPermission[] = [
  "export.content", "import.content", "notifications.send", "ai.provider",
];
export const DECLARED_ONLY_EVENTS: readonly PluginEvent[] = [
  "content.published", "user.registered",
];

export interface LocalizedText { en: string; ar: string }

export interface PluginAction {
  id: string;
  slot: PluginSlot;
  label: LocalizedText;
  description?: LocalizedText;
  kind: "page" | "link" | "webhook" | "anki-export" | "widget" | "progress";
  /** Page id for kind=page, https URL for kind=link, event for kind=webhook,
   *  host widget id for kind=widget (host-rendered, first-party only in
   *  practice: external manifests cannot claim the osler. namespace). */
  target?: string;
  destructive?: boolean;
}

export interface PluginPageBlock {
  type: "text" | "link" | "list";
  title?: LocalizedText;
  body?: LocalizedText;
  href?: string;
  items?: LocalizedText[];
}

export interface PluginPage {
  id: string;
  path: string;
  label: LocalizedText;
  description?: LocalizedText;
  blocks: PluginPageBlock[];
  /** Show this page in the host navigation (desktop nav + Learn hub).
   *  Requires ui.navigation; at most 3 navigation pages per plugin and
   *  the host shows at most 3 across all plugins. */
  navigation?: boolean;
}

/** One host-rendered global-search entry. Selecting it runs the referenced
 *  declarative action (page/link/webhook) — never plugin code. */
export interface PluginSearchItem {
  id: string;
  label: LocalizedText;
  description?: LocalizedText;
  keywords?: { en: string[]; ar: string[] };
  actionId: string;
}

/** One host-rendered dashboard card (text/list + optional action button).
 *  The student can hide/reorder it in Settings -> Dashboard. */
export interface PluginDashboardCard {
  id: string;
  title: LocalizedText;
  body?: LocalizedText;
  items?: LocalizedText[];
  actionId?: string;
  /** "progress-summary" renders the student's own live progress totals
   *  (host-computed, requires progress.read) under the static text. */
  source?: "progress-summary";
}

/** One declarative quiz-player theme: host-mapped colour tokens + layout
 *  enums only. No CSS, no code, no hiding controls — the host renders the
 *  same session (answer isolation, tutor/exam rules unchanged) with these
 *  tokens. Colours are #rrggbb and text/background must pass WCAG AA
 *  contrast (4.5:1) at validation time. */
/** Numeric OKLCH colour: l 0-1, c 0-0.4, h 0-360. Numbers only — a theme
 *  can never smuggle a CSS string, url() or selector into the host. */
export interface OklchToken { l: number; c: number; h: number }

export interface PluginQuizTheme {
  id: string;
  label: LocalizedText;
  description?: LocalizedText;
  base: "osler" | "urworld";
  tokens: {
    background?: OklchToken; surface?: OklchToken; text?: OklchToken; mutedText?: OklchToken;
    accent?: OklchToken; border?: OklchToken; correct?: OklchToken; incorrect?: OklchToken;
  };
  layout: {
    density: "compact" | "comfortable" | "spacious";
    choices: "stacked" | "grid";
    width: "narrow" | "standard" | "wide";
    header: "standard" | "minimal" | "prominent";
    font: "system" | "serif" | "sans" | "mono";
    radius: "none" | "small" | "medium" | "large";
  };
}

export interface PluginSettingField {
  key: string;
  type: "text" | "number" | "boolean" | "select" | "secret";
  label: LocalizedText;
  description?: LocalizedText;
  default?: string | number | boolean;
  options?: Array<{ value: string; label: LocalizedText }>;
  /** Number fields only: the range the host enforces on save. */
  min?: number;
  max?: number;
  step?: number;
}

export interface PluginManifest {
  id: string;
  version: string;
  apiVersion: number;
  name: LocalizedText;
  description: LocalizedText;
  author: string;
  license: string;
  homepage?: string;
  repository?: string;
  trust: PluginTrust;
  /** First-party only: installed for every student by default, disableable. */
  defaultInstalled?: boolean;
  permissions: PluginPermission[];
  networkDomains: string[];
  offline: { mode: "online-only" | "cache" | "queue" | "crdt" };
  storageQuotaBytes: number;
  contributes: {
    actions: PluginAction[];
    pages: PluginPage[];
    exporters: string[];
    settings: PluginSettingField[];
    webhookEvents: PluginEvent[];
    searchItems: PluginSearchItem[];
    dashboardCards: PluginDashboardCard[];
    quizThemes: PluginQuizTheme[];
  };
}

export interface AnkiExportLimits {
  enabled: boolean;
  timezone: string;
  freeDaily: number;
  freeBatch: number;
  paidDaily: number;
  paidBatch: number;
  batchBytes: number;
  imageBytes: number;
  imagesPerCard: number;
  cardTextBytes: number;
}

export interface AnkiLimitOverride extends Partial<Omit<AnkiExportLimits, "enabled">> {
  cohortId: string;
  semesterId?: string | null;
}

export interface PluginPlatformSettings {
  enabled: boolean;
  allowedTrust: PluginTrust[];
  revoked: string[];
  anki: AnkiExportLimits & { overrides: AnkiLimitOverride[] };
}

export const DEFAULT_ANKI_LIMITS: AnkiExportLimits = {
  enabled: true,
  timezone: "Africa/Cairo",
  freeDaily: 200,
  freeBatch: 100,
  paidDaily: 50,
  paidBatch: 25,
  batchBytes: 25 * 1024 * 1024,
  imageBytes: 2 * 1024 * 1024,
  imagesPerCard: 10,
  cardTextBytes: 100 * 1024,
};

export const DEFAULT_PLUGIN_SETTINGS: PluginPlatformSettings = {
  enabled: true,
  allowedTrust: ["first-party", "reviewed", "community"],
  revoked: [],
  anki: { ...DEFAULT_ANKI_LIMITS, overrides: [] },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

export function validTimezone(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 80) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}

function parseAnkiLimits(raw: unknown, base: AnkiExportLimits = DEFAULT_ANKI_LIMITS): AnkiExportLimits {
  // Absent section inherits; a present-but-corrupt section fails closed
  // (export off, limits zero) instead of silently restoring defaults
  // the admin may have deliberately narrowed.
  if (raw !== undefined && !isRecord(raw)) {
    return { ...base, enabled: false, freeDaily: 0, freeBatch: 0, paidDaily: 0, paidBatch: 0,
      batchBytes: 0, imageBytes: 0, imagesPerCard: 0, cardTextBytes: 0 };
  }
  const r = isRecord(raw) ? raw : {};
  // A present-but-invalid limit is zero, not the default: a corrupt
  // stored value must never widen a cap.
  const limit = (value: unknown, fallback: number, max: number) =>
    value === undefined ? fallback : boundedInt(value, 0, 0, max);
  return {
    enabled: r.enabled === undefined ? base.enabled : r.enabled === true,
    timezone: validTimezone(r.timezone) ? (r.timezone as string) : base.timezone,
    freeDaily: limit(r.freeDaily, base.freeDaily, 100_000),
    freeBatch: limit(r.freeBatch, base.freeBatch, 100_000),
    paidDaily: limit(r.paidDaily, base.paidDaily, 100_000),
    paidBatch: limit(r.paidBatch, base.paidBatch, 100_000),
    batchBytes: limit(r.batchBytes, base.batchBytes, 500 * 1024 * 1024),
    imageBytes: limit(r.imageBytes, base.imageBytes, 50 * 1024 * 1024),
    imagesPerCard: limit(r.imagesPerCard, base.imagesPerCard, 100),
    cardTextBytes: limit(r.cardTextBytes, base.cardTextBytes, 5 * 1024 * 1024),
  };
}

/**
 * Read side. Absent fields keep their defaults (a stored document from
 * before a field existed must keep booting), but a present field of the
 * wrong type fails closed: governance that cannot be read must never
 * widen into "everything allowed" — a string `allowedTrust` used to
 * restore all three trust levels, and a corrupt `revoked` silently
 * un-revoked every plugin.
 */
export function parsePluginSettings(raw: unknown): PluginPlatformSettings {
  if (raw !== undefined && raw !== null && !isRecord(raw)) {
    return { ...structuredClone(DEFAULT_PLUGIN_SETTINGS), enabled: false, allowedTrust: [] };
  }
  const r = isRecord(raw) ? raw : {};
  const allowedTrust = r.allowedTrust === undefined
    ? [...DEFAULT_PLUGIN_SETTINGS.allowedTrust]
    : Array.isArray(r.allowedTrust)
      ? [...new Set(r.allowedTrust.filter((t): t is PluginTrust => PLUGIN_TRUST_LEVELS.includes(t as PluginTrust)))]
      : [];
  const revokedCorrupt = r.revoked !== undefined
    && (!Array.isArray(r.revoked) || r.revoked.some((id) => typeof id !== "string"));
  const revoked = Array.isArray(r.revoked)
    ? [...new Set(r.revoked
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim().toLowerCase())
        .filter((id) => id.length > 0 && id.length <= 128))].slice(0, 500)
    : [];
  const ankiRaw = isRecord(r.anki) ? r.anki : {};
  const overrides: AnkiLimitOverride[] = [];
  if (Array.isArray(ankiRaw.overrides)) {
    for (const entry of ankiRaw.overrides.slice(0, 200)) {
      if (!isRecord(entry) || typeof entry.cohortId !== "string" || !entry.cohortId.trim()) continue;
      const parsed = parseAnkiLimits(entry, DEFAULT_ANKI_LIMITS);
      const override: AnkiLimitOverride = {
        cohortId: entry.cohortId.trim().slice(0, 128),
        semesterId: typeof entry.semesterId === "string" && entry.semesterId.trim()
          ? entry.semesterId.trim().slice(0, 128)
          : null,
      };
      // Only fields actually present override; absent fields inherit.
      for (const key of ["freeDaily", "freeBatch", "paidDaily", "paidBatch", "batchBytes", "imageBytes", "imagesPerCard", "cardTextBytes"] as const) {
        if (entry[key] !== undefined) override[key] = parsed[key];
      }
      if (validTimezone(entry.timezone)) override.timezone = entry.timezone;
      overrides.push(override);
    }
  }
  return {
    // Present-but-non-boolean `enabled`, or a `revoked` list that cannot
    // be read, disables plugins rather than guessing the admin meant on.
    enabled: !revokedCorrupt && (r.enabled === undefined ? true : r.enabled === true),
    allowedTrust,
    revoked,
    anki: { ...parseAnkiLimits(r.anki), overrides },
  };
}

/** Effective export limits for one cohort/semester: semester override beats cohort beats instance. */
export function effectiveAnkiLimits(
  settings: PluginPlatformSettings,
  cohortId: string | null,
  semesterId: string | null,
): AnkiExportLimits {
  const { overrides, ...base } = settings.anki;
  let out: AnkiExportLimits = { ...base };
  for (const override of overrides) {
    if (override.cohortId !== cohortId) continue;
    if (override.semesterId && override.semesterId !== semesterId) continue;
    // A cohort-wide override applies first, then the semester one, regardless
    // of stored order: apply cohort-wide now, semester-specific in a second pass.
    if (!override.semesterId) out = { ...out, ...overrideFields(override) };
  }
  for (const override of overrides) {
    if (override.cohortId === cohortId && override.semesterId && override.semesterId === semesterId) {
      out = { ...out, ...overrideFields(override) };
    }
  }
  return out;
}

function overrideFields(override: AnkiLimitOverride): Partial<AnkiExportLimits> {
  const { cohortId: _cohortId, semesterId: _semesterId, ...fields } = override;
  return fields;
}

const LIMIT_FIELDS = ["freeDaily", "freeBatch", "paidDaily", "paidBatch", "batchBytes", "imageBytes", "imagesPerCard", "cardTextBytes"] as const;

/** Write-side validator for `worker.plugins` in the instance config. */
export function validatePluginSettings(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!isRecord(raw)) return { ok: false, errors: ["worker.plugins must be an object"] };
  const errors: string[] = [];
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") errors.push("worker.plugins.enabled must be true or false");
  if (raw.allowedTrust !== undefined) {
    if (!Array.isArray(raw.allowedTrust) || raw.allowedTrust.some((t) => !PLUGIN_TRUST_LEVELS.includes(t as PluginTrust))) {
      errors.push(`worker.plugins.allowedTrust must be a subset of ${PLUGIN_TRUST_LEVELS.join(", ")}`);
    }
  }
  if (raw.revoked !== undefined) {
    // Ids are stored lowercase; an admin typing OSLER.ANKI means the
    // same plugin, so validation judges the normalized form parse will
    // store — and refuses entries that are not plugin ids at all.
    if (!Array.isArray(raw.revoked) || raw.revoked.length > 500
      || raw.revoked.some((id) => typeof id !== "string" || !PLUGIN_ID_RE.test(id.trim().toLowerCase()))) {
      errors.push("worker.plugins.revoked must be an array of plugin ids (max 500)");
    }
  }
  if (raw.anki !== undefined) {
    if (!isRecord(raw.anki)) {
      errors.push("worker.plugins.anki must be an object");
    } else {
      const anki = raw.anki;
      if (anki.enabled !== undefined && typeof anki.enabled !== "boolean") errors.push("worker.plugins.anki.enabled must be true or false");
      if (anki.timezone !== undefined && !validTimezone(anki.timezone)) errors.push("worker.plugins.anki.timezone must be an IANA timezone");
      for (const field of LIMIT_FIELDS) {
        const value = anki[field];
        if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 500 * 1024 * 1024)) {
          errors.push(`worker.plugins.anki.${field} must be a whole number of at least 0`);
        }
      }
      if (anki.overrides !== undefined) {
        if (!Array.isArray(anki.overrides) || anki.overrides.length > 200) {
          errors.push("worker.plugins.anki.overrides must be an array (max 200)");
        } else {
          anki.overrides.forEach((entry, i) => {
            if (!isRecord(entry) || typeof entry.cohortId !== "string" || !entry.cohortId.trim()) {
              errors.push(`worker.plugins.anki.overrides[${i}].cohortId is required`);
              return;
            }
            if (entry.semesterId !== undefined && entry.semesterId !== null && typeof entry.semesterId !== "string") {
              errors.push(`worker.plugins.anki.overrides[${i}].semesterId must be a string`);
            }
            if (entry.timezone !== undefined && !validTimezone(entry.timezone)) errors.push(`worker.plugins.anki.overrides[${i}].timezone must be an IANA timezone`);
            for (const field of LIMIT_FIELDS) {
              const value = entry[field];
              if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
                errors.push(`worker.plugins.anki.overrides[${i}].${field} must be a whole number of at least 0`);
              }
            }
          });
        }
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

/* ── Manifest validation ─────────────────────────────────────────────────── */

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,127}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Suffixes a declared domain must never BE. Declaring `github.io` (or
 * `co.uk`) would consent to every tenant/registrant under it, because
 * host matching allows subdomains of a declared domain. A specific
 * tenant (`myname.github.io`, `example.co.uk`) is a registrable-looking
 * domain the consent screen can name exactly, so it stays allowed.
 * This is a denylist, not the public suffix list — no PSL dependency —
 * covering the shared-hosting and two-level suffixes a plugin would
 * plausibly reach for.
 */
const PUBLIC_SUFFIX_DENYLIST = new Set([
  // Two-level public suffixes (a registrable domain needs one more label).
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk", "sch.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "co.nz", "org.nz",
  "com.br", "com.cn", "com.tw", "com.hk", "com.sg", "com.mx", "com.ar",
  "com.co", "com.pe", "com.ve", "com.eg", "com.sa", "com.ae", "com.qa",
  "co.jp", "co.kr", "co.in", "co.za", "co.id", "co.th", "co.il",
  "com.pl", "com.tr", "com.vn", "com.ph", "com.my", "com.pk", "com.bd",
  "com.ng", "com.gh", "com.ke", "com.ua", "com.ru",
  // Shared hosting / tenant platforms.
  "github.io", "gitlab.io", "githubusercontent.com", "raw.githubusercontent.com",
  "workers.dev", "pages.dev", "r2.dev", "trycloudflare.com",
  "netlify.app", "vercel.app", "herokuapp.com", "firebaseapp.com", "web.app",
  "appspot.com", "azurewebsites.net", "cloudfront.net", "s3.amazonaws.com",
  "amazonaws.com", "googleapis.com", "blogspot.com", "wordpress.com",
  "tumblr.com", "ngrok.io", "ngrok-free.app", "replit.app", "repl.co",
  "glitch.me", "surge.sh", "onrender.com", "fly.dev", "deno.dev",
  "supabase.co", "streamlit.app", "hf.space", "gradio.live",
  "pythonanywhere.com", "eu.pythonanywhere.com", "000webhostapp.com",
  "infinityfreeapp.com", "byethost.com", "weebly.com", "wixsite.com",
  "squarespace.com", "shopify.com", "myshopify.com", "notion.site",
  "gitbook.io", "readthedocs.io", "bitbucket.io",
]);

export function isDeclarableDomain(domain: string): boolean {
  if (!DOMAIN_RE.test(domain)) return false;
  if (PUBLIC_SUFFIX_DENYLIST.has(domain)) return false;
  // A parent of a denylisted suffix (e.g. declaring a bare platform
  // domain whose tenant suffix sits under it) is just as broad.
  for (const suffix of PUBLIC_SUFFIX_DENYLIST) {
    if (suffix.endsWith(`.${domain}`)) return false;
  }
  return true;
}

/**
 * The one wildcard declaration in the system. The official Notion
 * library embeds published pages from `https://<workspace>.notion.site`
 * — every workspace is a different tenant host, so no single registrable
 * domain can name it honestly (it used to declare `notion.so`, which it
 * never contacts). Only `osler.notion-library` at first-party trust may
 * declare `*.notion.site`; the reserved id + official-source checks
 * mean a community manifest cannot borrow the exception, and the
 * consent screen shows the wildcard exactly as declared.
 */
export const NOTION_WILDCARD_DOMAIN = "*.notion.site";

export function isOfficialNotionWildcard(
  domain: string, pluginId: string, trust: string | null,
): boolean {
  return domain === NOTION_WILDCARD_DOMAIN
    && pluginId === "osler.notion-library"
    && trust === "first-party";
}

/** Host vs one declared domain. A plain domain covers itself and its
 *  subdomains; the `*.` wildcard covers subdomains only, never the
 *  bare suffix host. */
export function hostMatchesDeclaredDomain(host: string, domain: string): boolean {
  const cleanHost = host.toLowerCase();
  if (domain.startsWith("*.")) return cleanHost.endsWith(domain.slice(1));
  return cleanHost === domain || cleanHost.endsWith(`.${domain}`);
}

/** Bidi controls and zero-width characters have no legitimate use in a
 *  plugin label: they spoof consent text (reversed/overlaid words) and
 *  split credential-phishing keywords past the settings guard. Strip
 *  them everywhere manifest text is normalized. */
// Same invisible/format set identity names refuse (request-helpers
// validDisplayName), plus ZWNJ/ZWJ: a plugin label has no orthography
// excuse for them. Keep the two sets in step.
const INVISIBLE_TEXT_RE = /[\u00AD\u034F\u061C\u115F\u1160\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u2800\u3164\uFFA0\uFFF0-\uFFF8\uFEFF\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}]/gu;
export function stripInvisibleText(value: string): string {
  return value.replace(INVISIBLE_TEXT_RE, "");
}

function localized(value: unknown, where: string, errors: string[]): LocalizedText {
  const en = isRecord(value) && typeof value.en === "string" ? stripInvisibleText(value.en).trim() : "";
  const ar = isRecord(value) && typeof value.ar === "string" ? stripInvisibleText(value.ar).trim() : "";
  if (!en || !ar) {
    errors.push(`${where} must carry non-empty en and ar text`);
    return { en: "", ar: "" };
  }
  return { en: en.slice(0, 500), ar: ar.slice(0, 500) };
}

function optionalLocalized(value: unknown, where: string, errors: string[]): LocalizedText | undefined {
  return value === undefined ? undefined : localized(value, where, errors);
}

function httpsUrl(value: unknown, where: string, errors: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 2048) {
    errors.push(`${where} must be an https URL`);
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("not https");
    return url.toString();
  } catch {
    errors.push(`${where} must be an https URL`);
    return undefined;
  }
}

export type ManifestVerdict =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; errors: string[] };

/**
 * Validate + normalize one plugin manifest. Unknown permissions/slots/events
 * refuse (a capability the host does not know must never silently install),
 * labels must exist in English AND Arabic (Osler's standing i18n rule), and
 * network domains are declared here so the consent screen can show them and
 * the host can refuse undeclared destinations.
 */
/** A stepped number value sits on min + k*step (HTML step semantics),
 *  with float tolerance so 0.3 passes step 0.1. */
export function stepAligned(value: number, min: number | undefined, step: number): boolean {
  const quotient = (value - (min ?? 0)) / step;
  return Math.abs(quotient - Math.round(quotient)) < 1e-9;
}

export interface ValidateManifestOptions {
  /** First-party official catalog only: the webhooks manifest lists
   *  declared-only events for display. Never set this for a manifest
   *  that arrived from a source, a local file, or a pending update. */
  allowDeclaredOnly?: boolean;
}

export function validatePluginManifest(raw: unknown, options: ValidateManifestOptions = {}): ManifestVerdict {
  if (!isRecord(raw)) return { ok: false, errors: ["manifest must be a JSON object"] };
  const errors: string[] = [];
  const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  if (!PLUGIN_ID_RE.test(id)) errors.push("manifest.id must be 3-128 chars of lowercase letters, digits, dot, dash or underscore");
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!VERSION_RE.test(version)) errors.push("manifest.version must be semver (x.y.z)");
  if (raw.apiVersion !== PLUGIN_API_VERSION) errors.push(`manifest.apiVersion must be ${PLUGIN_API_VERSION}`);
  const name = localized(raw.name, "manifest.name", errors);
  const description = localized(raw.description, "manifest.description", errors);
  const author = typeof raw.author === "string" ? stripInvisibleText(raw.author).trim().slice(0, 200) : "";
  if (!author) errors.push("manifest.author is required");
  const license = typeof raw.license === "string" ? stripInvisibleText(raw.license).trim().slice(0, 100) : "";
  if (!license) errors.push("manifest.license is required");
  const homepage = httpsUrl(raw.homepage, "manifest.homepage", errors);
  const repository = httpsUrl(raw.repository, "manifest.repository", errors);
  const trust = PLUGIN_TRUST_LEVELS.includes(raw.trust as PluginTrust) ? (raw.trust as PluginTrust) : null;
  if (!trust) errors.push(`manifest.trust must be one of ${PLUGIN_TRUST_LEVELS.join(", ")}`);
  if (raw.defaultInstalled !== undefined && typeof raw.defaultInstalled !== "boolean") errors.push("manifest.defaultInstalled must be true or false");
  if (raw.defaultInstalled === true && !(id.startsWith("osler.") && trust === "first-party")) errors.push("manifest.defaultInstalled is reserved for official osler.* plugins");

  const permissions: PluginPermission[] = [];
  if (!Array.isArray(raw.permissions)) {
    errors.push("manifest.permissions must be an array");
  } else {
    for (const permission of raw.permissions) {
      if (!PLUGIN_PERMISSIONS.includes(permission as PluginPermission)) {
        errors.push(`unknown permission: ${String(permission)}`);
      } else if (!options.allowDeclaredOnly && DECLARED_ONLY_PERMISSIONS.includes(permission as PluginPermission)) {
        errors.push(`permission ${String(permission)} is declared-only and cannot be requested yet`);
      } else if (!permissions.includes(permission as PluginPermission)) {
        permissions.push(permission as PluginPermission);
      }
    }
  }

  const networkDomains: string[] = [];
  if (raw.networkDomains !== undefined) {
    if (!Array.isArray(raw.networkDomains) || raw.networkDomains.length > 20) {
      errors.push("manifest.networkDomains must be an array of at most 20 domains");
    } else {
      for (const domain of raw.networkDomains) {
        const clean = typeof domain === "string" ? domain.trim().toLowerCase() : "";
        if (!isDeclarableDomain(clean) && !isOfficialNotionWildcard(clean, id, trust)) {
          errors.push(`invalid network domain: ${String(domain)} (declare a specific registrable domain, not a public suffix or shared-hosting platform)`);
        } else if (!networkDomains.includes(clean)) networkDomains.push(clean);
      }
    }
  }
  if (networkDomains.length && !permissions.includes("network.declared")) {
    errors.push("manifest.networkDomains requires the network.declared permission");
  }

  const offlineRaw = isRecord(raw.offline) ? raw.offline : {};
  const offlineMode = ["online-only", "cache", "queue", "crdt"].includes(String(offlineRaw.mode))
    ? (offlineRaw.mode as PluginManifest["offline"]["mode"])
    : null;
  if (!offlineMode) errors.push("manifest.offline.mode must be online-only, cache, queue or crdt");

  const storageQuotaBytes = boundedInt(raw.storageQuotaBytes, 256 * 1024, 0, 1024 * 1024);
  if (raw.storageQuotaBytes !== undefined && storageQuotaBytes !== raw.storageQuotaBytes) {
    errors.push("manifest.storageQuotaBytes must be a whole number between 0 and 1048576");
  }

  const contributesRaw = isRecord(raw.contributes) ? raw.contributes : {};
  const actions: PluginAction[] = [];
  if (contributesRaw.actions !== undefined) {
    if (!Array.isArray(contributesRaw.actions) || contributesRaw.actions.length > 50) {
      errors.push("contributes.actions must be an array of at most 50 actions");
    } else {
      contributesRaw.actions.forEach((entry, i) => {
        if (!isRecord(entry)) { errors.push(`contributes.actions[${i}] must be an object`); return; }
        const actionId = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!PLUGIN_ID_RE.test(actionId)) errors.push(`contributes.actions[${i}].id is invalid`);
        const slot = PLUGIN_SLOTS.includes(entry.slot as PluginSlot) ? (entry.slot as PluginSlot) : null;
        if (!slot) errors.push(`contributes.actions[${i}].slot is unknown`);
        const kind = ["page", "link", "webhook", "anki-export", "widget", "progress"].includes(String(entry.kind))
          ? (entry.kind as PluginAction["kind"])
          : null;
        if (!kind) errors.push(`contributes.actions[${i}].kind is unknown`);
        let target: string | undefined;
        if (kind === "link") target = httpsUrl(entry.target, `contributes.actions[${i}].target`, errors);
        else if (typeof entry.target === "string") target = entry.target.trim().slice(0, 2048);
        if (kind === "widget") {
          const hostSlots = target && Object.hasOwn(HOST_WIDGET_SLOTS, target)
            ? HOST_WIDGET_SLOTS[target as HostWidgetTarget]
            : null;
          if (!hostSlots) {
            errors.push(`contributes.actions[${i}].target must name a host widget (${Object.keys(HOST_WIDGET_SLOTS).join(", ")})`);
          } else if (!slot || !(hostSlots as readonly string[]).includes(slot)) {
            errors.push(`contributes.actions[${i}] is the ${target} host widget and must use the ${hostSlots.join(" or ")} slot`);
          }
        }
        // Host widgets are Osler UI, not a community surface: a
        // community manifest naming one would put a first-party timer
        // behind a third-party consent card. Official plugins are
        // built in and never pass through an external source.
        if (kind === "widget" && (!id.startsWith("osler.") || trust !== "first-party")) {
          errors.push(`contributes.actions[${i}] is a widget; host widgets are reserved for official osler.* plugins`);
        }
        // Kind-level consent: the permission the runtime will check must
        // be on the consent card, not merely implied by a contribution.
        if (kind === "link" && !permissions.includes("network.declared")) {
          errors.push(`contributes.actions[${i}] is a link action and requires the network.declared permission`);
        }
        if (kind === "page" && !permissions.includes("ui.page")) {
          errors.push(`contributes.actions[${i}] is a page action and requires the ui.page permission`);
        }
        if (kind === "webhook" && !permissions.includes("webhooks.send")) {
          errors.push(`contributes.actions[${i}] is a webhook action and requires the webhooks.send permission`);
        }
        if (kind === "progress" && !["flag", "unflag", "dismiss", "undismiss", "review"].includes(target ?? "")) {
          errors.push(`contributes.actions[${i}].target must be flag, unflag, dismiss, undismiss or review for kind progress`);
        }
        if ((kind === "page" || kind === "webhook") && !target) {
          errors.push(`contributes.actions[${i}].target is required for kind ${kind}`);
        }
        if (kind === "link" && target) {
          const host = new URL(target).hostname.toLowerCase();
          if (!networkDomains.some((domain) => hostMatchesDeclaredDomain(host, domain))) {
            errors.push(`contributes.actions[${i}].target host ${host} is not a declared network domain`);
          }
        }
        actions.push({
          id: actionId,
          slot: slot ?? "question.actions",
          label: localized(entry.label, `contributes.actions[${i}].label`, errors),
          description: optionalLocalized(entry.description, `contributes.actions[${i}].description`, errors),
          kind: kind ?? "page",
          target,
          destructive: entry.destructive === true,
        });
      });
    }
  }

  const pages: PluginPage[] = [];
  if (contributesRaw.pages !== undefined) {
    if (!Array.isArray(contributesRaw.pages) || contributesRaw.pages.length > 20) {
      errors.push("contributes.pages must be an array of at most 20 pages");
    } else {
      contributesRaw.pages.forEach((entry, i) => {
        if (!isRecord(entry)) { errors.push(`contributes.pages[${i}] must be an object`); return; }
        const pageId = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!PLUGIN_ID_RE.test(pageId)) errors.push(`contributes.pages[${i}].id is invalid`);
        const path = typeof entry.path === "string" ? entry.path.trim() : "";
        if (!/^[a-z0-9][a-z0-9/_-]{0,127}$/.test(path)) errors.push(`contributes.pages[${i}].path is invalid`);
        const blocks: PluginPageBlock[] = [];
        if (!Array.isArray(entry.blocks) || entry.blocks.length > 50) {
          errors.push(`contributes.pages[${i}].blocks must be an array of at most 50 blocks`);
        } else {
          entry.blocks.forEach((block, j) => {
            if (!isRecord(block) || !["text", "link", "list"].includes(String(block.type))) {
              errors.push(`contributes.pages[${i}].blocks[${j}].type is unknown`);
              return;
            }
            const href = httpsUrl(block.href, `contributes.pages[${i}].blocks[${j}].href`, errors);
            if (href) {
              const host = new URL(href).hostname.toLowerCase();
              if (!networkDomains.some((domain) => hostMatchesDeclaredDomain(host, domain))) {
                errors.push(`contributes.pages[${i}].blocks[${j}].href host ${host} is not a declared network domain`);
              }
            }
            blocks.push({
              type: block.type as PluginPageBlock["type"],
              title: optionalLocalized(block.title, `contributes.pages[${i}].blocks[${j}].title`, errors),
              body: optionalLocalized(block.body, `contributes.pages[${i}].blocks[${j}].body`, errors),
              href,
              items: Array.isArray(block.items)
                ? block.items.slice(0, 50).map((item, k) => localized(item, `contributes.pages[${i}].blocks[${j}].items[${k}]`, errors))
                : undefined,
            });
          });
        }
        if (entry.navigation !== undefined && typeof entry.navigation !== "boolean") {
          errors.push(`contributes.pages[${i}].navigation must be true or false`);
        }
        pages.push({
          id: pageId,
          path,
          navigation: entry.navigation === true,
          label: localized(entry.label, `contributes.pages[${i}].label`, errors),
          description: optionalLocalized(entry.description, `contributes.pages[${i}].description`, errors),
          blocks,
        });
      });
    }
  }
  if (new Set(actions.map((a) => a.id)).size !== actions.length) errors.push("contributes.actions must not repeat an id");
  if (new Set(pages.map((pg) => pg.id)).size !== pages.length) errors.push("contributes.pages must not repeat an id");
  if (new Set(pages.map((pg) => pg.path)).size !== pages.length) errors.push("contributes.pages must not repeat a path");
  for (const action of actions) {
    if (action.kind === "page" && action.target && !pages.some((page) => page.id === action.target)) {
      errors.push(`action ${action.id} targets unknown page ${action.target}`);
    }
  }

  const settings: PluginSettingField[] = [];
  if (contributesRaw.settings !== undefined) {
    if (!Array.isArray(contributesRaw.settings) || contributesRaw.settings.length > 50) {
      errors.push("contributes.settings must be an array of at most 50 fields");
    } else {
      contributesRaw.settings.forEach((entry, i) => {
        if (!isRecord(entry)) { errors.push(`contributes.settings[${i}] must be an object`); return; }
        const key = typeof entry.key === "string" ? entry.key.trim() : "";
        if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/.test(key)) errors.push(`contributes.settings[${i}].key is invalid`);
        const type = ["text", "number", "boolean", "select", "secret"].includes(String(entry.type))
          ? (entry.type as PluginSettingField["type"])
          : null;
        if (!type) errors.push(`contributes.settings[${i}].type is unknown`);
        // Credential-phishing guard: a plugin setting must never ask for
        // the student's Osler password, a one-time code, or payment/ID
        // credentials. Labels/descriptions in either language.
        const labelText = stripInvisibleText(`${isRecord(entry.label) ? `${entry.label.en ?? ""} ${entry.label.ar ?? ""}` : ""} ${isRecord(entry.description) ? `${entry.description.en ?? ""} ${entry.description.ar ?? ""}` : ""}`).toLowerCase();
        if (/password|passcode|one[- ]?time (code|password)|verification code|\botp\b|credit card|debit card|\bcvv\b|bank account|social security|\bssn\b|national id|كلمة المرور|رمز التحقق|بطاقة ائتمان|حساب بنكي|الرقم القومي/.test(labelText)) {
          errors.push(`contributes.settings[${i}] must not ask for passwords, one-time codes, or payment/ID credentials`);
        }
        if (type === "secret" && entry.default !== undefined) {
          errors.push(`contributes.settings[${i}] is a secret field and must not carry a default`);
        }
        // The default must be the field's own type: a boolean default on
        // a text field (or a string on a number field) renders and saves
        // through paths that assume the declared type.
        if (entry.default !== undefined && type) {
          const defaultOk = type === "number"
            ? typeof entry.default === "number" && Number.isFinite(entry.default)
            : type === "boolean"
              ? typeof entry.default === "boolean"
              : typeof entry.default === "string" && entry.default.length <= 4096;
          if (!defaultOk) errors.push(`contributes.settings[${i}].default must be a ${type === "number" ? "finite number" : type === "boolean" ? "boolean" : "string of at most 4096 chars"}`);
        }
        if (entry.options !== undefined && type !== "select") {
          errors.push(`contributes.settings[${i}] options are only for select settings`);
        }
        if (type === "select") {
          const opts = Array.isArray(entry.options) ? entry.options : [];
          // Judge the values as stored (truncated to 200 chars): two
          // options differing only past the cut, or a default matching
          // only pre-truncation, would collapse into one stored value.
          const values = opts.map((o) => (isRecord(o) && typeof o.value === "string"
            ? stripInvisibleText(o.value).slice(0, 200) : ""));
          if (!opts.length || opts.length > 50 || values.some((v) => !v)
            || new Set(values).size !== values.length) {
            errors.push(`contributes.settings[${i}] select options must be 1-50 non-empty unique values`);
          }
          if (entry.default !== undefined
            && (typeof entry.default !== "string" || !values.includes(entry.default))) {
            errors.push(`contributes.settings[${i}].default must be one of its options`);
          }
        }

        const hasRange = entry.min !== undefined || entry.max !== undefined || entry.step !== undefined;
        if (hasRange && type !== "number") {
          errors.push(`contributes.settings[${i}] range (min/max/step) is only number settings`);
        }
        const rangeNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
        const min = rangeNum(entry.min);
        const max = rangeNum(entry.max);
        const step = rangeNum(entry.step);
        if (entry.min !== undefined && min === undefined) errors.push(`contributes.settings[${i}].min must be a finite number`);
        if (entry.max !== undefined && max === undefined) errors.push(`contributes.settings[${i}].max must be a finite number`);
        if (entry.step !== undefined && (step === undefined || step <= 0)) errors.push(`contributes.settings[${i}].step must be positive`);
        if (min !== undefined && max !== undefined && min > max) errors.push(`contributes.settings[${i}].min must not exceed max`);
        if (type === "number" && typeof entry.default === "number" &&
            ((min !== undefined && entry.default < min) || (max !== undefined && entry.default > max))) {
          errors.push(`contributes.settings[${i}].default must be within min/max`);
        }
        if (type === "number" && typeof entry.default === "number" &&
            step !== undefined && step > 0 && !stepAligned(entry.default, min, step)) {
          errors.push(`contributes.settings[${i}].default must align to step`);
        }
        settings.push({
          key,
          type: type ?? "text",
          label: localized(entry.label, `contributes.settings[${i}].label`, errors),
          description: optionalLocalized(entry.description, `contributes.settings[${i}].description`, errors),
          default: ["string", "number", "boolean"].includes(typeof entry.default)
            ? (entry.default as string | number | boolean)
            : undefined,
          options: Array.isArray(entry.options)
            ? entry.options.slice(0, 50).filter(isRecord).map((option, j) => ({
                value: stripInvisibleText(String(option.value ?? "")).slice(0, 200),
                label: localized(option.label, `contributes.settings[${i}].options[${j}].label`, errors),
              }))
            : undefined,
          min, max, step,
        });
      });
    }
  }

  const searchItems: PluginSearchItem[] = [];
  if (contributesRaw.searchItems !== undefined) {
    if (!Array.isArray(contributesRaw.searchItems) || contributesRaw.searchItems.length > 10) {
      errors.push("contributes.searchItems must be an array of at most 10 items");
    } else {
      contributesRaw.searchItems.forEach((entry, i) => {
        if (!isRecord(entry)) { errors.push(`contributes.searchItems[${i}] must be an object`); return; }
        const itemId = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!PLUGIN_ID_RE.test(itemId)) errors.push(`contributes.searchItems[${i}].id is invalid`);
        const actionId = typeof entry.actionId === "string" ? entry.actionId.trim() : "";
        if (!actionId) errors.push(`contributes.searchItems[${i}].actionId is required`);
        let keywords: PluginSearchItem["keywords"];
        if (entry.keywords !== undefined) {
          if (!isRecord(entry.keywords)) {
            errors.push(`contributes.searchItems[${i}].keywords must be {en: [], ar: []}`);
          } else {
            keywords = { en: [], ar: [] };
            for (const lang of ["en", "ar"] as const) {
              const list = entry.keywords[lang];
              if (list === undefined) continue;
              if (!Array.isArray(list) || list.length > 10
                || list.some((k) => typeof k !== "string" || !stripInvisibleText(k).trim()
                  || stripInvisibleText(k).trim().length > 64)) {
                errors.push(`contributes.searchItems[${i}].keywords.${lang} must be at most 10 short strings`);
              } else {
                keywords[lang] = list.map((k) => stripInvisibleText(k as string).trim());
              }
            }
          }
        }
        searchItems.push({
          id: itemId,
          label: localized(entry.label, `contributes.searchItems[${i}].label`, errors),
          description: optionalLocalized(entry.description, `contributes.searchItems[${i}].description`, errors),
          keywords, actionId,
        });
      });
    }
  }
  if (new Set(searchItems.map((item) => item.id)).size !== searchItems.length) {
    errors.push("contributes.searchItems must not repeat an id");
  }

  const dashboardCards: PluginDashboardCard[] = [];
  if (contributesRaw.dashboardCards !== undefined) {
    if (!Array.isArray(contributesRaw.dashboardCards) || contributesRaw.dashboardCards.length > 1) {
      errors.push("contributes.dashboardCards must be an array of at most 1 card");
    } else {
      contributesRaw.dashboardCards.forEach((entry, i) => {
        if (!isRecord(entry)) { errors.push(`contributes.dashboardCards[${i}] must be an object`); return; }
        const cardId = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!PLUGIN_ID_RE.test(cardId)) errors.push(`contributes.dashboardCards[${i}].id is invalid`);
        const actionId = typeof entry.actionId === "string" && entry.actionId.trim()
          ? entry.actionId.trim() : undefined;
        if (entry.actionId !== undefined && !actionId) {
          errors.push(`contributes.dashboardCards[${i}].actionId is invalid`);
        }
        let items: LocalizedText[] | undefined;
        if (entry.items !== undefined) {
          if (!Array.isArray(entry.items) || entry.items.length > 10) {
            errors.push(`contributes.dashboardCards[${i}].items must be an array of at most 10 entries`);
          } else {
            items = entry.items.map((item, j) =>
              localized(item, `contributes.dashboardCards[${i}].items[${j}]`, errors));
          }
        }
        if (entry.source !== undefined && entry.source !== "progress-summary") {
          errors.push(`contributes.dashboardCards[${i}].source is unknown`);
        }
        dashboardCards.push({
          id: cardId,
          source: entry.source === "progress-summary" ? "progress-summary" : undefined,
          title: localized(entry.title, `contributes.dashboardCards[${i}].title`, errors),
          body: optionalLocalized(entry.body, `contributes.dashboardCards[${i}].body`, errors),
          items, actionId,
        });
      });
    }
  }
  if (new Set(dashboardCards.map((card) => card.id)).size !== dashboardCards.length) {
    errors.push("contributes.dashboardCards must not repeat an id");
  }

  const quizThemes: PluginQuizTheme[] = [];
  if (contributesRaw.quizThemes !== undefined) {
    if (!Array.isArray(contributesRaw.quizThemes) || contributesRaw.quizThemes.length > 5) {
      errors.push("contributes.quizThemes must be an array of at most 5 themes");
    } else {
      // OKLCH -> relative luminance (Ottosson matrices) for contrast.
      const luminance = (t: OklchToken) => {
        const hr = (t.h * Math.PI) / 180;
        const a = t.c * Math.cos(hr);
        const b = t.c * Math.sin(hr);
        const l_ = t.l + 0.3963377774 * a + 0.2158037573 * b;
        const m_ = t.l - 0.1055613458 * a - 0.0638541728 * b;
        const s_ = t.l - 0.0894841775 * a - 1.291485548 * b;
        const [lc, mc, sc] = [l_ ** 3, m_ ** 3, s_ ** 3];
        const r = 4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc;
        const g = -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc;
        const bl = -0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc;
        const clamp = (v: number) => Math.min(1, Math.max(0, v));
        return 0.2126 * clamp(r) + 0.7152 * clamp(g) + 0.0722 * clamp(bl);
      };
      const contrast = (a: OklchToken, b: OklchToken) => {
        const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
        return (hi + 0.05) / (lo + 0.05);
      };
      contributesRaw.quizThemes.forEach((entry, i) => {
        if (!isRecord(entry)) { errors.push(`contributes.quizThemes[${i}] must be an object`); return; }
        const themeId = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!PLUGIN_ID_RE.test(themeId)) errors.push(`contributes.quizThemes[${i}].id is invalid`);
        const base = entry.base === "urworld" ? "urworld" : entry.base === "osler" || entry.base === undefined ? "osler" : null;
        if (!base) errors.push(`contributes.quizThemes[${i}].base must be osler or urworld`);
        const tokens: PluginQuizTheme["tokens"] = {};
        const TOKEN_KEYS = ["background", "surface", "text", "mutedText", "accent", "border", "correct", "incorrect"] as const;
        if (entry.tokens !== undefined && !isRecord(entry.tokens)) {
          errors.push(`contributes.quizThemes[${i}].tokens must be an object`);
        } else if (isRecord(entry.tokens)) {
          for (const key of Object.keys(entry.tokens)) {
            if (!(TOKEN_KEYS as readonly string[]).includes(key)) {
              errors.push(`contributes.quizThemes[${i}].tokens.${key} is unknown`);
            }
          }
          for (const key of TOKEN_KEYS) {
            const value = entry.tokens[key];
            if (value === undefined) continue;
            if (!isRecord(value)
              || typeof value.l !== "number" || !(value.l >= 0 && value.l <= 1)
              || typeof value.c !== "number" || !(value.c >= 0 && value.c <= 0.4)
              || typeof value.h !== "number" || !(value.h >= 0 && value.h <= 360)) {
              errors.push(`contributes.quizThemes[${i}].tokens.${key} must be numeric oklch {l:0-1, c:0-0.4, h:0-360}`);
            } else {
              tokens[key] = { l: value.l, c: value.c, h: value.h };
            }
          }
        }
        if (tokens.text && tokens.background && contrast(tokens.text, tokens.background) < 4.5) {
          errors.push(`contributes.quizThemes[${i}] text/background contrast must be at least 4.5:1`);
        }
        if (tokens.text && tokens.surface && contrast(tokens.text, tokens.surface) < 4.5) {
          errors.push(`contributes.quizThemes[${i}] text/surface contrast must be at least 4.5:1`);
        }
        if (tokens.accent && tokens.background && contrast(tokens.accent, tokens.background) < 3) {
          errors.push(`contributes.quizThemes[${i}] accent/background contrast must be at least 3:1`);
        }
        // Partial themes inherit the host's other tokens, and the host
        // runs in both modes (light background oklch(0.99 …), dark
        // oklch(0.14 …) in globals.css). A lone text or background
        // token is illegible in one mode no matter its value, so the
        // pair must be declared together; surface paints card text
        // (the text token), and muted text needs a declared backdrop.
        const DEFAULT_BACKGROUNDS: OklchToken[] = [
          { l: 0.99, c: 0.005, h: 240 }, { l: 0.14, c: 0.018, h: 260 },
        ];
        if (!!tokens.text !== !!tokens.background) {
          errors.push(`contributes.quizThemes[${i}] must declare text and background together (a lone token is illegible in one host mode)`);
        }
        if (tokens.surface && !tokens.text) {
          errors.push(`contributes.quizThemes[${i}] surface requires text (card text inherits the text token)`);
        }
        if (tokens.mutedText && !tokens.background && !tokens.surface) {
          errors.push(`contributes.quizThemes[${i}] mutedText requires a declared background or surface`);
        }
        if (tokens.mutedText && tokens.background && contrast(tokens.mutedText, tokens.background) < 4.5) {
          errors.push(`contributes.quizThemes[${i}] mutedText/background contrast must be at least 4.5:1`);
        }
        if (tokens.mutedText && tokens.surface && contrast(tokens.mutedText, tokens.surface) < 4.5) {
          errors.push(`contributes.quizThemes[${i}] mutedText/surface contrast must be at least 4.5:1`);
        }
        // Tokens judged against whichever backdrop they will actually
        // sit on: the declared background, or both host defaults.
        const backdrops = tokens.background ? [tokens.background] : DEFAULT_BACKGROUNDS;
        if (tokens.accent && !tokens.background
          && backdrops.some((bg) => contrast(tokens.accent!, bg) < 3)) {
          errors.push(`contributes.quizThemes[${i}] accent must contrast at least 3:1 with both host backgrounds, or declare background`);
        }
        // Accent becomes the primary fill: the host pins
        // primary-foreground to near-white oklch(0.99 0 0) beside it
        // (urworld-router themeStyle), so button/session-bar labels
        // need AA against the accent itself — a white accent on a
        // dark background passed the backdrop check and hid them.
        const PRIMARY_FOREGROUND: OklchToken = { l: 0.99, c: 0, h: 0 };
        if (tokens.accent && contrast(tokens.accent, PRIMARY_FOREGROUND) < 4.5) {
          errors.push(`contributes.quizThemes[${i}] accent/primary-foreground contrast must be at least 4.5:1`);
        }
        // Accent/correct/incorrect also paint on cards: judge them
        // against the declared surface, or both host card colours
        // (light oklch(1 0 0), dark oklch(0.19 …) in globals.css).
        const DEFAULT_SURFACES: OklchToken[] = [
          { l: 1, c: 0, h: 0 }, { l: 0.19, c: 0.022, h: 260 },
        ];
        // A declared background pins the theme's mode, so an
        // undeclared surface is the host card of that mode; with no
        // background both host cards are possible backdrops.
        const surfaces = tokens.surface ? [tokens.surface]
          : tokens.background
            ? [DEFAULT_SURFACES[tokens.background.l > 0.5 ? 0 : 1]]
            : DEFAULT_SURFACES;
        if (tokens.accent && surfaces.some((surface) => contrast(tokens.accent!, surface) < 3)) {
          errors.push(`contributes.quizThemes[${i}] accent/surface contrast must be at least 3:1`);
        }
        for (const key of ["correct", "incorrect"] as const) {
          if (tokens[key] && backdrops.some((bg) => contrast(tokens[key]!, bg) < 3)) {
            errors.push(`contributes.quizThemes[${i}] ${key} must contrast at least 3:1 with its background`);
          }
          if (tokens[key] && surfaces.some((surface) => contrast(tokens[key]!, surface) < 3)) {
            errors.push(`contributes.quizThemes[${i}] ${key}/surface contrast must be at least 3:1`);
          }
        }
        if (tokens.correct && tokens.incorrect) {
          // Correct and incorrect must be tellable apart: OKLab distance
          // between the two tokens (hue counts, not just luminance).
          const lab = (t: OklchToken) => {
            const hr = (t.h * Math.PI) / 180;
            return [t.l, t.c * Math.cos(hr), t.c * Math.sin(hr)];
          };
          const [cl, ca, cb] = lab(tokens.correct);
          const [il, ia, ib] = lab(tokens.incorrect);
          const distance = Math.hypot(cl - il, ca - ia, cb - ib);
          // 0.06 let near-identical greens/reds through at a glance;
          // correct vs incorrect is the one distinction a theme must
          // never blur, so require a clearly separated pair.
          if (distance < 0.15) {
            errors.push(`contributes.quizThemes[${i}] correct and incorrect must be distinguishable colours`);
          }
        }
        const layoutRaw = isRecord(entry.layout) ? entry.layout : {};
        const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
          const value = layoutRaw[key];
          if (value === undefined) return fallback;
          if (!allowed.includes(value as T)) {
            errors.push(`contributes.quizThemes[${i}].layout.${key} must be one of ${allowed.join(", ")}`);
            return fallback;
          }
          return value as T;
        };
        quizThemes.push({
          id: themeId,
          label: localized(entry.label, `contributes.quizThemes[${i}].label`, errors),
          description: optionalLocalized(entry.description, `contributes.quizThemes[${i}].description`, errors),
          base: base ?? "osler",
          tokens,
          layout: {
            density: pick("density", ["compact", "comfortable", "spacious"] as const, "comfortable"),
            choices: pick("choices", ["stacked", "grid"] as const, "stacked"),
            width: pick("width", ["narrow", "standard", "wide"] as const, "standard"),
            header: pick("header", ["standard", "minimal", "prominent"] as const, "standard"),
            font: pick("font", ["system", "serif", "sans", "mono"] as const, "system"),
            radius: pick("radius", ["none", "small", "medium", "large"] as const, "medium"),
          },
        });
      });
    }
  }
  if (new Set(quizThemes.map((theme) => theme.id)).size !== quizThemes.length) {
    errors.push("contributes.quizThemes must not repeat an id");
  }
  if (quizThemes.length && !permissions.includes("ui.quizTheme")) {
    errors.push("contributes.quizThemes requires the ui.quizTheme permission");
  }

  const exporters = Array.isArray(contributesRaw.exporters)
    ? [...new Set(contributesRaw.exporters.filter((e): e is string => typeof e === "string" && PLUGIN_ID_RE.test(e)))].slice(0, 20)
    : [];
  if (contributesRaw.exporters !== undefined && (!Array.isArray(contributesRaw.exporters) || exporters.length !== contributesRaw.exporters.length)) {
    errors.push("contributes.exporters must be an array of exporter ids");
  }

  const webhookEvents: PluginEvent[] = [];
  if (contributesRaw.webhookEvents !== undefined) {
    if (!Array.isArray(contributesRaw.webhookEvents)) {
      errors.push("contributes.webhookEvents must be an array");
    } else {
      for (const event of contributesRaw.webhookEvents) {
        if (!PLUGIN_EVENTS.includes(event as PluginEvent)) errors.push(`unknown webhook event: ${String(event)}`);
        else if (!options.allowDeclaredOnly && DECLARED_ONLY_EVENTS.includes(event as PluginEvent)) {
          errors.push(`webhook event ${String(event)} is declared-only and never emits yet`);
        } else if (!webhookEvents.includes(event as PluginEvent)) webhookEvents.push(event as PluginEvent);
      }
    }
  }
  if (webhookEvents.length && !permissions.includes("webhooks.send")) {
    errors.push("contributes.webhookEvents requires the webhooks.send permission");
  }
  if (new Set(actions.map((a) => a.id)).size !== actions.length) errors.push("contributes.actions must not repeat an id");
  if (actions.length && !permissions.includes("ui.action")) errors.push("contributes.actions requires the ui.action permission");
  if (pages.length && !permissions.includes("ui.page")) errors.push("contributes.pages requires the ui.page permission");
  if (settings.length && !permissions.includes("plugin.settings")) errors.push("contributes.settings requires the plugin.settings permission");
  if (searchItems.length && !permissions.includes("ui.search")) errors.push("contributes.searchItems requires the ui.search permission");
  if (dashboardCards.length && !permissions.includes("ui.dashboard")) errors.push("contributes.dashboardCards requires the ui.dashboard permission");
  if (pages.some((pg) => pg.navigation) && !permissions.includes("ui.navigation")) {
    errors.push("navigation pages require the ui.navigation permission");
  }
  if (pages.filter((pg) => pg.navigation).length > 1) {
    errors.push("contributes.pages may mark at most 1 page for navigation");
  }
  if (dashboardCards.some((card) => card.source === "progress-summary") && !permissions.includes("progress.read")) {
    errors.push("a progress-summary dashboard card requires the progress.read permission");
  }
  for (const action of actions) {
    if (action.kind === "progress" && !permissions.includes("progress.write")) {
      errors.push(`action ${action.id} writes progress and requires the progress.write permission`);
    }
  }
  if (actions.filter((a) => a.slot === "context.menu").length > 3) {
    errors.push("contributes.actions may place at most 3 actions in the context menu");
  }
  if (actions.some((a) => a.slot === "context.menu") && !permissions.includes("ui.contextMenu")) {
    errors.push("context.menu actions require the ui.contextMenu permission");
  }
  for (const action of actions) {
    if (action.slot === "context.menu" && !["page", "link", "webhook", "progress", "widget"].includes(action.kind)) {
      errors.push(`action ${action.id} is in the context menu; only page, link, webhook, progress and host-widget actions can run there`);
    }
  }
  // Contextual action surfaces (question/flashcard/article/command
  // palette/notes editor): each slot needs its own consented permission on the card
  // before the host may render or run it, capped like the context
  // menu. A stored manifest from before these surfaces went live may
  // name a slot without the permission (allowDeclaredOnly read path):
  // it stays valid, but the action is neither advertised nor
  // executable until an update adds the permission and the student
  // re-consents. Two kinds are exempt: the export kind (the dedicated
    // official export door, rendered by its own host button, never by
    // the generic action menu) and the host-widget kind (first-party
    // only, e.g. the drawing pages in notes.actions — existing installs
    // must not park for a permission their widget never needed).
  for (const surface of Object.values(PLUGIN_ACTION_SURFACES)) {
    const inSlot = actions.filter((a) => a.slot === surface.slot);
    if (inSlot.length > MAX_ACTIONS_PER_CONTEXTUAL_SLOT) {
      errors.push(`contributes.actions may place at most ${MAX_ACTIONS_PER_CONTEXTUAL_SLOT} actions in ${surface.slot}`);
    }
    if (!options.allowDeclaredOnly
      && inSlot.some((a) => a.kind !== EXPORT_ACTION_KIND && a.kind !== "widget")
      && !permissions.includes(surface.permission)) {
      errors.push(`${surface.slot} actions require the ${surface.permission} permission`);
    }
    for (const action of inSlot) {
      if (action.kind === "progress" && surface.slot !== "question.actions") {
        errors.push(`action ${action.id} writes progress; progress actions run only from question.actions (or the context menu), where a question is in context`);
      }
      if (action.kind === EXPORT_ACTION_KIND && surface.slot !== "question.actions" && surface.slot !== "flashcard.actions") {
        errors.push(`action ${action.id} is an export action; it belongs in question.actions or flashcard.actions`);
      }
    }
  }
  // Search/dashboard entries run a declared action through the host, so the
  // target must exist and be a kind every surface can run identically.
  const surfaceAction = (where: string, actionId: string) => {
    const target = actions.find((a) => a.id === actionId);
    if (!target) errors.push(`${where} references unknown action ${actionId}`);
    else if (!["page", "link", "webhook", "progress"].includes(target.kind)) {
      errors.push(`${where} action ${actionId} must be a page, link, webhook or progress action`);
    }
  };
  for (const item of searchItems) surfaceAction(`search item ${item.id}`, item.actionId);
  for (const card of dashboardCards) if (card.actionId) surfaceAction(`dashboard card ${card.id}`, card.actionId);
  if (exporters.includes("anki") && !permissions.includes("export.anki")) errors.push("the anki exporter requires the export.anki permission");
  for (const exporter of exporters) {
    if (exporter !== "anki") errors.push(`unknown exporter: ${exporter} (only "anki" exists)`);
  }
  if (new Set(settings.map((f) => f.key)).size !== settings.length) errors.push("contributes.settings must not repeat a key");
  for (const action of actions) {
    if (action.kind === "webhook" && action.target && !webhookEvents.includes(action.target as PluginEvent)) {
      errors.push(`action ${action.id} targets webhook event ${action.target} that contributes.webhookEvents does not declare`);
    }
    if (action.kind === "anki-export" && !permissions.includes("export.anki")) {
      errors.push(`action ${action.id} is an anki-export action and requires the export.anki permission`);
    }
  }

  if (errors.length) return { ok: false, errors: [...new Set(errors)].slice(0, 50) };
  return {
    ok: true,
    manifest: {
      id, version, apiVersion: PLUGIN_API_VERSION, name, description, author, license,
      homepage, repository, trust: trust!, defaultInstalled: raw.defaultInstalled === true, permissions, networkDomains,
      offline: { mode: offlineMode! }, storageQuotaBytes,
      contributes: { actions, pages, exporters, settings, webhookEvents, searchItems, dashboardCards, quizThemes },
    },
  };
}

/** Permissions a new manifest asks for that the installed one did not. */
export function permissionDiff(before: readonly string[], after: readonly string[]): string[] {
  const held = new Set(before);
  return after.filter((permission) => !held.has(permission));
}

export function comparePluginVersions(a: string, b: string): number {
  // Semver precedence: build metadata is ignored, a prerelease ranks below
  // the release, and prerelease identifiers compare dot by dot — numeric
  // identifiers numerically (beta.11 > beta.2, not lexically) and below
  // alphanumeric ones; a shorter identifier list ranks lower when it is a
  // prefix of the longer one. Lexical comparison here would misread a
  // prerelease downgrade as an upgrade and let it auto-apply.
  const parse = (v: string) => {
    const withoutBuild = v.split("+")[0];
    const dash = withoutBuild.indexOf("-");
    const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
    const pre = dash === -1 ? "" : withoutBuild.slice(dash + 1);
    return {
      nums: core.split(".").map((n) => Number(n) || 0),
      pre: pre ? pre.split(".") : [],
    };
  };
  const pa = parse(a); const pb = parse(b);
  for (let i = 0; i < 3; i += 1) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
  if (!pa.pre.length || !pb.pre.length) {
    if (pa.pre.length === pb.pre.length) return 0;
    return pa.pre.length ? -1 : 1;
  }
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    const x = pa.pre[i]; const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x); const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const xn = x.replace(/^0+/, "") || "0"; const yn = y.replace(/^0+/, "") || "0";
      if (xn.length !== yn.length) return xn.length < yn.length ? -1 : 1;
      return xn < yn ? -1 : 1;
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Security-relevant differences between the consented manifest and a
 * candidate update. Any non-empty result parks the update for explicit
 * student approval; only a version bump with none of these may auto-apply.
 * Description-only edits are the deliberate auto-apply case.
 */
export function pluginUpdateReasons(
  before: PluginManifest,
  after: PluginManifest,
  beforeHash?: string,
  afterHash?: string,
): string[] {
  const reasons: string[] = [];
  const cmp = comparePluginVersions(after.version, before.version);
  if (cmp < 0) reasons.push("downgrade");
  if (cmp === 0 && beforeHash && afterHash && beforeHash !== afterHash) reasons.push("same_version_changed");
  if (permissionDiff(before.permissions, after.permissions).length) reasons.push("added_permissions");
  if (permissionDiff(after.permissions, before.permissions).length) reasons.push("removed_permissions");
  if (stable([...before.networkDomains].sort()) !== stable([...after.networkDomains].sort())) reasons.push("network_domains");
  if (stable(before.contributes.webhookEvents) !== stable(after.contributes.webhookEvents)) reasons.push("webhook_events");
  if (stable(before.contributes.actions) !== stable(after.contributes.actions)) reasons.push("actions");
  if (stable(before.contributes.pages) !== stable(after.contributes.pages)) reasons.push("pages");
  if (stable(before.contributes.settings) !== stable(after.contributes.settings)) reasons.push("settings");
  if (stable(before.contributes.exporters) !== stable(after.contributes.exporters)) reasons.push("exporters");
  if (stable(before.contributes.searchItems ?? []) !== stable(after.contributes.searchItems ?? [])) reasons.push("search_items");
  if (stable(before.contributes.dashboardCards ?? []) !== stable(after.contributes.dashboardCards ?? [])) reasons.push("dashboard_cards");
  if (stable(before.contributes.quizThemes ?? []) !== stable(after.contributes.quizThemes ?? [])) reasons.push("quiz_themes");
  if (before.author !== after.author) reasons.push("author");
  if (before.license !== after.license) reasons.push("license");
  if ((before.homepage ?? "") !== (after.homepage ?? "")) reasons.push("homepage");
  if ((before.repository ?? "") !== (after.repository ?? "")) reasons.push("repository");
  if (stable(before.name) !== stable(after.name)) reasons.push("name");
  // The description is consent text (it carries disclosures like
  // local-only/shared-device storage): a description-only update must
  // park for review, never auto-apply under the old wording.
  if (stable(before.description) !== stable(after.description)) reasons.push("description");
  if (!!before.defaultInstalled !== !!after.defaultInstalled) reasons.push("default_installed");
  if (before.apiVersion !== after.apiVersion) reasons.push("api_version");
  if (before.trust !== after.trust) reasons.push("trust");
  if (before.offline.mode !== after.offline.mode) reasons.push("offline_mode");
  if (before.storageQuotaBytes !== after.storageQuotaBytes) reasons.push("storage_quota");
  return reasons;
}

/** True for a GitHub raw URL — the only external source host in the MVP. */
export function isGithubRawUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:"
      && url.hostname === "raw.githubusercontent.com"
      && !url.username && !url.password
      && url.pathname.split("/").filter(Boolean).length >= 4;
  } catch {
    return false;
  }
}

export interface PluginSourceIndexEntry {
  id: string;
  version: string;
  manifestUrl: string;
  sha256: string;
}

export function validateSourceIndex(raw: unknown): { ok: true; entries: PluginSourceIndexEntry[] } | { ok: false; errors: string[] } {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.plugins)) {
    return { ok: false, errors: ["source index must be { version: 1, plugins: [...] }"] };
  }
  if (raw.plugins.length > 200) return { ok: false, errors: ["source index lists too many plugins (max 200)"] };
  const errors: string[] = [];
  const entries: PluginSourceIndexEntry[] = [];
  raw.plugins.forEach((entry, i) => {
    if (!isRecord(entry)) { errors.push(`plugins[${i}] must be an object`); return; }
    const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
    const version = typeof entry.version === "string" ? entry.version.trim() : "";
    const manifestUrl = typeof entry.manifestUrl === "string" ? entry.manifestUrl.trim() : "";
    const sha256 = typeof entry.sha256 === "string" ? entry.sha256.trim().toLowerCase() : "";
    if (!PLUGIN_ID_RE.test(id)) errors.push(`plugins[${i}].id is invalid`);
    if (id.startsWith("osler.")) errors.push(`plugins[${i}].id uses the reserved osler. namespace`);
    if (!VERSION_RE.test(version)) errors.push(`plugins[${i}].version must be semver`);
    if (!isGithubRawUrl(manifestUrl)) errors.push(`plugins[${i}].manifestUrl must be a GitHub raw URL`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) errors.push(`plugins[${i}].sha256 must be a SHA-256 hex digest`);
    entries.push({ id, version, manifestUrl, sha256 });
  });
  const ids = entries.map((entry) => entry.id);
  if (new Set(ids).size !== ids.length) errors.push("source index lists a plugin id twice");
  return errors.length ? { ok: false, errors } : { ok: true, entries };
}

/* ── Official (first-party) plugins ──────────────────────────────────────── */

/**
 * The manifests are the single source of truth and live with each plugin
 * in the top-level `plugins/<name>/manifest.json` — the exact same file
 * shape a community plugin ships in its drag-and-drop ZIP. Edit the JSON
 * there; the Worker bundle picks it up automatically. Order is the
 * catalog order. `scripts/test-plugins-folder.mjs` guards that these
 * match the folders on disk (and that webhooks lists every PLUGIN_EVENTS
 * entry).
 */
const OFFICIAL_MANIFESTS_RAW = [
  ankiManifest,
  webhooksManifest,
  pomodoroManifest,
  excalidrawManifest,
  calculatorManifest,
  urworldManifest,
  studyTrackerManifest,
  notionLibraryManifest,
  googleTranslateManifest,
  voiceDictationManifest,
  spotlightManifest,
  upsilonManifest,
  myContentManifest,
] as unknown as PluginManifest[];

/**
 * Official manifests pass the same validator as community ones,
 * checked once at module load and cached in this list: a manifest that
 * fails its own validator is excluded from the catalog rather than
 * installed on trust. The raw objects are kept (not the normalized
 * copies) so manifest hashes — and therefore update detection for
 * existing installs — do not churn when validation learns a default.
 */
export const OFFICIAL_PLUGINS: PluginManifest[] = OFFICIAL_MANIFESTS_RAW.filter((manifest) => {
  const verdict = validatePluginManifest(manifest);
  return verdict.ok
    && manifest.id.startsWith("osler.")
    && manifest.trust === "first-party";
});
