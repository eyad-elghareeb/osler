/**
 * Built-in theme palettes — deliberately NOT part of the instance config.
 *
 * The 14 curated palettes used to live twice: in `DEFAULT_CONFIG.themes.custom`
 * (config.ts) and again, verbatim, in `public/osler.config.json`, where they
 * were ~370 of that file's ~520 lines and buried every real setting. They are
 * product code, not instance settings, so they live here, once.
 *
 * An instance can still override the whole set: `themes.custom` in the admin
 * config (see docs/feature-flags.md) replaces `BUILTIN_CUSTOM_THEMES`
 * wholesale when it is a non-empty array. Absent or empty means "the built-in
 * set", which is also what an existing instance whose config still carries
 * the old verbatim copy resolves to — its copy simply wins, unchanged.
 *
 * The nbme / UrWorld exam skins are NOT themes in this sense and do not live
 * here: they are interface modes (`interfaceMode` in quiz settings, the
 * `/nbme` screen) with their own stylesheets. Nothing in this file gates them.
 */

/** A custom theme palette. All color values are oklch strings. */
export interface CustomThemeConfig {
  /** Stable id — used in `data-theme` attribute and the theme switcher. */
  id: string;
  /** Display name in the theme switcher. */
  name: string;
  /** "dark" or "light" — controls base background/foreground defaults. */
  variant: "dark" | "light";
  /** Primary accent color (oklch). */
  primary?: string;
  /** Primary foreground color (oklch). */
  primaryForeground?: string;
  /** Lifted primary accent for high-contrast text on dark surfaces (oklch). */
  primaryBright?: string;
  /** Primary hover color (oklch). */
  primaryHover?: string;
  /**
   * Accent color (oklch) — the neutral interactive-surface wash behind
   * outline/ghost button hovers, focused menu / command / select rows, and
   * the calendar range fill.
   *
   * Do NOT set this to the palette's brand hue. Accent paints at FULL
   * opacity, so a saturated value turns every hover in the app into a solid
   * block of that colour (it was a mid-blue, and every palette overrode it
   * with its own hue, so all 16 themes flashed on hover). A palette's
   * identity belongs on `primary` / `primaryBright`; accent is inherited
   * from the `.dark` / `.light` base and should stay near-neutral.
   */
  accent?: string;
  /**
   * Foreground on accent surfaces (oklch). Only needed if a palette sets
   * `accent` to something dark enough to need a light label — with the
   * inherited near-neutral accent the base foreground already clears AA.
   */
  accentForeground?: string;
  /** Background color (oklch). */
  background?: string;
  /** Foreground (text) color (oklch). */
  foreground?: string;
  /** Card background color (oklch). */
  card?: string;
  /** Card foreground color (oklch). */
  cardForeground?: string;
  /** Popover background color (oklch). */
  popover?: string;
  /** Popover foreground color (oklch). */
  popoverForeground?: string;
  /** Secondary background color (oklch). */
  secondary?: string;
  /** Secondary foreground color (oklch). */
  secondaryForeground?: string;
  /** Muted background color (oklch). */
  muted?: string;
  /** Muted foreground color (oklch). */
  mutedForeground?: string;
  /** Destructive color (oklch). */
  destructive?: string;
  /** Foreground on destructive surfaces (oklch). */
  destructiveForeground?: string;
  /** Positive status color (oklch). */
  success?: string;
  /** Foreground on success surfaces (oklch). */
  successForeground?: string;
  /** Caution status color (oklch). */
  warning?: string;
  /** Foreground on warning surfaces (oklch). */
  warningForeground?: string;
  /** Informational status color (oklch). */
  info?: string;
  /** Foreground on info surfaces (oklch). */
  infoForeground?: string;
  /** Border color (oklch). */
  border?: string;
  /** Input border color (oklch). */
  input?: string;
  /** Ring/focus color (oklch). */
  ring?: string;
  /** Sidebar background color (oklch). */
  sidebar?: string;
  /** Sidebar foreground color (oklch). */
  sidebarForeground?: string;
  /** Sidebar primary color (oklch). */
  sidebarPrimary?: string;
  /** Sidebar primary foreground color (oklch). */
  sidebarPrimaryForeground?: string;
  /** Sidebar accent color (oklch). */
  sidebarAccent?: string;
  /** Sidebar accent foreground color (oklch). */
  sidebarAccentForeground?: string;
  /** Sidebar border color (oklch). */
  sidebarBorder?: string;
  /** Sidebar ring color (oklch). */
  sidebarRing?: string;
}

