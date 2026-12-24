/**
 * Osler i18n — UI translation + RTL helpers.
 *
 * This is the single public import surface for i18n. Existing imports from
 * `@/lib/osler/i18n` continue to work unchanged.
 *
 * Languages live in their own files:
 *   - `./languages.ts`  → metadata (LANGUAGES, UiLang, UI_LANGS, storage keys, dir helpers)
 *   - `./en.ts`         → English dictionary
 *   - `./ar.ts`         → Arabic dictionary
 *   - `./en-admin.ts` / `./ar-admin.ts` → the admin.* namespace, merged into
 *     the active table only on admin surfaces via `ensureAdminStrings`
 *
 * To add a new language (e.g. `es`):
 *   1. Create `./es.ts` exporting `export const es = { ... } as const;`
 *      (mirror the keys in `en.ts`).
 *   2. Add `es` to `LANGUAGES` in `./languages.ts`.
 *   3. Register it in `ensureUiLang` below — new dictionaries are loaded on
 *      demand, never statically imported.
 *   4. Update the `LANG_INIT_SCRIPT` switch in this file if you want the
 *      pre-hydration script to honor it (one-line addition).
 *
 * Design choices preserved from the original i18n.ts:
 *  - The UI language and the *content* language are decoupled. A user can
 *    pick Arabic UI to navigate the chrome in Arabic while still reading
 *    English articles and quizzes; conversely an English UI user can open
 *    an Arabic content pack and the article/quiz will render RTL inside an
 *    English shell.
 *  - Each content pack (quiz / article / flashcard / OSCE) declares its own
 *    `lang` on its manifest node and/or its `ContentMeta`. The renderer is
 *    responsible for wrapping the content body in a `dir`/`lang` container.
 *  - The dictionary is a flat key→record map so missing keys fall back to
 *    English without crashing.
 */

import { readLocal, writeLocal } from "@/lib/osler/local";
import { getConfig } from "@/lib/osler/config";
import { en } from "./en";
// Non-default dictionaries are NOT statically imported. `ensureUiLang` loads
// them on demand, so a session never executes a dictionary it isn't reading.
// import { es } from "./es";

import {
  type UiLang,
  type LangMeta,
  type ContentLangFilter,
  LANGUAGES,
  UI_LANGS,
  DEFAULT_UI_LANG,
  UI_LANG_STORAGE_KEY,
  CONTENT_LANG_STORAGE_KEY,
  DEFAULT_CONTENT_LANG_FILTER,
} from "./languages";

export {
  UiLang,
  LangMeta,
  ContentLangFilter,
  LANGUAGES,
  UI_LANGS,
  DEFAULT_UI_LANG,
  UI_LANG_STORAGE_KEY,
  CONTENT_LANG_STORAGE_KEY,
  DEFAULT_CONTENT_LANG_FILTER,
};

/* ─────────────────────────── Dictionary ──────────────────────────────── */

/**
 * The combined string dictionary. Each value is a flat key→string (or
 * key→string[]) map. To add a language, import its file above (dynamically
 * inside `ensureUiLang`) and add it here — `UiLang` is derived from
 * `LANGUAGES`, so TypeScript will tell you if you forget.
 *
 * Only `en` is bundled eagerly: it is the fallback table every key is typed
 * from, and the language a default session reads. Every other dictionary
 * registers here at runtime via `ensureUiLang`, so an English session never
 * parses or executes code for a language it isn't reading.
 */
export const STRINGS = {
  en,
  // es,  // ← uncomment after creating ./es.ts
};
export type StringTable = Record<string, string | string[]>;

// The admin.* namespace is typed from its own file but NEVER statically
// imported — a type-only `typeof import(...)` costs nothing at runtime.
type AdminDict = (typeof import("./en-admin"))["enAdmin"];
// Same trick for every namespace split out of the eager dictionary.
type WalkthroughDict = (typeof import("./en-walkthrough"))["enWalkthrough"];
export type StringKey = keyof typeof en | keyof AdminDict | keyof WalkthroughDict;

