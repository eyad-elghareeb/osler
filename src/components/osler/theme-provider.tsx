"use client";

import * as React from "react";
import {
  getConfig,
  loadConfig,
  getCustomThemes,
  getDefaultTheme,
  type CustomThemeConfig,
} from "@/lib/osler/config";
import { withViewTransition, getActiveTitlebarThemeVar } from "@/lib/osler/native";

type Theme = "dark" | "light";

/** localStorage key for the user's theme choice. Absent (or "system") means
 *  "no explicit choice" — the app follows the OS color scheme. */
export const THEME_STORAGE_KEY = "osler-theme";
/** Stored choice value meaning "follow the OS color scheme". */
export const SYSTEM_THEME_CHOICE = "system";

/** Resolve the OS color scheme. Falls back to dark (the legacy default)
 *  when matchMedia is unavailable (SSR, old browsers). */
export function systemTheme(): Theme {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    } catch {
      // ignore — fall through to dark
    }
  }
  return "dark";
}

function readStoredThemeChoice(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Blocking <head> script — runs before first paint so a returning visitor
 * (or an OS-light user with no stored choice) never flashes the wrong
 * theme. Mirrors the provider's resolution for the cases it can decide
 * without the config: explicit dark/light, or follow-system. A stored
 * custom theme id is left alone (server default) — the provider validates
 * and applies it right after the config loads.
 */
export const THEME_INIT_SCRIPT = `
(function(){try{
var s=null;try{s=localStorage.getItem('${THEME_STORAGE_KEY}');}catch(e){}
var h=document.documentElement;
function sys(){try{return window.matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';}catch(e){return 'dark';}}
var t=null;
if(s==='dark'||s==='light'){t=s;}
else if(!s||s==='${SYSTEM_THEME_CHOICE}'){t=sys();}
if(t){h.classList.remove('dark','light');h.classList.add(t);}
}catch(e){}})();
`.trim();

interface OslerThemeContextValue {
  /** Currently applied theme id. May be a built-in ("dark"/"light") or a custom id. */
  theme: string;
  /** The stored choice: a theme id, or "system" when following the OS. */
  themeChoice: string;
  /** True while no explicit theme is chosen (OS is driving). */
  followSystem: boolean;
  /** Convenience: is the applied theme a dark variant? */
  isDark: boolean;
  /** Switch to a built-in theme. */
  setTheme: (t: Theme) => void;
  /** Switch to any theme id (built-in or custom). */
  setThemeId: (id: string) => void;
  /** Forget the explicit choice and follow the OS color scheme. */
  setFollowSystem: () => void;
  /** Toggle between dark and light (the legacy behaviour). Custom themes are
   *  not toggled — use `setThemeId` from the theme switcher. */
  toggleTheme: () => void;
  /** Switch to the dark/light variant of the current theme family (e.g.
   *  Forest Dark ↔ Forest Light). Falls back to the built-in theme when the
   *  family has no such counterpart. */
  setVariant: (variant: "dark" | "light") => void;
  /** All available themes: built-in + custom from osler.config. */
  availableThemes: Array<{ id: string; name: string; variant: "dark" | "light" }>;
}

const OslerThemeContext = React.createContext<OslerThemeContextValue | null>(null);

/**
 * Point the OS chrome (Chrome top bar / task switcher, Samsung Internet
 * navigation bar, iOS standalone status bar) at the actually-painted app
 * background. The static media-bound fallbacks in <head> track the OS
 * scheme, but the app theme can override it (pinned dark/light choice,
 * custom palette), so every theme application rewrites their content to
 * the resolved `--background` — whichever media query matches, the OS
 * gets the app background.
 *
 * Updates are attribute-only: the metas are rendered by Next's metadata
 * boundary, and removing nodes it manages breaks its reconciliation
 * (dead UI after hydration). Mutating `content` is invisible to React.
 */
function syncPwaThemeColor() {
  if (typeof document === "undefined") return;
  try {
    // A tinted surface owns the window's top edge (see useTitlebarTheme):
    // re-tint to it instead of resetting to --background, so a theme
    // switch mid-ownership keeps the strip blended with the bar.
    const ownerVar = getActiveTitlebarThemeVar();
    const sourceVar = ownerVar ?? "--background";
    const bg = getComputedStyle(document.documentElement).getPropertyValue(sourceVar).trim();
    if (!bg) return;
    const metas = document.head.querySelectorAll('meta[name="theme-color"]');
    if (metas.length === 0) {
      const meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      meta.setAttribute("content", bg);
      document.head.appendChild(meta);
      return;
    }
    metas.forEach((m) => m.setAttribute("content", bg));
  } catch {
    // ignore — the static fallback metas stay in place
  }
}

/**
 * Apply a theme by id. Built-in ids ("dark", "light") toggle the .dark / .light
 * class on <html>. Custom themes add their own class (`theme-<id>`) and the
 * CSS variable overrides are injected into a <style> tag in <head>.
 */
function applyThemeClass(id: string, customThemes: CustomThemeConfig[]) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;

  // Strip every theme class we might have added previously.
  root.classList.remove("dark", "light");
  for (const ct of customThemes) {
    root.classList.remove(`theme-${CSS.escape(ct.id)}`);
  }

  // Only known custom themes can apply their class; the id is escaped so a
  // hostile config id can't inject classes into <html>.
  const custom = customThemes.find((t) => t.id === id);
  if (custom) {
    // Custom theme: add the .theme-<id> class so the injected CSS overrides
    // take effect, and ALSO add the variant class so any code that checks
    // `.dark` / `.light` (e.g. Mermaid) still works.
    root.classList.add(`theme-${CSS.escape(custom.id)}`);
    root.classList.add(custom.variant);
  } else {
    // Built-in: just add the variant class.
    root.classList.add(id === "light" ? "light" : "dark");
  }
  // Custom palettes restyle --background via the injected <style> block, so
  // read the color after the class lands and push it to the OS chrome.
  syncPwaThemeColor();
}