/** Built-in theme ids (always available, no palette object needed). */
export const BUILTIN_THEME_IDS = ["dark", "light"] as const;
export type BuiltinThemeId = (typeof BUILTIN_THEME_IDS)[number];

/**
 * The curated palettes shipped with Osler, in addition to dark/light.
 * `DEFAULT_CONFIG.themes.custom` is this list; an instance's
 * `themes.custom` replaces it (see the header).
 */
export const BUILTIN_CUSTOM_THEMES: CustomThemeConfig[] = [
  /* ── Curated theme families ───────────────────────────────────────────
   * Each family has a distinct color identity — no two families share
   * the same primary hue. Removed during cleanup:
   *   • Navy Clinic (dark + light) — near-duplicate of the built-in
   *     Dark + Light themes.
   *   • Cream Journal (light) — byte-identical to Navy Clinic Light.
   *   • Cream Journal Dark — orphaned after Cream Journal Light was
   *     removed; its warm-dark + blue-primary combo wasn't distinct
   *     enough to keep as a standalone family.
   *
   * Remaining families (each dark + light unless noted):
   *   • Forest Rounds — green primary, nature-themed.
   *   • Crimson ED   — red primary, emergency-medicine-themed.
   *   • Midnight     — violet primary, deep indigo dark. Calmest dark.
   *   • Slate        — neutral gray, lowest chroma. Distraction-free.
   *   • Warm Sand    — terracotta primary, warm light. Easiest on eyes.
   */
  {
    id: "forest-rounds",
    name: "Forest Rounds",
    variant: "dark",
    primary: "oklch(0.7 0.18 145)",
    background: "oklch(0.16 0.02 160)",
    foreground: "oklch(0.96 0.01 150)",
    card: "oklch(0.21 0.025 160)",
    cardForeground: "oklch(0.96 0.01 150)",
    popover: "oklch(0.21 0.025 160)",
    popoverForeground: "oklch(0.96 0.01 150)",
    primaryForeground: "oklch(0.16 0.02 160)",
    secondary: "oklch(0.28 0.03 160)",
    secondaryForeground: "oklch(0.96 0.01 150)",
    muted: "oklch(0.25 0.025 160)",
    mutedForeground: "oklch(0.72 0.02 150)",
    destructive: "oklch(0.69 0.21 22)",
    border: "oklch(1 0 0 / 14%)",
    input: "oklch(1 0 0 / 33%)",
    ring: "oklch(0.7 0.18 145)",
    sidebar: "oklch(0.19 0.022 160)",
    sidebarForeground: "oklch(0.96 0.01 150)",
    sidebarPrimary: "oklch(0.7 0.18 145)",
    sidebarPrimaryForeground: "oklch(0.16 0.02 160)",
    sidebarAccent: "oklch(0.28 0.03 160)",
    sidebarAccentForeground: "oklch(0.96 0.01 150)",
    sidebarBorder: "oklch(1 0 0 / 6%)",
    sidebarRing: "oklch(0.7 0.18 145)",
  },
  {
    id: "forest-rounds-light",
    name: "Forest Rounds Light",
    variant: "light",
    primary: "oklch(0.45 0.14 150)",
    background: "oklch(0.98 0.008 155)",
    foreground: "oklch(0.2 0.025 155)",
    card: "oklch(1 0 0)",
    cardForeground: "oklch(0.2 0.025 155)",
    popover: "oklch(1 0 0)",
    popoverForeground: "oklch(0.2 0.025 155)",
    primaryForeground: "oklch(0.99 0 0)",
    secondary: "oklch(0.95 0.01 155)",
    secondaryForeground: "oklch(0.22 0.02 155)",
    muted: "oklch(0.95 0.01 155)",
    mutedForeground: "oklch(0.48 0.02 155)",
    border: "oklch(0.84 0.01 155)",
    input: "oklch(0.6 0.01 155)",
    ring: "oklch(0.45 0.14 150)",
    sidebar: "oklch(0.96 0.008 155)",
    sidebarForeground: "oklch(0.2 0.025 155)",
    sidebarPrimary: "oklch(0.45 0.14 150)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.93 0.02 155)",
    sidebarAccentForeground: "oklch(0.22 0.02 155)",
    sidebarBorder: "oklch(0.92 0.01 155)",
    sidebarRing: "oklch(0.45 0.14 150)",
  },
  {
    id: "crimson-ed",
    name: "Crimson ED",
    variant: "dark",
    primary: "oklch(0.58 0.22 16)",
    background: "oklch(0.15 0.025 20)",
    foreground: "oklch(0.96 0.01 20)",
    card: "oklch(0.2 0.03 20)",
    cardForeground: "oklch(0.96 0.01 20)",
    popover: "oklch(0.2 0.03 20)",
    popoverForeground: "oklch(0.96 0.01 20)",
    primaryForeground: "oklch(0.99 0 0)",
    // At 0.58 this red only reaches 3.8:1 as text on the theme's own card,
    // and primary-bright is exactly what active-nav and link text read.
    // 0.63 clears 4.5:1 without changing the fill the buttons use.
    primaryBright: "oklch(0.71 0.21 16)",
    secondary: "oklch(0.28 0.03 20)",
    secondaryForeground: "oklch(0.96 0.01 20)",
    muted: "oklch(0.26 0.025 20)",
    mutedForeground: "oklch(0.7 0.02 20)",
    destructive: "oklch(0.7 0.21 22)",
    border: "oklch(1 0 0 / 14%)",
    input: "oklch(1 0 0 / 33%)",
    ring: "oklch(0.58 0.22 16)",
    sidebar: "oklch(0.18 0.027 20)",
    sidebarForeground: "oklch(0.96 0.01 20)",
    sidebarPrimary: "oklch(0.58 0.22 16)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.28 0.03 20)",
    sidebarAccentForeground: "oklch(0.96 0.01 20)",
    sidebarBorder: "oklch(1 0 0 / 6%)",
    sidebarRing: "oklch(0.58 0.22 16)",
  },
  {
    id: "crimson-ed-light",
    name: "Crimson ED Light",
    variant: "light",
    primary: "oklch(0.5 0.18 16)",
    background: "oklch(0.99 0.005 20)",
    foreground: "oklch(0.18 0.02 20)",
    card: "oklch(1 0 0)",
    cardForeground: "oklch(0.18 0.02 20)",
    popover: "oklch(1 0 0)",
    popoverForeground: "oklch(0.18 0.02 20)",
    primaryForeground: "oklch(0.99 0 0)",
    secondary: "oklch(0.96 0.008 20)",
    secondaryForeground: "oklch(0.2 0.02 20)",
    muted: "oklch(0.96 0.008 20)",
    mutedForeground: "oklch(0.48 0.015 20)",
    border: "oklch(0.84 0.008 20)",
    input: "oklch(0.6 0.008 20)",
    ring: "oklch(0.5 0.18 16)",
    sidebar: "oklch(0.97 0.005 20)",
    sidebarForeground: "oklch(0.18 0.02 20)",
    sidebarPrimary: "oklch(0.5 0.18 16)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.93 0.02 20)",
    sidebarAccentForeground: "oklch(0.2 0.02 20)",
    sidebarBorder: "oklch(0.92 0.008 20)",
    sidebarRing: "oklch(0.5 0.18 16)",
  },
  {
    id: "midnight",
    name: "Midnight",
    variant: "dark",
    primary: "oklch(0.56 0.16 285)",
    background: "oklch(0.13 0.022 285)",
    foreground: "oklch(0.96 0.008 280)",
    card: "oklch(0.18 0.026 285)",
    cardForeground: "oklch(0.96 0.008 280)",
    popover: "oklch(0.2 0.028 285)",
    popoverForeground: "oklch(0.96 0.008 280)",
    primaryForeground: "oklch(0.99 0 0)",
    // Same reason as crimson-ed: 0.56 violet tops out at 3.8:1 on the
    // card, so the text token needs its own lift.
    primaryBright: "oklch(0.69 0.16 285)",
    secondary: "oklch(0.26 0.028 285)",
    secondaryForeground: "oklch(0.96 0.008 280)",
    muted: "oklch(0.24 0.024 285)",
    mutedForeground: "oklch(0.7 0.018 280)",
    border: "oklch(1 0 0 / 14%)",
    input: "oklch(1 0 0 / 33%)",
    ring: "oklch(0.56 0.16 285)",
    sidebar: "oklch(0.16 0.024 285)",
    sidebarForeground: "oklch(0.96 0.008 280)",
    sidebarPrimary: "oklch(0.56 0.16 285)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.26 0.028 285)",
    sidebarAccentForeground: "oklch(0.96 0.008 280)",
    sidebarBorder: "oklch(1 0 0 / 6%)",
    sidebarRing: "oklch(0.56 0.16 285)",
  },
  {
    id: "midnight-light",
    name: "Midnight Light",
    variant: "light",
    primary: "oklch(0.42 0.13 285)",
    background: "oklch(0.99 0.006 280)",
    foreground: "oklch(0.18 0.025 285)",
    card: "oklch(1 0 0)",
    cardForeground: "oklch(0.18 0.025 285)",
    popover: "oklch(1 0 0)",
    popoverForeground: "oklch(0.18 0.025 285)",
    primaryForeground: "oklch(0.99 0 0)",
    secondary: "oklch(0.95 0.012 280)",
    secondaryForeground: "oklch(0.2 0.025 285)",
    muted: "oklch(0.95 0.012 280)",
    mutedForeground: "oklch(0.5 0.018 280)",
    border: "oklch(0.84 0.012 280)",
    input: "oklch(0.6 0.012 280)",
    ring: "oklch(0.42 0.13 285)",
    sidebar: "oklch(0.97 0.006 280)",
    sidebarForeground: "oklch(0.18 0.025 285)",
    sidebarPrimary: "oklch(0.42 0.13 285)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.92 0.025 280)",
    sidebarAccentForeground: "oklch(0.2 0.025 285)",
    sidebarBorder: "oklch(0.9 0.012 280)",
    sidebarRing: "oklch(0.42 0.13 285)",
  },
  {
    id: "slate",
    name: "Slate",
    variant: "dark",
    primary: "oklch(0.68 0.02 250)",
    background: "oklch(0.15 0.005 250)",
    foreground: "oklch(0.93 0.003 250)",
    card: "oklch(0.2 0.006 250)",
    cardForeground: "oklch(0.93 0.003 250)",
    popover: "oklch(0.22 0.006 250)",
    popoverForeground: "oklch(0.93 0.003 250)",
    primaryForeground: "oklch(0.13 0.005 250)",
    secondary: "oklch(0.26 0.008 250)",
    secondaryForeground: "oklch(0.93 0.003 250)",
    muted: "oklch(0.24 0.006 250)",
    mutedForeground: "oklch(0.68 0.005 250)",
    destructive: "oklch(0.69 0.18 22)",
    border: "oklch(1 0 0 / 14%)",
    input: "oklch(1 0 0 / 33%)",
    ring: "oklch(0.68 0.02 250)",
    sidebar: "oklch(0.17 0.005 250)",
    sidebarForeground: "oklch(0.93 0.003 250)",
    sidebarPrimary: "oklch(0.68 0.02 250)",
    sidebarPrimaryForeground: "oklch(0.13 0.005 250)",
    sidebarAccent: "oklch(0.26 0.008 250)",
    sidebarAccentForeground: "oklch(0.93 0.003 250)",
    sidebarBorder: "oklch(1 0 0 / 6%)",
    sidebarRing: "oklch(0.68 0.02 250)",
  },
  {
    id: "slate-light",
    name: "Slate Light",
    variant: "light",
    primary: "oklch(0.45 0.015 250)",
    background: "oklch(0.98 0.003 250)",
    foreground: "oklch(0.2 0.006 250)",
    card: "oklch(1 0 0)",
    cardForeground: "oklch(0.2 0.006 250)",
    popover: "oklch(1 0 0)",
    popoverForeground: "oklch(0.2 0.006 250)",
    primaryForeground: "oklch(0.99 0 0)",
    secondary: "oklch(0.95 0.004 250)",
    secondaryForeground: "oklch(0.2 0.006 250)",
    muted: "oklch(0.95 0.004 250)",
    mutedForeground: "oklch(0.5 0.005 250)",
    destructive: "oklch(0.46 0.2 27)",
    border: "oklch(0.84 0.004 250)",
    input: "oklch(0.6 0.004 250)",
    ring: "oklch(0.45 0.015 250)",
    sidebar: "oklch(0.97 0.003 250)",
    sidebarForeground: "oklch(0.2 0.006 250)",
    sidebarPrimary: "oklch(0.45 0.015 250)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.93 0.006 250)",
    sidebarAccentForeground: "oklch(0.2 0.006 250)",
    sidebarBorder: "oklch(0.9 0.004 250)",
    sidebarRing: "oklch(0.45 0.015 250)",
  },
  {
    id: "warm-sand",
    name: "Warm Sand",
    variant: "light",
    primary: "oklch(0.55 0.14 40)",
    // 0.55 at this hue tops out at 4.38:1 as a label on its own 10% tint;
    // 0.52 keeps the fill and clears 4.5:1 for text.
    primaryBright: "oklch(0.52 0.14 40)",
    background: "oklch(0.97 0.012 75)",
    foreground: "oklch(0.22 0.02 50)",
    card: "oklch(0.99 0.008 75)",
    cardForeground: "oklch(0.22 0.02 50)",
    popover: "oklch(0.99 0.008 75)",
    popoverForeground: "oklch(0.22 0.02 50)",
    primaryForeground: "oklch(0.99 0 0)",
    secondary: "oklch(0.94 0.014 70)",
    secondaryForeground: "oklch(0.25 0.022 50)",
    muted: "oklch(0.94 0.014 70)",
    mutedForeground: "oklch(0.52 0.018 60)",
    destructive: "oklch(0.5 0.2 27)",
    border: "oklch(0.84 0.014 70)",
    input: "oklch(0.6 0.014 70)",
    ring: "oklch(0.55 0.14 40)",
    sidebar: "oklch(0.96 0.012 75)",
    sidebarForeground: "oklch(0.22 0.02 50)",
    sidebarPrimary: "oklch(0.55 0.14 40)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.93 0.018 70)",
    sidebarAccentForeground: "oklch(0.25 0.022 50)",
    sidebarBorder: "oklch(0.88 0.014 70)",
    sidebarRing: "oklch(0.55 0.14 40)",
  },
  {
    id: "warm-sand-dark",
    name: "Warm Sand Dark",
    variant: "dark",
    primary: "oklch(0.7 0.15 40)",
    background: "oklch(0.16 0.015 60)",
    foreground: "oklch(0.94 0.012 70)",
    card: "oklch(0.21 0.018 60)",
    cardForeground: "oklch(0.94 0.012 70)",
    popover: "oklch(0.23 0.02 60)",
    popoverForeground: "oklch(0.94 0.012 70)",
    primaryForeground: "oklch(0.16 0.015 60)",
    secondary: "oklch(0.28 0.02 60)",
    secondaryForeground: "oklch(0.94 0.012 70)",
    muted: "oklch(0.25 0.018 60)",
    mutedForeground: "oklch(0.7 0.015 70)",
    destructive: "oklch(0.7 0.2 22)",
    border: "oklch(1 0 0 / 14%)",
    input: "oklch(1 0 0 / 33%)",
    ring: "oklch(0.7 0.15 40)",
    sidebar: "oklch(0.18 0.017 60)",
    sidebarForeground: "oklch(0.94 0.012 70)",
    sidebarPrimary: "oklch(0.7 0.15 40)",
    sidebarPrimaryForeground: "oklch(0.16 0.015 60)",
    sidebarAccent: "oklch(0.28 0.02 60)",
    sidebarAccentForeground: "oklch(0.94 0.012 70)",
    sidebarBorder: "oklch(1 0 0 / 6%)",
    sidebarRing: "oklch(0.7 0.15 40)",
  },

  /* ── Apple colorway homages ──────────────────────────────────────────
   * Two families drawn from Apple's hardware colorways, chosen so no
   * primary hue collides with the families above:
   *   • Starlight — warm champagne/gold on warm ivory (light) and warm
   *     near-black (dark). Soft, elegant, low-chroma.
   *   • Sky Blue  — bright azure on cool white (light) and deep
   *     blue-slate (dark). Crisp and airy. */
  {
    id: "starlight",
    name: "Starlight",
    variant: "dark",
    primary: "oklch(0.78 0.09 85)",
    background: "oklch(0.16 0.012 80)",
    foreground: "oklch(0.95 0.008 85)",
    card: "oklch(0.21 0.014 80)",
    cardForeground: "oklch(0.95 0.008 85)",
    popover: "oklch(0.23 0.015 80)",
    popoverForeground: "oklch(0.95 0.008 85)",
    primaryForeground: "oklch(0.18 0.015 80)",
    secondary: "oklch(0.28 0.016 80)",
    secondaryForeground: "oklch(0.95 0.008 85)",
    muted: "oklch(0.25 0.014 80)",
    mutedForeground: "oklch(0.72 0.015 85)",
    destructive: "oklch(0.7 0.21 22)",
    border: "oklch(1 0 0 / 14%)",
    input: "oklch(1 0 0 / 33%)",
    ring: "oklch(0.78 0.09 85)",
    sidebar: "oklch(0.19 0.013 80)",
    sidebarForeground: "oklch(0.95 0.008 85)",
    sidebarPrimary: "oklch(0.78 0.09 85)",
    sidebarPrimaryForeground: "oklch(0.18 0.015 80)",
    sidebarAccent: "oklch(0.28 0.016 80)",
    sidebarAccentForeground: "oklch(0.95 0.008 85)",
    sidebarBorder: "oklch(1 0 0 / 6%)",
    sidebarRing: "oklch(0.78 0.09 85)",
  },
  {
    id: "starlight-light",
    name: "Starlight Light",
    variant: "light",
    primary: "oklch(0.5 0.075 80)",
    background: "oklch(0.975 0.007 95)",
    foreground: "oklch(0.22 0.012 80)",
    card: "oklch(1 0 0)",
    cardForeground: "oklch(0.22 0.012 80)",
    popover: "oklch(1 0 0)",
    popoverForeground: "oklch(0.22 0.012 80)",
    primaryForeground: "oklch(0.99 0.005 95)",
    secondary: "oklch(0.945 0.01 95)",
    secondaryForeground: "oklch(0.24 0.014 80)",
    muted: "oklch(0.945 0.01 95)",
    mutedForeground: "oklch(0.47 0.015 85)",
    border: "oklch(0.84 0.012 90)",
    input: "oklch(0.6 0.012 90)",
    ring: "oklch(0.5 0.075 80)",
    sidebar: "oklch(0.96 0.009 95)",
    sidebarForeground: "oklch(0.22 0.012 80)",
    sidebarPrimary: "oklch(0.5 0.075 80)",
    sidebarPrimaryForeground: "oklch(0.99 0.005 95)",
    sidebarAccent: "oklch(0.93 0.014 90)",
    sidebarAccentForeground: "oklch(0.24 0.014 80)",
    sidebarBorder: "oklch(0.9 0.012 90)",
    sidebarRing: "oklch(0.5 0.075 80)",
  },
  {
    id: "sky-blue",
    name: "Sky Blue",
    variant: "dark",
    primary: "oklch(0.75 0.12 230)",
    background: "oklch(0.15 0.02 245)",
    foreground: "oklch(0.95 0.01 235)",
    card: "oklch(0.2 0.025 245)",
    cardForeground: "oklch(0.95 0.01 235)",
    popover: "oklch(0.22 0.026 245)",
    popoverForeground: "oklch(0.95 0.01 235)",
    primaryForeground: "oklch(0.15 0.03 240)",
    secondary: "oklch(0.27 0.03 245)",
    secondaryForeground: "oklch(0.95 0.01 235)",
    muted: "oklch(0.24 0.024 245)",
    mutedForeground: "oklch(0.72 0.02 240)",
    border: "oklch(1 0 0 / 14%)",
    input: "oklch(1 0 0 / 33%)",
    ring: "oklch(0.75 0.12 230)",
    sidebar: "oklch(0.18 0.022 245)",
    sidebarForeground: "oklch(0.95 0.01 235)",
    sidebarPrimary: "oklch(0.75 0.12 230)",
    sidebarPrimaryForeground: "oklch(0.15 0.03 240)",
    sidebarAccent: "oklch(0.27 0.03 245)",
    sidebarAccentForeground: "oklch(0.95 0.01 235)",
    sidebarBorder: "oklch(1 0 0 / 6%)",
    sidebarRing: "oklch(0.75 0.12 230)",
  },
  {
    id: "sky-blue-light",
    name: "Sky Blue Light",
    variant: "light",
    primary: "oklch(0.52 0.13 235)",
    // 4.26:1 as a label on its own 15% tint; 0.49 clears 4.5:1.
    primaryBright: "oklch(0.49 0.13 235)",
    background: "oklch(0.98 0.006 235)",
    foreground: "oklch(0.2 0.02 245)",
    card: "oklch(1 0 0)",
    cardForeground: "oklch(0.2 0.02 245)",
    popover: "oklch(1 0 0)",
    popoverForeground: "oklch(0.2 0.02 245)",
    primaryForeground: "oklch(0.99 0 0)",
    secondary: "oklch(0.95 0.008 235)",
    secondaryForeground: "oklch(0.22 0.022 245)",
    muted: "oklch(0.95 0.008 235)",
    mutedForeground: "oklch(0.48 0.02 245)",
    border: "oklch(0.84 0.012 235)",
    input: "oklch(0.6 0.012 235)",
    ring: "oklch(0.52 0.13 235)",
    sidebar: "oklch(0.965 0.007 235)",
    sidebarForeground: "oklch(0.2 0.02 245)",
    sidebarPrimary: "oklch(0.52 0.13 235)",
    sidebarPrimaryForeground: "oklch(0.99 0 0)",
    sidebarAccent: "oklch(0.93 0.012 235)",
    sidebarAccentForeground: "oklch(0.22 0.022 245)",
    sidebarBorder: "oklch(0.9 0.012 235)",
    sidebarRing: "oklch(0.52 0.13 235)",
  },
];
