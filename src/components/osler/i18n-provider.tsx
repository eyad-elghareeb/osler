"use client";

import * as React from "react";
import { DirectionProvider } from "@radix-ui/react-direction";
import {
  type UiLang,
  type ContentLangFilter,
  type StringKey,
  LANGUAGES,
  DEFAULT_UI_LANG,
  DEFAULT_CONTENT_LANG_FILTER,
  loadUiLang,
  saveUiLang,
  loadContentLangFilter,
  saveContentLangFilter,
  translate,
  translateList,
  ensureUiLang,
  onStringsLoaded,
  uiLangReady,
  isRtl,
  dirFor,
} from "@/lib/osler/i18n";
import { loadConfig, getConfig, getSiteName, getSiteTagline } from "@/lib/osler/config";

interface I18nContextValue {
  /** Current UI language. */
  lang: UiLang;
  /** Current content-language filter. */
  contentFilter: ContentLangFilter;
  /** "rtl" when lang is Arabic, else "ltr". */
  dir: "ltr" | "rtl";
  /** Convenience boolean. */
  rtl: boolean;
  /** Translation function with optional {name} interpolation. */
  t: (key: StringKey, params?: Record<string, string | number>) => string;
  /** Translation helper for list-valued keys (e.g. tips). */
  tList: (key: StringKey) => string[];
  /** Switch UI language; persists to localStorage and updates <html lang/dir>. */
  setLang: (lang: UiLang) => void;
  /** Switch content-language filter; persists to localStorage. */
  setContentFilter: (v: ContentLangFilter) => void;
}

/** On-screen translations: substituted values are bidi-isolated so a Latin run,
 *  a filename or a number cannot reorder the Arabic sentence around it. Text
 *  destined for a PDF goes through `translate` directly and stays plain. */
function translateForUi(lang: UiLang, key: StringKey, params?: Record<string, string | number>): string {
  return translate(lang, key, params, { isolate: true });
}

const I18nContext = React.createContext<I18nContextValue | null>(null);

