/**
 * PDF design tokens — the single source of truth for every color, radius,
 * tint, accent theme, and color helper in the PDF engine. Never hardcode a
 * palette value in a drawing file; import it from here.
 *
 * The print palette is DERIVED from the app's own design tokens rather than
 * invented: every base value below is the sRGB rendering of a custom property
 * in `src/app/globals.css` (`:root, .dark` and `.light`) or of a theme family
 * in `public/osler.config.json`. That is what keeps a printed pack and the
 * screen it came from recognisably the same product. The mapping is recorded
 * per token so a future palette change lands in one place.
 */

/** RGB triple in 0–255 components — the PDF engine's color unit. */
export type RGB = [number, number, number];

export const C = {
  /* ── Ink (`.light` foreground scale) ───────────────────────────────── */
  INK: [11, 18, 26] as RGB, // --foreground        oklch(0.18 0.02 250)
  CHARCOAL: [30, 41, 59] as RGB, // step up from ink — subheads, table headers
  SLATE: [71, 85, 105] as RGB, // long-form body text on paper
  MUTED: [92, 101, 107] as RGB, // --muted-foreground  oklch(0.5 0.015 240)
  MUTED_SOFT: [138, 147, 160] as RGB, // whispered meta — folios, captions

  /* ── Surfaces & rules ──────────────────────────────────────────────── */
  PAPER: [249, 252, 255] as RGB, // --background        oklch(0.99 0.005 240)
  WHITE: [255, 255, 255] as RGB, // --card
  RULE: [216, 223, 228] as RGB, // --border            oklch(0.9 0.01 240)
  RULE_STRONG: [189, 197, 203] as RGB, // --border-strong     oklch(0.82 0.012 240)
  RULE_SOFT: [233, 240, 245] as RGB, // --muted             oklch(0.95 0.01 240)
  SHADOW: [230, 236, 242] as RGB, // print stand-in for --shadow-e1

  /* ── Brand, on light surfaces ─────────────────────────────────────── */
  PRIMARY: [29, 72, 124] as RGB, // --primary (light)   oklch(0.4 0.1 255)
  PRIMARY_DEEP: [20, 52, 92] as RGB, // one step down — pressed/border
  PRIMARY_SOFT: [227, 234, 242] as RGB, // --primary-soft — the @10% wash

  /* ── Brand, on the dark cover (built-in dark theme) ───────────────── */
  NAVY: [5, 9, 17] as RGB, // --background (.dark) oklch(0.14 0.018 260)
  NAVY_DEEP: [2, 5, 12] as RGB, // cover depth — one step below the base
  NAVY_SOFT: [14, 20, 30] as RGB, // --card (.dark)      oklch(0.19 0.022 260)
  NAVY_RAISED: [30, 34, 41] as RGB, // white @10% over navy — chip fills

  /* ── Accent — the family hue at home on a light page ──────────────── */
  ACCENT: [0, 116, 191] as RGB, // --primary (.dark)   oklch(0.54 0.15 245)
  ACCENT_SOFT: [77, 172, 246] as RGB, // --primary-bright    oklch(0.72 0.14 245)
  ACCENT_DEEP: [0, 100, 179] as RGB, // --primary-hover

  /* ── Status — label values are AA-safe on their own soft tint ─────── */
  SUCCESS: [2, 114, 28] as RGB, // --success (light)   oklch(0.48 0.15 145)
  SUCCESS_DEEP: [2, 84, 22] as RGB, // solid fills (correct answer chip)
  SUCCESS_SOFT: [209, 230, 219] as RGB, // --success-soft — @16% over paper
  DANGER: [193, 0, 0] as RGB, // --destructive       oklch(0.48 0.24 27)
  DANGER_DEEP: [150, 0, 0] as RGB,
  DANGER_SOFT: [241, 217, 219] as RGB, // --destructive-soft  — @14% over paper
  WARNING: [157, 79, 0] as RGB, // --warning (light)   oklch(0.51 0.16 70)
  WARNING_SOFT: [232, 221, 209] as RGB, // --warning-soft      — @18% over paper
  INFO: [0, 107, 152] as RGB, // --info (light)      oklch(0.47 0.16 220)
  INFO_SOFT: [214, 232, 241] as RGB, // --info-soft         — @14% over paper

  /* ── Section chips — one tint per booklet section ─────────────────── */
  SECTION: {
    cover: { bg: [255, 255, 255], fg: [255, 255, 255] },
    contents: { bg: [233, 240, 245], fg: [29, 72, 124] }, // muted     / primary
    questions: { bg: [227, 234, 242], fg: [29, 72, 124] }, // primary-soft
    answers: { bg: [209, 230, 219], fg: [2, 114, 28] }, // success-soft
    report: { bg: [214, 232, 241], fg: [0, 107, 152] }, // info-soft
    article: { bg: [243, 231, 224], fg: [179, 79, 42] }, // warm-sand tint
  } as Record<string, { bg: RGB; fg: RGB }>,
};

