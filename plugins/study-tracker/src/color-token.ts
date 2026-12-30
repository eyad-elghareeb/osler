/**
 * Study tracker — color resolution. User-picked accents are stored as
 * semantic token names (`TrackerColor`), never hexes: chips, lanes and dots
 * resolve to `var(--<token>)` so every custom theme recolors the board with
 * the rest of the app. Soft tints use `color-mix` like the Learn hub chips.
 */

import type { TrackerColor } from "@plugins/study-tracker/src/lib";

/** Any token whose CSS var exists in the theme (chart-*, info, success…). */
export function colorVar(color: TrackerColor): string {
  return `var(--${color})`;
}

/** Foreground-safe soft tint for badges/chips filled with the color. */
export function colorSoft(color: TrackerColor): string {
  return `color-mix(in oklch, ${colorVar(color)} 14%, transparent)`;
}

