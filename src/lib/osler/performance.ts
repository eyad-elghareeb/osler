import { createBooleanPref } from "@/lib/osler/prefs";

export type PerformanceTier = "constrained" | "standard";

/**
 * iOS does not expose Low Power Mode to web apps. This manual switch lets an
 * iOS user apply the same conservative tier used for constrained devices:
 * fewer shadows/animations, no speculative precache and no realtime socket.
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
  if (typeof window === "undefined") return false;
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
 * Conservative client-side capability check. These values are deliberately
 * used only to postpone speculative work; interaction and feature access are
 * never withheld. Four-core / 2 GB Android tablets therefore stay responsive
 * while current phones and desktops retain the eager offline experience.
 */
export function getPerformanceTier(): PerformanceTier {
  if (typeof navigator === "undefined") return "standard";
  if (isLowPowerModeEnabled()) return "constrained";

  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: {
      effectiveType?: string;
      saveData?: boolean;
    };
  };
  const connection = nav.connection;
  const constrainedNetwork =
    connection?.saveData === true ||
    connection?.effectiveType === "slow-2g" ||
    connection?.effectiveType === "2g";
  const constrainedHardware =
    (nav.hardwareConcurrency !== undefined && nav.hardwareConcurrency <= 4) ||
    (nav.deviceMemory !== undefined && nav.deviceMemory <= 2);
  // Firefox on Android does not expose deviceMemory. Use the model string for
  // the known Galaxy Tab A 10.1 (SM-T580/T585) target, plus independently
  // reported low memory/core counts. Unknown Android tablets stay standard so
  // capable tablets keep their full motion and prefetch experience.
  const userAgent = nav.userAgent ?? "";
  const isAndroidTablet =
    /Android/i.test(userAgent) &&
    nav.maxTouchPoints > 0 &&
    Math.min(window.innerWidth, window.innerHeight) >= 600;
  const knownLowEndAndroidTablet = /\bSM-T58[05]\b/i.test(userAgent);
  const constrainedAndroidTablet =
    isAndroidTablet &&
    (knownLowEndAndroidTablet ||
      (nav.deviceMemory !== undefined && nav.deviceMemory <= 2) ||
      (nav.hardwareConcurrency !== undefined && nav.hardwareConcurrency <= 4));

  return constrainedNetwork || constrainedHardware || constrainedAndroidTablet
    ? "constrained"
    : "standard";
}

export function isConstrainedDevice(): boolean {
  return getPerformanceTier() === "constrained";
}

/** Keep CSS and View Transition fallbacks in sync with the warm-up policy. */
export function applyPerformanceTier(): void {
  if (typeof document === "undefined") return;
  if (isConstrainedDevice()) document.documentElement.setAttribute("data-perf", "low");
  else document.documentElement.removeAttribute("data-perf");
}