/* ─────────── On-demand dictionary loading (see ensureUiLang) ─────────── */

const STRING_TABLES = STRINGS as unknown as
  & { en: StringTable }
  & Record<Exclude<UiLang, "en">, StringTable | undefined>;

/** Subscribers notified whenever a lazy table lands (language or admin). */
const TABLE_LISTENERS = new Set<() => void>();

/** Subscribe to dictionary loads; returns an unsubscribe function. */
export function onStringsLoaded(listener: () => void): () => void {
  TABLE_LISTENERS.add(listener);
  return () => TABLE_LISTENERS.delete(listener);
}

function notifyStringsLoaded(): void {
  for (const fn of TABLE_LISTENERS) fn();
}

/** Single-flight loaders keyed by language code. */
const PENDING_DICTIONARIES = new Map<Exclude<UiLang, "en">, Promise<void>>();

/** Whether the dictionary for `lang` is in memory. `en` never loads. */
export function uiLangReady(lang: UiLang): boolean {
  return lang === "en" || STRING_TABLES[lang] !== undefined;
}

/**
 * Load the dictionary for a UI language on demand. Idempotent, single-flight,
 * and a no-op for `en` (already bundled). Resolves as soon as the table is
 * registered, which `translate`/`translateList` read directly — callers
 * re-render and pick up the translations at their next render.
 */
export function ensureUiLang(lang: UiLang): Promise<void> {
  if (uiLangReady(lang)) return Promise.resolve();
  if (lang !== "ar") return Promise.reject(new Error(`no dictionary loader for "${lang}"`));
  const code = lang as Exclude<UiLang, "en">;
  let pending = PENDING_DICTIONARIES.get(code);
  if (!pending) {
    pending = import("./ar")
      .then((mod) => {
        STRING_TABLES[code] = mod.ar as unknown as StringTable;
        notifyStringsLoaded();
      })
      // A failed load (offline first launch, deploy race) must not poison the
      // single-flight slot: clear it so the next call (a setLang, a remount,
      // the online event) retries instead of re-awaiting the rejected promise
      // forever, and re-throw so the caller still learns it failed.
      .catch((err) => {
        PENDING_DICTIONARIES.delete(code);
        throw err;
      });
    PENDING_DICTIONARIES.set(code, pending);
  }
  return pending;
}

/* ────────── On-demand ADMIN namespace (see ensureAdminStrings) ────────── */

/**
 * The `admin.*` strings live in per-language companion tables split from the
 * main dictionaries — 1,747 keys that only admin surfaces ever read. Loading
 * them here, on admin mount, keeps them (roughly 40% of the base dictionary's
 * bytes and parse time) out of every student session's boot graph.
 *
 * The merge is one-way: admin keys are appended onto the active language's
 * table (and onto `en` for English sessions), so `translate` reads them with
 * zero extra lookups. Re-calling on a language change before the admin mount
 * effect re-runs is handled by single-flight per language.
 */
const PENDING_ADMIN = new Map<"en" | Exclude<UiLang, "en">, Promise<void>>();

export function adminStringsReady(lang: UiLang): boolean {
  return STRING_TABLES[lang]?.["admin.shell.brand"] !== undefined;
}