/**
 * Custom-theme color values land inside a <style> block's declarations, and
 * theme ids become class names. Both come from osler.config.json (which the
 * admin config editor can rewrite), so treat them as untrusted: a crafted
 * "color" like `red;} body{background:url(...)` could otherwise break out of
 * the declaration and append arbitrary CSS.
 *
 * The three shapes below ARE the defense — each is anchored at both ends and
 * admits no `;`, `{`, `}` or `@`, so a value can never terminate the
 * declaration early. The character blacklist below is a belt-and-braces
 * second pass, and it deliberately does NOT ban `/` or `\`: both are legal
 * inside a colour function (`oklch(1 0 0 / 8%)` is the standard way to write
 * a translucent border), and neither can escape the balanced parentheses the
 * function pattern already enforces. Banning them silently dropped the
 * `--border` and `--input` of every dark palette, which spells its border
 * translucently — the themes were quietly inheriting the built-in values.
 */
function isSafeThemeColor(value: string): boolean {
  // oklch()/oklab(), hex (#rgb #rrggbb #rrggbbaa), rgb()/rgba(), hsl()/hsla(),
  // or a plain identifier (css color keywords). No braces, semicolons,
  // parentheses imbalance tricks survive these patterns.
  if (value.length > 100) return false;
  if (/[{};@]/.test(value)) return false;
  return (
    /^#[0-9a-fA-F]{3,8}$/.test(value) ||
    /^(oklch|oklab|rgb|hsl)a?\([^\)]*\)$/.test(value) ||
    /^[a-zA-Z]+$/.test(value)
  );
}

function safeColor(value: string | undefined): string | null {
  if (!value || !isSafeThemeColor(value)) return null;
  return value;
}

/**
 * Inject a <style id="osler-custom-themes"> block into <head> containing the
 * CSS variable overrides for every custom theme. Called once after the config
 * loads. Re-running it replaces the previous block.
 */