export function OslerI18nProvider({ children }: { children: React.ReactNode }) {
  // First render intentionally matches the prerendered default-language HTML
  // so hydration never mismatches across the whole tree. The layout effect
  // below upgrades to the persisted language synchronously before the
  // browser paints — an effect-based hydration instead first-painted English
  // and swapped the entire UI to Arabic a frame later (full-text flash plus
  // an LTR→RTL layout mirror on every load for Arabic users).
  const [lang, setLangState] = React.useState<UiLang>(DEFAULT_UI_LANG);
  const [contentFilter, setContentFilterState] = React.useState<ContentLangFilter>(
    DEFAULT_CONTENT_LANG_FILTER,
  );
  React.useLayoutEffect(() => {
    try {
      const storedLang = loadUiLang();
      if (storedLang !== DEFAULT_UI_LANG) {
        setLangState(storedLang);
        // Dictionaries load on demand: flip to the stored language now (layout
        // mirrors before paint, same as before) and re-render once its strings
        // arrive. First visit after a fresh bundle pays one chunk fetch; the
        // service worker serves it from cache afterwards.
        void ensureUiLang(storedLang).then(() => setStringsVersion((v) => v + 1), () => {});
      }
      const storedFilter = loadContentLangFilter();
      if (storedFilter !== DEFAULT_CONTENT_LANG_FILTER) setContentFilterState(storedFilter);
    } catch {
      // ignore — defaults stand
    }
  }, []);
  // Whether the osler.config has been loaded — used to force a re-render of
  // any consumer that reads site name / tagline via t("app.name") etc.
  const [, setConfigVersion] = React.useState(0);
  // Bumped when ANY lazy dictionary lands (a UI language, or the admin.*
  // namespace once an admin surface mounts), so consumers re-render and swap
  // from English fallback strings to the real translations. The counter is
  // read, not just written: `t` has to change identity when a dictionary
  // arrives, or the memoized context value stays the same object and a
  // component that rendered during the load keeps its English strings.
  const [stringsVersion, setStringsVersion] = React.useState(0);

  // One subscription covers every future table load; onStringsLoaded returns
  // an unsubscribe. Reconnects re-try a dictionary that failed while offline
  // at boot — otherwise an Arabic session that first loaded offline stays on
  // the English fallback until the user flips language manually.
  React.useEffect(() => {
    const unsub = onStringsLoaded(() => setStringsVersion((v) => v + 1));
    const retry = () => {
      if (lang !== DEFAULT_UI_LANG && !uiLangReady(lang)) {
        void ensureUiLang(lang).then(
          () => setStringsVersion((v) => v + 1),
          () => {},
        );
      }
    };
    window.addEventListener("online", retry);
    return () => {
      unsub();
      window.removeEventListener("online", retry);
    };
  }, [lang]);

  // Load osler.config.json on mount so the brand mark / tagline reflect the
  // user's customisation. We bump a version counter to force consumers to
  // re-render with the new site name.
  React.useEffect(() => {
    let cancelled = false;
    loadConfig().then(() => {
      if (!cancelled) setConfigVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Whenever lang changes, apply to <html> and persist.
  React.useEffect(() => {
    if (typeof document === "undefined") return;
    const html = document.documentElement;
    html.setAttribute("lang", LANGUAGES[lang].bcp47);
    html.setAttribute("dir", dirFor(lang));
    if (lang === "ar") html.classList.add("osler-ar");
    else html.classList.remove("osler-ar");
  }, [lang]);

  const setLang = React.useCallback((next: UiLang) => {
    setLangState(next);
    saveUiLang(next);
    // setStringsVersion is a stable setState, eslint's exhaustive-deps wants
    // it listed even though it's provably constant.
    void ensureUiLang(next).then(() => setStringsVersion((v) => v + 1), () => {});
  }, [setStringsVersion]);

  const setContentFilter = React.useCallback((next: ContentLangFilter) => {
    setContentFilterState(next);
    saveContentLangFilter(next);
  }, []);

  const t = React.useCallback(
    (key: StringKey, params?: Record<string, string | number>) => {
      // Overlay config-driven site identity on the i18n keys. The user can
      // customise the site name in osler.config.json without touching i18n.
      if (key === "app.name") return getSiteName() || translateForUi(lang, key, params);
      if (key === "app.tagline") return getSiteTagline() || translateForUi(lang, key, params);
      return translateForUi(lang, key, params);
    },
    // stringsVersion is a dependency on purpose: a dictionary that lands after
    // the first render has to reach the components already on screen.
    [lang, stringsVersion],
  );
  const tList = React.useCallback((key: StringKey) => translateList(lang, key), [lang, stringsVersion]);

  const value = React.useMemo<I18nContextValue>(
    () => ({
      lang,
      contentFilter,
      dir: dirFor(lang),
      rtl: isRtl(lang),
      t,
      tList,
      setLang,
      setContentFilter,
    }),
    [lang, contentFilter, t, tList, setLang, setContentFilter],
  );

  return (
    <I18nContext.Provider value={value}>
      {/* Radix primitives (Select, DropdownMenu, ContextMenu, Popover…) read
          their direction from a Radix DirectionProvider, not <html dir> —
          without it every popover aligns as LTR even in Arabic. Lives inside
          the language provider so everything mirrors when language flips. */}
      <DirectionProvider dir={dirFor(lang)}>{children}</DirectionProvider>
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = React.useContext(I18nContext);
  if (!ctx) {
    // Fall back to translating with the active/default language so components
    // rendered outside the provider (e.g. during SSR, early mount, or tests)
    // always render human-readable translations instead of raw token strings.
    const fallbackLang = typeof window !== "undefined" ? loadUiLang() : DEFAULT_UI_LANG;
    return {
      lang: fallbackLang,
      contentFilter: DEFAULT_CONTENT_LANG_FILTER,
      dir: dirFor(fallbackLang),
      rtl: isRtl(fallbackLang),
      t: (k, params) => {
        if (k === "app.name") {
          try {
            return getSiteName() || translateForUi(fallbackLang, k, params);
          } catch {
            return translateForUi(fallbackLang, k, params);
          }
        }
        if (k === "app.tagline") {
          try {
            return getSiteTagline() || translateForUi(fallbackLang, k, params);
          } catch {
            return translateForUi(fallbackLang, k, params);
          }
        }
        return translateForUi(fallbackLang, k, params);
      },
      tList: (k) => translateList(fallbackLang, k),
      setLang: () => {},
      setContentFilter: () => {},
    };
  }
  return ctx;
}

// Re-export config helpers for consumers that need direct access without
// going through the i18n layer.
export { getConfig, loadConfig };
