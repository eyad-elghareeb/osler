/**
 * Osler Blur Effects — user preference for frosted (backdrop-blur) surfaces.
 *
 * Design notes:
 *  - Blur is OFF by default: backdrop-filter is the dominant GPU cost on
 *    budget hardware, and frosted surfaces are a garnish, not a necessity.
 *  - The preference is opt-in from Settings → Native Features and is
 *    mirrored onto `<html data-blur="on|off">` so a single CSS block in
 *    globals.css covers every blurred surface (modals, sheets, in-session
 *    top bars, popovers, toolbars) without touching component code.
 *  - When off, translucent neutral surfaces (bg-card/60, bg-background/80)
 *    resolve to their solid tokens — same design, frost-free. Accent tints
 *    (bg-primary/10) and dim scrims (bg-black/50) stay translucent: they're
 *    color, not material.
 *  - Explicit opt-in wins over everything: data-perf="low" and OS
 *    prefers-reduced-transparency only shape the blur-off default.
 */

import { createBooleanPref } from "@/lib/osler/prefs";
import { getPerformanceTier } from "@/lib/osler/performance";

const BLUR_KEY = "osler-blur-effects-enabled";
const BLUR_EVENT = "osler-blur-changed";

const blurPref = createBooleanPref({ key: BLUR_KEY, fallback: false });

export function isBlurEffectsEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return blurPref.get();
}

/**
 * What the surfaces are actually doing, which is not the same as what the user
 * asked for: the minimal tier holds blur off whatever the preference says.
 * Settings shows THIS; the preference is what the switch writes.
 */
export function isBlurActive(): boolean {
  return isBlurEffectsEnabled() && getPerformanceTier() !== "minimal";
}

/**
 * Reflect the flag on <html data-blur="off|on"> so CSS can react.
 *
 * The tier can force blur off where it must: backdrop-filter is the dominant
 * GPU cost on budget hardware, so the lowest tier drops it even for a user who
 * asked for it. The opt-in still wins on every other tier.
 */
export function applyBlurEffectsFlag(enabled: boolean): void {
  if (typeof document === "undefined") return;
  const allowed = enabled && getPerformanceTier() !== "minimal";
  document.documentElement.setAttribute("data-blur", allowed ? "on" : "off");
}

/**
 * Apply the switch. Returns false when the browser refused to store it — the
 * flag still flips for this session, but Settings has to say so.
 */
export function setBlurEffectsEnabled(enabled: boolean): boolean {
  if (typeof window === "undefined") return false;
  const persisted = blurPref.set(enabled);
  applyBlurEffectsFlag(enabled);
  window.dispatchEvent(new CustomEvent(BLUR_EVENT));
  return persisted;
}
