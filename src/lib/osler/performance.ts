import { createBooleanPref } from "@/lib/osler/prefs";

export type PerformanceTier = "full" | "balanced" | "minimal";

/**
 * iOS does not expose Low Power Mode to web apps. This manual switch lets an
 * iOS user apply the lowest tier by hand: no expensive effects, no speculative
 * precache, no realtime socket.
 */
const LOW_POWER_KEY = "osler-low-power-mode";
const LOW_POWER_EVENT = "osler-low-power-changed";

const lowPowerPref = createBooleanPref({
  key: LOW_POWER_KEY,
  fallback: false,
  encode: (enabled) => (enabled ? "true" : null),
});

export function isLowPowerModeEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return lowPowerPref.get();
}

/**
 * Apply the switch. Returns false when the browser refused to store it — the
 * mode still applies for this session, but Settings has to say so.
 */
export function setLowPowerModeEnabled(enabled: boolean): boolean {
  const persisted = lowPowerPref.set(enabled);
  applyPerformanceTier();
  window.dispatchEvent(new CustomEvent(LOW_POWER_EVENT, { detail: { enabled } }));
  return persisted;
}

export function subscribeLowPowerMode(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(LOW_POWER_EVENT, listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== LOW_POWER_KEY) return;
    // Another tab made the change, so its value wins over ours.
    lowPowerPref.resetSession();
    applyPerformanceTier();
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(LOW_POWER_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * The user (Data Saver) or the link itself (slow-2g / 2g) has said bytes are
 * expensive. This is the one gate speculative network work checks by name —
 * the app-shell idle warm-up and the precache chunk sweep — rather than each
 * restating the `navigator.connection` shape. It is deliberately narrower
 * than the minimal tier: a low-memory tablet on fast Wi-Fi still warms its
 * route shells, and a capable phone on 2g still keeps its motion.
 */
export function isDataSaverConnection(): boolean {
  if (typeof navigator === "undefined") return false;
  const connection = (navigator as Navigator & {
    connection?: { effectiveType?: string; saveData?: boolean };
  }).connection;
  return (
    connection?.saveData === true ||
    connection?.effectiveType === "slow-2g" ||
    connection?.effectiveType === "2g"
  );
}

/**
 * Which tier this device starts on. It is a starting point, not a verdict: the
 * user's own switches beat it (see motion.ts and blur-effects.ts), and Low
 * Power Mode is a manual override that forces the lowest tier.
 *
 * One weak signal is not enough to demote a device. Four cores used to mean
 * "constrained" on its own, which caught every ordinary four-core laptop; a
 * tier now needs a second signal, or one unambiguous one (a data saver, a slow
 * connection, the known low-end tablet, or Low Power Mode).
 */
export function getPerformanceTier(): PerformanceTier {
  if (typeof navigator === "undefined") return "full";
  if (isLowPowerModeEnabled()) return "minimal";

  const nav = navigator as Navigator & { deviceMemory?: number };
  const constrainedNetwork = isDataSaverConnection();
  const lowMemory = nav.deviceMemory !== undefined && nav.deviceMemory <= 2;
  const fewCores = nav.hardwareConcurrency !== undefined && nav.hardwareConcurrency <= 4;
  // Firefox on Android does not expose deviceMemory. Use the model string for
  // the known Galaxy Tab A 10.1 (SM-T580/T585) target, plus low memory on an
  // Android tablet. Unknown tablets stay on their signals, not their form.
  const userAgent = nav.userAgent ?? "";
  const isAndroidTablet =
    typeof window !== "undefined" &&
    /Android/i.test(userAgent) &&
    nav.maxTouchPoints > 0 &&
    Math.min(window.innerWidth, window.innerHeight) >= 600;
  const knownLowEndAndroidTablet = isAndroidTablet && /\bSM-T58[05]\b/i.test(userAgent);
  const weakAndroidTablet = isAndroidTablet && lowMemory;

  // Unambiguous signals: the device is telling us it is short on resources.
  if (constrainedNetwork || knownLowEndAndroidTablet) return "minimal";
  // Two weak signals together are enough.
  if (lowMemory && fewCores) return "minimal";
  if (lowMemory || weakAndroidTablet) return "balanced";
  return "full";
}

/** The lowest tier: no speculative work, no expensive effects. */
export function isConstrainedDevice(): boolean {
  return getPerformanceTier() === "minimal";
}

/**
 * Whether this device can afford the expensive visual effects: backdrop blur,
 * snapshot view transitions, layered shadows. Motion itself is not on this list
 * — every tier moves.
 */
export function allowsExpensiveEffects(): boolean {
  return getPerformanceTier() === "full";
}

/**
 * Whether speculative work (route prefetch, overlay warm-up, chunk precache,
 * the realtime socket) is worth its cost. Deliberately separate from the motion
 * gates: a future "keep motion on a weak device" choice must not switch the
 * socket back on as a side effect.
 */
export function canSpeculate(): boolean {
  return getPerformanceTier() !== "minimal";
}

/**
 * Mirror the tier onto `<html data-perf="full|balanced|minimal">`. One
 * attribute, one source of truth: every CSS rule and every JS gate reads this
 * rather than a pair of attributes that could disagree.
 */
export function applyPerformanceTier(): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-perf", getPerformanceTier());
}