export type SectionKey = keyof typeof C.SECTION;

/**
 * Corner radii, in millimetres — the print translation of the app's radius
 * language (`rounded-xl` cards ≈ 3mm at 96dpi, chips ≈ 2mm, pills fully
 * round). Every rounded surface in the engine reads these, so the printed
 * page rounds exactly like the screen it mirrors.
 */
export const R = {
  card: 3.0,
  chip: 2.0,
  tile: 2.4,
  pill: 99,
};

/**
 * Each export family borrows one of the app's theme families, so a printed
 * stack is identifiable at a glance and still looks like this product:
 *   · content — quiz booklets & packs    → built-in Dark (navy + brand blue)
 *   · session — results & reports        → Midnight (violet)
 *   · article — library article exports  → Warm Sand (terracotta)
 *
 * `base*` paint the cover and the dark chrome; `accent*` are the family hue
 * for light surfaces, with `accentTint` derived as a wash over paper.
 */
export type PdfDocTheme = "content" | "session" | "article";

export interface ThemePalette {
  base: RGB;
  baseDeep: RGB;
  baseSoft: RGB;
  /** Hairline + label hue, for a light page. */
  accent: RGB;
  /** The same hue lifted, for a dark cover. */
  accentSoft: RGB;
  accentDeep: RGB;
  /** ~10% of the accent over paper — chip and callout washes. */
  accentTint: RGB;
  pulseRing: RGB;
  coverMeta: RGB;
  coverBody: RGB;
}

export function lerp(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Blend to a rounded RGB — keeps derived tints byte-stable across runs. */
export function mix(a: RGB, b: RGB, t: number): RGB {
  const [r, g, bl] = lerp(a, b, t);
  return [Math.round(r), Math.round(g), Math.round(bl)];
}

/**
 * A hue washed toward paper — the print form of the app's `-soft` tints.
 * `wash(tone, 0.9)` reproduces `bg-primary/10` over a white card.
 */
export const wash = (tone: RGB, t: number): RGB => mix(tone, C.WHITE, t);

/**
 * The hairline an app badge draws around its soft fill (`border-success/30`).
 * Derived from the label colour and its own tint, so the edge always belongs
 * to the same hue as the text inside it.
 */
export const edge = (tone: RGB, tint: RGB): RGB => mix(tone, tint, 0.62);

/** A family accent at print weight — a touch deeper so it holds on paper. */
const onPaper = (accent: RGB): RGB => mix(accent, C.INK, 0.12);

export const DOC_THEMES: Record<PdfDocTheme, ThemePalette> = {
  content: (() => {
    const accent = onPaper(C.PRIMARY);
    return {
      base: C.NAVY,
      baseDeep: C.NAVY_DEEP,
      baseSoft: C.NAVY_SOFT,
      accent,
      accentSoft: C.ACCENT_SOFT,
      accentDeep: C.ACCENT_DEEP,
      accentTint: mix(C.PRIMARY, C.WHITE, 0.9),
      pulseRing: [90, 118, 148],
      coverMeta: [150, 160, 167], // --muted-foreground (.dark)
      coverBody: [206, 215, 224],
    };
  })(),
  session: (() => {
    // Midnight — oklch(0.42 0.13 285) light / oklch(0.56 0.16 285) dark.
    const accent = onPaper([72, 62, 144]);
    return {
      base: [7, 6, 16],
      baseDeep: [4, 3, 10],
      baseSoft: [16, 16, 29],
      accent,
      accentSoft: [121, 110, 218],
      accentDeep: [58, 49, 118],
      accentTint: mix([72, 62, 144], C.WHITE, 0.9),
      pulseRing: [110, 102, 168],
      coverMeta: [156, 157, 170],
      coverBody: [214, 212, 232],
    };
  })(),
  article: (() => {
    // Warm Sand — oklch(0.55 0.14 40) light / oklch(0.7 0.15 40) dark.
    const accent = onPaper([179, 79, 42]);
    return {
      base: [18, 12, 7],
      baseDeep: [12, 8, 4],
      baseSoft: [31, 22, 16],
      accent,
      accentSoft: [235, 122, 82],
      accentDeep: [146, 62, 32],
      accentTint: mix([179, 79, 42], C.WHITE, 0.88),
      pulseRing: [140, 108, 88],
      coverMeta: [165, 157, 149],
      coverBody: [228, 216, 205],
    };
  })(),
};