function injectCustomThemeStyles(customThemes: CustomThemeConfig[]) {
  if (typeof document === "undefined") return;
  const STYLE_ID = "osler-custom-themes";
  const existing = document.getElementById(STYLE_ID);
  if (existing) existing.remove();
  if (customThemes.length === 0) return;

  const lines: string[] = [];
  for (const t of customThemes) {
    const vars: string[] = [];
    const push = (name: string, raw: string | undefined) => {
      const color = safeColor(raw);
      if (color) vars.push(`--${name}: ${color};`);
    };
    push("background", t.background);
    push("foreground", t.foreground);
    push("primary", t.primary);
    push("primary-foreground", t.primaryForeground);
    // primary-bright: text usages (active nav, stat accents) read this token.
    // If not explicitly provided in the custom palette, default to primary
    // so dark custom palettes don't inherit the default blue primary-bright!
    push("primary-bright", t.primaryBright ?? t.primary);
    /* Every derived token below uses relative-color syntax
     * (`oklch(from C <channels> / <alpha>)`) rather than
     * `color-mix(in oklch, C p%, transparent)`. The two are identical for an
     * opaque source, but color-mix COMPOUNDS an existing alpha: a dark
     * palette's `border: oklch(1 0 0 / 8%)` mixed at 20% became white at
     * 1.6% — which made --border-strong *weaker* than --border. Relative
     * color replaces the alpha outright, so a translucent source can never
     * silently wash a derived token out. */
    const rel = (raw: string | undefined, fallback: string, channels: string, alpha?: number) =>
      `oklch(from ${safeColor(raw) ?? fallback} ${channels}${alpha === undefined ? "" : ` / ${alpha}`})`;
    /* primary-hover is the fill every primary Button hovers to. It used to be
     * left undefined unless the palette spelled it out, so a custom theme
     * inherited the built-in navy `oklch(0.49 0.16 245)` — green, crimson,
     * violet and gold buttons all snapped to blue on hover (up to a 175deg
     * hue jump). A -0.04 lightness step keeps the palette's own hue and
     * chroma and still clears AA for primary-foreground on every shipped
     * palette (tightest: crimson-ed 5.1:1). */
    if (t.primaryHover) push("primary-hover", t.primaryHover);
    else if (t.primary) vars.push(`--primary-hover: ${rel(t.primary, "var(--primary-hover)", "calc(l - 0.04) c h")};`);
    if (t.primary) {
      vars.push(`--primary-soft: ${rel(t.primary, "var(--primary)", "l c h", t.variant === "light" ? 0.1 : 0.12)};`);
    }
    push("accent", t.accent);
    push("accent-foreground", t.accentForeground);
    push("card", t.card);
    push("card-foreground", t.cardForeground);
    push("popover", t.popover);
    push("popover-foreground", t.popoverForeground);
    push("secondary", t.secondary);
    push("secondary-foreground", t.secondaryForeground);
    push("muted", t.muted);
    push("muted-foreground", t.mutedForeground);
    push("destructive", t.destructive);
    push("destructive-foreground", t.destructiveForeground);
    if (t.destructive) {
      vars.push(`--destructive-soft: ${rel(t.destructive, "var(--destructive)", "l c h", 0.14)};`);
    }
    push("success", t.success);
    push("success-foreground", t.successForeground);
    if (t.success) {
      vars.push(`--success-soft: ${rel(t.success, "var(--success)", "l c h", t.variant === "light" ? 0.16 : 0.14)};`);
    }
    push("warning", t.warning);
    push("warning-foreground", t.warningForeground);
    if (t.warning) {
      vars.push(`--warning-soft: ${rel(t.warning, "var(--warning)", "l c h", t.variant === "light" ? 0.18 : 0.16)};`);
    }
    push("info", t.info);
    push("info-foreground", t.infoForeground);
    if (t.info) {
      vars.push(`--info-soft: ${rel(t.info, "var(--info)", "l c h", 0.14)};`);
    }
    push("border", t.border);
    push("input", t.input);
    push("ring", t.ring);
    /* border-strong: raised surfaces (segmented-control thumb, outline
     * buttons, dialogs) need a hair more presence than --border. The old
     * `color-mix(..., 20%, transparent)` compounded the 8% alpha of a dark
     * palette's border down to 1.6% — 1.03:1 against the card, i.e. WEAKER
     * than --border's 1.24:1, so "strong" was invisible. A dark palette
     * raises the alpha outright (8% -> 16%); a light palette (opaque border)
     * steps the lightness down ~10%, matching the built-in 0.90 -> 0.82. */
    if (t.border) {
      vars.push(
        t.variant === "light"
          ? `--border-strong: ${rel(t.border, "var(--border)", "calc(l - 0.29) c h")};`
          : `--border-strong: ${rel(t.border, "var(--border)", "l c h", 0.42)};`,
      );
    }
    // chart-1..5: engine accent colors used in pack cards, charts, and engine
    // badges. Derive from the theme's primary by rotating the hue ±30°–130°
    // so the chart palette harmonises with the primary instead of always
    // staying on the default navy spectrum. Each hue shift is fixed so the
    // five per-engine colors remain visually distinct.
    if (t.primary) {
      const p = safeColor(t.primary) ?? "var(--primary)";
      vars.push(`--chart-1: ${p};`);
      vars.push(`--chart-2: color-mix(in oklch longer hue, ${p} 50%, oklch(0.65 0.18 145) 50%);`);
      vars.push(`--chart-3: color-mix(in oklch longer hue, ${p} 50%, oklch(0.55 0.12 260) 50%);`);
      vars.push(`--chart-4: color-mix(in oklch longer hue, ${p} 50%, oklch(0.78 0.16 80) 50%);`);
      vars.push(`--chart-5: color-mix(in oklch longer hue, ${p} 50%, oklch(0.7 0.2 16) 50%);`);
    }
    // Sidebar. sidebar-primary / sidebar-ring fall back to the palette's own
    // primary / ring when it doesn't name them — an earlier version pushed
    // them twice (once from `primary`/`ring`, once from the sidebar key), which
    // emitted a duplicate declaration in every theme and left the fallback
    // working by accident rather than by design.
    push("sidebar", t.sidebar);
    push("sidebar-foreground", t.sidebarForeground);
    push("sidebar-primary", t.sidebarPrimary ?? t.primary);
    push("sidebar-primary-foreground", t.sidebarPrimaryForeground);
    push("sidebar-accent", t.sidebarAccent);
    push("sidebar-accent-foreground", t.sidebarAccentForeground);
    push("sidebar-border", t.sidebarBorder);
    push("sidebar-ring", t.sidebarRing ?? t.ring);
    if (vars.length === 0) continue;
    lines.push(`.theme-${CSS.escape(t.id)} {`);
    lines.push(`  ${vars.join("\n  ")}`);
    lines.push(`}`);
  }
  if (lines.length === 0) return;

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = lines.join("\n");
  document.head.appendChild(style);
}