export function ensureAdminStrings(lang: UiLang): Promise<void> {
  if (adminStringsReady(lang)) return Promise.resolve();
  let pending = PENDING_ADMIN.get(lang);
  if (!pending) {
    // Chain through ensureUiLang first: for non-English languages the base
    // dictionary may still be in flight when an admin surface mounts, and the
    // admin merge must land ON it (en is always present).
    pending = ensureUiLang(lang)
      .catch(() => {})
      .then(() => Promise.all([import("./en-admin"), lang === "ar" ? import("./ar-admin") : null]))
      .then(([enAdmin, arAdmin]) => {
        const table = lang === "en" ? STRING_TABLES.en : STRING_TABLES[lang];
        if (table) {
          Object.assign(table, enAdmin.enAdmin as unknown as StringTable);
          if (arAdmin) Object.assign(table, arAdmin.arAdmin as unknown as StringTable);
        }
        notifyStringsLoaded();
      })
      // Same single-flight rule as ensureUiLang: a failed admin merge (the
      // layout effect re-runs on remount and language change) must retry
      // rather than re-await the rejected promise forever.
      .catch((err) => {
        PENDING_ADMIN.delete(lang);
        throw err;
      });
    PENDING_ADMIN.set(lang, pending);
  }
  return pending;
}

/* ────────── On-demand WALKTHROUGH namespace (see ensureWalkthroughStrings) ────────── */

/**
 * The `walkthrough.*` strings (142 keys per language) are read by one
 * component, the spotlight tour overlay, and by nothing else. Loading them
 * there keeps them out of every session's boot graph, the same arrangement the
 * admin namespace uses. The overlay renders nothing until the merge lands, so
 * a raw key can never reach the screen.
 */
const PENDING_WALKTHROUGH = new Map<"en" | Exclude<UiLang, "en">, Promise<void>>();

export function walkthroughStringsReady(lang: UiLang): boolean {
  return STRING_TABLES[lang]?.["walkthrough.skip"] !== undefined;
}

export function ensureWalkthroughStrings(lang: UiLang): Promise<void> {
  if (walkthroughStringsReady(lang)) return Promise.resolve();
  let pending = PENDING_WALKTHROUGH.get(lang);
  if (!pending) {
    // Chain through ensureUiLang first: for non-English languages the base
    // dictionary may still be in flight, and the merge must land ON it.
    pending = ensureUiLang(lang)
      .catch(() => {})
      .then(() =>
        Promise.all([import("./en-walkthrough"), lang === "ar" ? import("./ar-walkthrough") : null]),
      )
      .then(([enWalk, arWalk]) => {
        const table = lang === "en" ? STRING_TABLES.en : STRING_TABLES[lang];
        if (table) {
          // English first, then the active language over it, exactly like the
          // admin merge: an untranslated key falls back to English instead of
          // rendering its own name.
          Object.assign(table, enWalk.enWalkthrough as unknown as StringTable);
          if (arWalk) Object.assign(table, arWalk.arWalkthrough as unknown as StringTable);
        }
        notifyStringsLoaded();
      })
      // Same single-flight rule as the other loaders: a failed load (offline
      // first launch, deploy race) must retry on the next mount, not re-await
      // a rejected promise forever.
      .catch((err) => {
        PENDING_WALKTHROUGH.delete(lang);
        throw err;
      });
    PENDING_WALKTHROUGH.set(lang, pending);
  }
  return pending;
}

/** BCP-47 tag for Arabic dates and times. The `-u-nu-latn` extension pins the
 *  Latin numbering system, so an Arabic date reads 14/11/2026 like every
 *  counter, timer and score in the UI - and like the PDF exporter. Recorded in
 *  `docs/numerals.md`; changing it here changes every date in the app. */
export const AR_DATE_LOCALE = "ar-EG-u-nu-latn";

/** Locale for a user-facing date or time, in the app's UI language.
 *
 *  Leaving `toLocaleString()` without a locale hands the format to the device,
 *  so an Arabic UI on an English phone prints English dates. Every timestamp the
 *  user reads should go through this instead. */
export function dateLocale(lang: UiLang): string {
  return lang === "ar" ? AR_DATE_LOCALE : "en";
}

/* ─────────────────────────── Translate ───────────────────────────────── */

/** Unicode bidi isolates, the character-level equivalent of wrapping a run in
 *  `<bdi>`: U+2068 FIRST STRONG ISOLATE / U+2069 POP DIRECTIONAL ISOLATE. */
