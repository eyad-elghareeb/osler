/**
 * Reader display preferences — the persisted bundle behind the article display
 * menu: text size, zoom, typeface, line spacing and reading width.
 *
 * These values come back from localStorage, which outlives schema changes and
 * can be edited by hand or corrupted. Every read is therefore validated: a
 * wrong-typed or out-of-range value falls back to the default instead of
 * reaching the page as `NaNpx` / `0px` text with an undefined line height.
 */
import { readLocal, writeLocal } from "@/lib/osler/local";

export type FontFamilyPref = "serif" | "sans";
export type LineSpacingPref = "compact" | "cozy" | "relaxed";
export type WidthPref = "normal" | "wide";

export interface ReaderDisplayPrefs {
  fontSize: number;
  zoom: number;
  fontFamily: FontFamilyPref;
  lineSpacing: LineSpacingPref;
  width: WidthPref;
}

export const LINE_HEIGHTS: Record<LineSpacingPref, number> = {
  compact: 1.35,
  cozy: 1.7,
  relaxed: 2,
};

export const DISPLAY_STORAGE_KEY = "osler-reader-display";

/** Bounds the display menu's steppers enforce; stored values are clamped to the same. */
export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 22;
export const ZOOM_MIN = 80;
export const ZOOM_MAX = 140;

export const FONT_FAMILIES: readonly FontFamilyPref[] = ["serif", "sans"];
export const LINE_SPACINGS: readonly LineSpacingPref[] = ["compact", "cozy", "relaxed"];
export const WIDTHS: readonly WidthPref[] = ["normal", "wide"];

export const DEFAULT_DISPLAY: ReaderDisplayPrefs = {
  fontSize: 15,
  zoom: 100,
  fontFamily: "serif",
  lineSpacing: "cozy",
  width: "normal",
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/** Coerce anything (parsed JSON, a partial patch, a hand-edited record) to valid prefs. */
export function normalizeDisplayPrefs(raw: unknown): ReaderDisplayPrefs {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    fontSize: clampInt(src.fontSize, FONT_SIZE_MIN, FONT_SIZE_MAX, DEFAULT_DISPLAY.fontSize),
    zoom: clampInt(src.zoom, ZOOM_MIN, ZOOM_MAX, DEFAULT_DISPLAY.zoom),
    fontFamily: oneOf(src.fontFamily, FONT_FAMILIES, DEFAULT_DISPLAY.fontFamily),
    lineSpacing: oneOf(src.lineSpacing, LINE_SPACINGS, DEFAULT_DISPLAY.lineSpacing),
    width: oneOf(src.width, WIDTHS, DEFAULT_DISPLAY.width),
  };
}

/** Parse the stored JSON string. Missing, malformed or non-object content yields the defaults. */
export function parseDisplayPrefs(raw: string | null | undefined): ReaderDisplayPrefs {
  if (!raw) return { ...DEFAULT_DISPLAY };
  try {
    return normalizeDisplayPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DISPLAY };
  }
}

export function loadDisplayPrefs(): ReaderDisplayPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_DISPLAY };
  try {
    return parseDisplayPrefs(readLocal(DISPLAY_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_DISPLAY };
  }
}

export function saveDisplayPrefs(prefs: ReaderDisplayPrefs): void {
  if (typeof window === "undefined") return;
  try {
    writeLocal(DISPLAY_STORAGE_KEY, JSON.stringify(normalizeDisplayPrefs(prefs)));
  } catch {
    // ignore storage failures (private mode, quota)
  }
}