export function OslerThemeProvider({ children }: { children: React.ReactNode }) {
  // Applied theme id. First render intentionally stays on the prerendered
  // "dark" so hydration matches the server HTML; the layout effect below
  // resolves the stored choice synchronously before the browser paints, so
  // there is neither a hydration mismatch nor a visible theme flash.
  const [theme, setThemeState] = React.useState<string>("dark");
  // Stored choice: a theme id, or "system" while following the OS. Starts
  // as "system" to match the prerender; the layout effect below resolves the
  // real stored value before paint.
  const [themeChoice, setThemeChoice] = React.useState<string>(SYSTEM_THEME_CHOICE);
  const [customThemes, setCustomThemes] = React.useState<CustomThemeConfig[]>([]);
  // Mirror of customThemes for the matchMedia listener (avoids re-binding).
  const customThemesRef = React.useRef<CustomThemeConfig[]>([]);
  customThemesRef.current = customThemes;

  // Resolve the stored choice before first paint (layout effects run
  // synchronously after DOM insert, ahead of the browser's paint). A stored
  // custom id is validated against the synchronously cached config
  // (localStorage mirror of the last boot) so custom-theme users land on
  // their palette instead of flashing the built-in theme until the async
  // config fetch below resolves.
  React.useLayoutEffect(() => {
    const apply = (id: string, customs: CustomThemeConfig[]) => {
      setThemeState(id);
      setCustomThemes(customs);
      if (customs.length > 0) injectCustomThemeStyles(customs);
      applyThemeClass(id, customs);
    };
    try {
      const stored = readStoredThemeChoice();
      setThemeChoice(stored ?? SYSTEM_THEME_CHOICE);
      const syncCustom = getCustomThemes();
      if (stored === "dark" || stored === "light") {
        if (stored !== "dark") apply(stored, syncCustom);
        else {
          if (syncCustom.length > 0) setCustomThemes(syncCustom);
          // applyThemeClass didn't run (already on dark) — still point the
          // OS chrome at the app background in case the OS scheme is light.
          syncPwaThemeColor();
        }
        return;
      }
      if (stored && stored !== SYSTEM_THEME_CHOICE) {
        if (syncCustom.some((t) => t.id === stored)) {
          apply(stored, syncCustom);
          return;
        }
        const def = getDefaultTheme();
        if (def && def !== "dark") apply(def, syncCustom);
        else {
          if (syncCustom.length > 0) setCustomThemes(syncCustom);
          syncPwaThemeColor();
        }
        return;
      }
      const sys = systemTheme();
      if (sys !== "dark") apply(sys, syncCustom);
      else {
        if (syncCustom.length > 0) setCustomThemes(syncCustom);
        syncPwaThemeColor();
      }
    } catch {
      // ignore — the async config load recovers below
    }
  }, []);

  React.useEffect(() => {
    // 1. Read the user's persisted choice (if any).
    const stored = readStoredThemeChoice();
    // 2. Load the config to discover the default theme + custom palettes.
    loadConfig().then((cfg) => {
      setCustomThemes(cfg.themes.custom);
      customThemesRef.current = cfg.themes.custom;
      injectCustomThemeStyles(cfg.themes.custom);
      // No explicit choice (first run, or "follow system" picked in
      // settings) — the OS drives. The init script already applied it
      // pre-paint; re-apply here in case it drifted before hydration.
      if (!stored || stored === SYSTEM_THEME_CHOICE) {
        setThemeChoice(SYSTEM_THEME_CHOICE);
        const sys = systemTheme();
        setThemeState(sys);
        applyThemeClass(sys, cfg.themes.custom);
        return;
      }
      // Validate the stored theme id against the available themes. If the
      // user had previously selected a theme that was since removed from
      // the config (e.g. "navy-clinic" after the theme cleanup), fall
      // back to the configured default instead of leaving them on a
      // theme class with no matching CSS.
      const availableIds = new Set<string>(["dark", "light", ...cfg.themes.custom.map((t) => t.id)]);
      const valid = availableIds.has(stored);
      const resolved = (valid ? stored : null) ?? cfg.themes.default ?? "dark";
      // If we fell back, persist the resolved id so we don't re-evaluate
      // the stale stored value on every mount.
      if (!valid && typeof window !== "undefined") {
        try {
          localStorage.setItem(THEME_STORAGE_KEY, resolved);
        } catch {
          // ignore storage failures (private mode)
        }
      }
      setThemeChoice(resolved);
      setThemeState(resolved);
      applyThemeClass(resolved, cfg.themes.custom);
    });
  }, []);

  // While following the OS, live-apply OS changes (Control Center /
  // Settings toggles) without a reload.
  React.useEffect(() => {
    if (themeChoice !== SYSTEM_THEME_CHOICE || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let mq: MediaQueryList | null = null;
    try {
      mq = window.matchMedia("(prefers-color-scheme: light)");
    } catch {
      return;
    }
    const onChange = (e: MediaQueryListEvent) => {
      const sys = e.matches ? "light" : "dark";
      setThemeState(sys);
      withViewTransition(() => applyThemeClass(sys, customThemesRef.current), "none");
    };
    mq.addEventListener("change", onChange);
    return () => mq?.removeEventListener("change", onChange);
  }, [themeChoice]);

  const setThemeId = React.useCallback(
    (id: string) => {
      setThemeChoice(id);
      setThemeState(id);
      if (typeof window !== "undefined") {
        try {
          localStorage.setItem(THEME_STORAGE_KEY, id);
        } catch {
          // ignore storage failures (private mode)
        }
      }
      // Ease the dark↔light jump: browsers with the View Transitions API
      // crossfade the old and new snapshots (direction "none" = plain fade);
      // everything else applies the class instantly as before.
      withViewTransition(() => applyThemeClass(id, customThemes), "none");
    },
    [customThemes],
  );

  const setFollowSystem = React.useCallback(() => {
    setThemeChoice(SYSTEM_THEME_CHOICE);
    const sys = systemTheme();
    setThemeState(sys);
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, SYSTEM_THEME_CHOICE);
      } catch {
        // ignore storage failures (private mode)
      }
    }
    withViewTransition(() => applyThemeClass(sys, customThemesRef.current), "none");
  }, []);

  const setTheme = React.useCallback(
    (t: Theme) => setThemeId(t),
    [setThemeId],
  );

  const toggleTheme = React.useCallback(() => {
    // While following the OS, toggling pins the opposite of the currently
    // applied theme as an explicit choice.
    if (themeChoice === SYSTEM_THEME_CHOICE) {
      const isDarkNow = theme === "dark";
      setThemeId(isDarkNow ? "light" : "dark");
      return;
    }
    const custom = customThemes.find((t) => t.id === theme);
    if (custom) {
      const oppositeVariant = custom.variant === "dark" ? "light" : "dark";
      // Find the specific counterpart by name pattern: strip -dark/-light
      // suffix from the current theme's name and look for a match with
      // the opposite variant. E.g. "navy-clinic" → look for "navy-clinic-light".
      const baseName = custom.id
        .replace(/-dark$/i, "")
        .replace(/-light$/i, "");
      const counterpart =
        customThemes.find(
          (t) => t.id !== custom.id && t.variant === oppositeVariant && t.id.startsWith(baseName),
        ) ??
        customThemes.find(
          (t) => t.id !== custom.id && t.variant === oppositeVariant,
        );
      if (counterpart) {
        setThemeId(counterpart.id);
        return;
      }
    }
    // Built-in theme or no custom counterpart: flip dark ↔ light.
    const isDark = custom ? custom.variant === "dark" : theme === "dark";
    setThemeId(isDark ? "light" : "dark");
  }, [theme, themeChoice, customThemes, setThemeId]);

  const setVariant = React.useCallback(
    (variant: "dark" | "light") => {
      // Same counterpart search as toggleTheme, but targeted: stay inside
      // the current family (e.g. "forest" → "forest-light") instead of
      // jumping to the built-in theme.
      const custom = customThemes.find((t) => t.id === theme);
      if (custom) {
        const baseName = custom.id
          .replace(/-dark$/i, "")
          .replace(/-light$/i, "");
        const counterpart =
          customThemes.find(
            (t) => t.id !== custom.id && t.variant === variant && t.id.startsWith(baseName),
          ) ??
          customThemes.find(
            (t) => t.id !== custom.id && t.variant === variant,
          );
        if (counterpart) {
          setThemeId(counterpart.id);
          return;
        }
      }
      setThemeId(variant);
    },
    [theme, customThemes, setThemeId],
  );

  const isDark = React.useMemo(() => {
    const custom = customThemes.find((t) => t.id === theme);
    return custom ? custom.variant === "dark" : theme === "dark";
  }, [theme, customThemes]);

  const availableThemes = React.useMemo<
    Array<{ id: string; name: string; variant: "dark" | "light" }>
  >(
    () => [
      { id: "dark", name: "Dark", variant: "dark" },
      { id: "light", name: "Light", variant: "light" },
      ...customThemes.map((t) => ({ id: t.id, name: t.name, variant: t.variant })),
    ],
    [customThemes],
  );

  const followSystem = themeChoice === SYSTEM_THEME_CHOICE;

  const value = React.useMemo<OslerThemeContextValue>(
    () => ({ theme, themeChoice, followSystem, isDark, setTheme, setThemeId, setFollowSystem, toggleTheme, setVariant, availableThemes }),
    [theme, themeChoice, followSystem, isDark, setTheme, setThemeId, setFollowSystem, toggleTheme, setVariant, availableThemes],
  );

  return (
    <OslerThemeContext.Provider value={value}>
      {children}
    </OslerThemeContext.Provider>
  );
}

const DEFAULT_THEME_VALUE: OslerThemeContextValue = {
  theme: "dark",
  themeChoice: SYSTEM_THEME_CHOICE,
  followSystem: true,
  isDark: true,
  setTheme: () => {},
  setThemeId: () => {},
  setFollowSystem: () => {},
  toggleTheme: () => {},
  setVariant: () => {},
  availableThemes: [
    { id: "dark", name: "Dark", variant: "dark" },
    { id: "light", name: "Light", variant: "light" },
  ],
};

export function useOslerTheme() {
  const ctx = React.useContext(OslerThemeContext);
  return ctx ?? DEFAULT_THEME_VALUE;
}

// Re-export config helpers for theme switchers.
export { getConfig as getOslerConfig, getCustomThemes, getDefaultTheme };
