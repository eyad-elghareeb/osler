import type { CardPaletteId, CardSizeId } from "./types";

/**
 * The card's fixed pixel sizes. These are the sizes social platforms expect
 * (square post, landscape slide, vertical story) plus the 1200x630 link
 * preview every crawler reads.
 */
export const CARD_SIZES: Record<CardSizeId, { width: number; height: number }> = {
  square: { width: 1080, height: 1080 },
  slide: { width: 1920, height: 1080 },
  story: { width: 1080, height: 1920 },
  link: { width: 1200, height: 630 },
};

export const CARD_SIZE_ORDER: CardSizeId[] = ["square", "slide", "story", "link"];

export interface CardPalette {
  id: CardPaletteId;
  /** Flat base colour under every gradient. */
  base: string;
  /** The background gradient, top-left to bottom-right. */
  gradient: Array<{ at: number; color: string }>;
  /** Soft radial glows, positioned in fractions of the poster box. */
  glows: Array<{ x: number; y: number; rx: number; ry: number; color: string }>;
  ink: string;
  muted: string;
  accentFrom: string;
  accentTo: string;
  chipBg: string;
  chipInk: string;
  chipBorder: string;
  ecg: string;
  /** Device bezel gradient, top-left to bottom-right. */
  bezel: string[];
  bezelBorder: string;
  screen: string;
  tagBg: string;
  tagInk: string;
  tagBorder: string;
  /** The glow that sits under the device cluster. */
  clusterGlow: string;
  shadow: string;
}

/**
 * The poster palettes.
 *
 * "brand" is the Osler navy the reference posters use. "midnight" is the same
 * composition in indigo for an instance that wants a colder tone. "light" is
 * the print-friendly inverse - the same composition on paper white.
 */
export const CARD_PALETTES: Record<CardPaletteId, CardPalette> = {
  brand: {
    id: "brand",
    base: "#060b17",
    gradient: [
      { at: 0, color: "#060b17" },
      { at: 0.52, color: "#0a1430" },
      { at: 1, color: "#13265c" },
    ],
    glows: [
      { x: 0.84, y: 0.1, rx: 0.42, ry: 0.34, color: "rgba(96,165,250,0.12)" },
      { x: 0.08, y: 0.98, rx: 0.52, ry: 0.42, color: "rgba(30,58,138,0.42)" },
    ],
    ink: "#f8fafc",
    muted: "rgba(226,232,240,0.86)",
    accentFrom: "#60a5fa",
    accentTo: "#93c5fd",
    chipBg: "rgba(96,165,250,0.11)",
    chipInk: "#bfdbfe",
    chipBorder: "rgba(96,165,250,0.28)",
    ecg: "#60a5fa",
    bezel: ["#2e3d5c", "#1e2b49", "#16203a"],
    bezelBorder: "rgba(148,163,184,0.24)",
    screen: "#05080f",
    tagBg: "rgba(8,14,30,0.88)",
    tagInk: "#bfdbfe",
    tagBorder: "rgba(96,165,250,0.34)",
    clusterGlow: "rgba(59,130,246,0.18)",
    shadow: "rgba(2,6,23,0.65)",
  },
  midnight: {
    id: "midnight",
    base: "#080616",
    gradient: [
      { at: 0, color: "#080616" },
      { at: 0.55, color: "#150a34" },
      { at: 1, color: "#2a1663" },
    ],
    glows: [
      { x: 0.86, y: 0.08, rx: 0.44, ry: 0.34, color: "rgba(167,139,250,0.14)" },
      { x: 0.06, y: 0.99, rx: 0.54, ry: 0.42, color: "rgba(76,29,149,0.42)" },
    ],
    ink: "#faf7ff",
    muted: "rgba(233,226,255,0.86)",
    accentFrom: "#a78bfa",
    accentTo: "#c4b5fd",
    chipBg: "rgba(167,139,250,0.12)",
    chipInk: "#ddd6fe",
    chipBorder: "rgba(167,139,250,0.28)",
    ecg: "#a78bfa",
    bezel: ["#332a55", "#221a3e", "#191331"],
    bezelBorder: "rgba(167,139,250,0.24)",
    screen: "#0a0718",
    tagBg: "rgba(14,10,30,0.88)",
    tagInk: "#ddd6fe",
    tagBorder: "rgba(167,139,250,0.34)",
    clusterGlow: "rgba(139,92,246,0.2)",
    shadow: "rgba(2,1,10,0.7)",
  },
  light: {
    id: "light",
    base: "#f8fafc",
    gradient: [
      { at: 0, color: "#ffffff" },
      { at: 0.55, color: "#f1f5f9" },
      { at: 1, color: "#e2e8f0" },
    ],
    glows: [
      { x: 0.86, y: 0.06, rx: 0.44, ry: 0.34, color: "rgba(59,130,246,0.16)" },
      { x: 0.04, y: 0.98, rx: 0.5, ry: 0.4, color: "rgba(30,58,138,0.12)" },
    ],
    ink: "#0f172a",
    muted: "rgba(15,23,42,0.72)",
    accentFrom: "#2563eb",
    accentTo: "#60a5fa",
    chipBg: "rgba(37,99,235,0.08)",
    chipInk: "#1d4ed8",
    chipBorder: "rgba(37,99,235,0.22)",
    ecg: "#3b82f6",
    bezel: ["#cbd5e1", "#94a3b8", "#64748b"],
    bezelBorder: "rgba(15,23,42,0.18)",
    screen: "#0b1120",
    tagBg: "rgba(255,255,255,0.92)",
    tagInk: "#1d4ed8",
    tagBorder: "rgba(37,99,235,0.28)",
    clusterGlow: "rgba(59,130,246,0.16)",
    shadow: "rgba(15,23,42,0.22)",
  },
};

/**
 * The poster typeface. Cairo covers Latin and Arabic, the app already loads
 * it, and the reference posters set their Arabic in Cairo - so one family
 * carries the whole card and nothing has to be embedded.
 */
export const CARD_FONT_STACK = '"Cairo", "Segoe UI", system-ui, sans-serif';

/** The ECG trace drawn behind the headline. Mirrors the reference posters. */
export const ECG_PATH: Array<[number, number]> = [
  [0, 120],
  [330, 120],
  [392, 120],
  [424, 66],
  [462, 172],
  [500, 26],
  [542, 196],
  [578, 120],
  [705, 120],
  [740, 120],
  [768, 84],
  [800, 148],
  [834, 92],
  [860, 120],
  [1200, 120],
];

/**
 * The app icon, redrawn. The product identity never changes with the poster
 * palette - only the accent around it does.
 */
export const CARD_BRAND_MARK = {
  from: "#1e3a8a",
  to: "#0f172a",
  pulseFrom: "#60a5fa",
  pulseTo: "#3b82f6",
  cross: "#60a5fa",
} as const;

/** Device frame metrics, as fractions of the frame width. `aspect` is height/width. */
export const DEVICE_METRICS = {
  phone: { bezel: 0.055, radius: 0.185, screenRadius: 0.14, aspect: 2.05 },
  tablet: { bezel: 0.06, radius: 0.11, screenRadius: 0.04, aspect: 0.8 },
  laptop: { bezel: 0.045, radius: 0.07, screenRadius: 0.03, aspect: 0.52 },
} as const;
