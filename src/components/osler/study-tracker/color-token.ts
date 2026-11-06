/**
 * Study tracker — color resolution. User-picked accents are stored as
 * semantic token names (`TrackerColor`), never hexes: chips, lanes and dots
 * resolve to `var(--<token>)` so every custom theme recolors the board with
 * the rest of the app. Soft tints use `color-mix` like the Learn hub chips.
 */

import type { TrackerColor } from "@/lib/osler/tracker";

/** Any token whose CSS var exists in the theme (chart-*, info, success…). */
export function colorVar(color: TrackerColor): string {
  return `var(--${color})`;
}

/** Foreground-safe soft tint for badges/chips filled with the color. */
export function colorSoft(color: TrackerColor): string {
  return `color-mix(in oklch, ${colorVar(color)} 14%, transparent)`;
}

/** A stronger mix for borders of soft-filled chips. */
export function colorBorder(color: TrackerColor): string {
  return `color-mix(in oklch, ${colorVar(color)} 40%, transparent)`;
}