const FSI = "\u2068";
const PDI = "\u2069";

/**
 * Placeholder patterns, compiled once per parameter name. `translate` runs
 * for nearly every string on every render, and it used to compile a fresh
 * RegExp per parameter per call - measured ~27% of a 4-parameter call
 * (2,470 ms vs 1,809 ms per 100k calls). Parameter names are a small closed
 * set from the string tables, so the cache stays tiny. `String.replace`
 * with a global pattern resets `lastIndex` before matching, so sharing one
 * compiled pattern across calls cannot skip a match.
 */
const PLACEHOLDER_PATTERNS = new Map<string, RegExp>();
function placeholderPattern(name: string): RegExp {
  let pattern = PLACEHOLDER_PATTERNS.get(name);
  if (!pattern) {
    pattern = new RegExp(`(٪)?\\{${name}\\}`, "g");
    PLACEHOLDER_PATTERNS.set(name, pattern);
  }
  return pattern;
}

/** Isolate a substituted value so a Latin identifier or a number cannot reorder
 *  the sentence it lands in. Right-to-left languages only, and a blank value has
 *  nothing to isolate. */
function isolateFor(lang: UiLang, value: string): string {
  return isRtl(lang) && value.trim() !== "" ? `${FSI}${value}${PDI}` : value;
}

/**
 * Translate a key for the given UI language, with `{name}` placeholder interpolation.
 *
 * `opts.isolate` wraps each substituted value in bidi isolates. On-screen
 * strings want it; a string destined for a PDF does not, because the embedded
 * font carries no glyph for the isolate characters.
 */
export function translate(
  lang: UiLang,
  key: StringKey,
  params?: Record<string, string | number>,
  opts?: { isolate?: boolean },
): string {
  const table = STRING_TABLES[lang] ?? STRING_TABLES.en;
  let value = (table[key] ?? STRING_TABLES.en[key] ?? key) as string;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      // Replacer function prevents `$&`, `$'` and backticks in user data
      // from being interpreted as replacement patterns.
      const raw = String(v);
      // Arabic writes the percent sign before its number (`٪{n}` — see
      // `formatPercent` in `@/lib/number-format`). The sign has to travel
      // INSIDE the isolate with the digits: left outside, it is a European
      // terminator separated from its number by the isolate boundary, and
      // the bidi algorithm parks it on the far side of the digits.
      value = value.replace(
        placeholderPattern(k),
        (_match, sign: string | undefined) => {
          const substituted = sign ? `${sign}${raw}` : raw;
          return opts?.isolate ? isolateFor(lang, substituted) : substituted;
        },
      );
    }
  }
  return value;
}

/** Get a list value (used for the keyboard-shortcut tips list). */
export function translateList(lang: UiLang, key: StringKey): string[] {
  const table = STRING_TABLES[lang] ?? STRING_TABLES.en;
  const value = table[key] ?? STRING_TABLES.en[key];
  return Array.isArray(value) ? value : [];
}

/* ─────────────────────────── Storage helpers ────────────────────────── */

/**
 * The instance's configured default UI language (`defaults.language.ui`),
 * validated against the languages this build ships. A stored student choice
 * always wins over it; this only decides where a new student starts.
 */
function configuredUiLang(): UiLang {
  try {
    const ui = getConfig().defaults.language.ui;
    return (ui && ui in LANGUAGES ? ui : DEFAULT_UI_LANG) as UiLang;
  } catch {
    return DEFAULT_UI_LANG;
  }
}

export function loadUiLang(): UiLang {
  if (typeof window === "undefined") return DEFAULT_UI_LANG;
  const v = readLocal(UI_LANG_STORAGE_KEY);
  return (v && v in LANGUAGES ? v : configuredUiLang()) as UiLang;
}

export function saveUiLang(lang: UiLang): void {
  if (typeof window === "undefined") return;
  writeLocal(UI_LANG_STORAGE_KEY, lang);
}

export function loadContentLangFilter(): ContentLangFilter {
  if (typeof window === "undefined") return DEFAULT_CONTENT_LANG_FILTER;
  const v = readLocal(CONTENT_LANG_STORAGE_KEY);
  if (v && (v === "all" || v in LANGUAGES)) return v as ContentLangFilter;
  // No stored choice: the instance default (`defaults.language.content`).
  try {
    const content = getConfig().defaults.language.content;
    if (content === "all" || (content && content in LANGUAGES)) return content;
  } catch { /* fall through to the built-in default */ }
  return DEFAULT_CONTENT_LANG_FILTER;
}

export function saveContentLangFilter(v: ContentLangFilter): void {
  if (typeof window === "undefined") return;
  writeLocal(CONTENT_LANG_STORAGE_KEY, v);
}

/* ─────────────────────────── Direction helpers ──────────────────────── */

export function dirFor(lang: UiLang): "ltr" | "rtl" {
  return LANGUAGES[lang].dir;
}

export function isRtl(lang: UiLang): boolean {
  return LANGUAGES[lang].dir === "rtl";
}

/**
 * Direction for CONTENT rendering, independent of the UI language: a pack
 * declares its lang, and Arabic content must display RTL even in an English
 * UI (and vice versa). Undeclared content returns "auto" — the browser picks
 * the direction from the text itself (first strong character).
 */
export function dirForContent(lang?: string | null): "rtl" | "ltr" | "auto" {
  if (lang && lang.startsWith("ar")) return "rtl";
  if (lang && lang.startsWith("en")) return "ltr";
  return "auto";
}

/**
 * Choice-indicator sequence for CONTENT in `lang` — the labels a quiz renders
 * beside each option (option 0 → index 0). Content-language driven, exactly
 * like `dirForContent`: an Arabic pack shows the Abjad sequence even in an
 * English UI. Unknown or undeclared content falls back to the default language.
 */
function choiceLettersFor(lang?: string | null): readonly string[] {
  const code = UI_LANGS.find((c) => lang?.startsWith(c));
  return LANGUAGES[code ?? DEFAULT_UI_LANG].optionLetters;
}

/**
 * The label for option `idx` of content in `lang`. Past the end of the
 * language's sequence the option's 1-based number is shown, so an EMQ set with
 * more options than the alphabet has letters still labels every choice.
 */
export function choiceLetter(idx: number, lang?: string | null): string {
  return choiceLettersFor(lang)[idx] ?? String(idx + 1);
}

/**
 * Inline script that runs before React hydration to set <html lang> and <html dir>
 * from localStorage. Prevents a flash of LTR when the user previously picked Arabic.
 *
 * The language list is derived from `LANGUAGES` at module-eval time so adding a
 * new language only requires editing `languages.ts` — the script below already
 * accepts any registered code.
 */
const ALLOWED_LANGS = Object.keys(LANGUAGES).join("|");
const RTL_LANGS = Object.values(LANGUAGES)
  .filter((m) => m.dir === "rtl")
  .map((m) => m.code)
  .join("|");

export function langInitScript(defaultLang: string = DEFAULT_UI_LANG): string {
  const fallback = defaultLang in LANGUAGES ? defaultLang : DEFAULT_UI_LANG;
  return `
(function(){try{
  var v=localStorage.getItem('${UI_LANG_STORAGE_KEY}');
  var lang=(v && (${ALLOWED_LANGS ? `/${ALLOWED_LANGS}/.test(v)` : "false"}))?v:'${fallback}';
  var dir=/${RTL_LANGS}/.test(lang)?'rtl':'ltr';
  var html=document.documentElement;
  html.setAttribute('lang',lang);
  html.setAttribute('dir',dir);
  if(dir==='rtl'){html.classList.add('osler-ar');}else{html.classList.remove('osler-ar');}
}catch(e){}})();
`.trim();
}

export const LANG_INIT_SCRIPT = langInitScript();
