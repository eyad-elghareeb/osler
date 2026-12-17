/**
 * iOS 27 installed-PWA top blur workaround — user-facing control.
 *
 * The strip itself is created pre-paint by IOS_PWA_BLUR_FIX_SCRIPT in the
 * root layout. This module owns the persisted opt-out and is the only place
 * that tears the strip down / puts it back at runtime.
 *
 * Everything here is a no-op unless `navigator.standalone === true`, which
 * is Apple-only and true only for a Home Screen installed PWA. Android,
 * desktop and iOS Safari tabs are never touched.
 */

import { createBooleanPref } from "@/lib/osler/prefs";

const FIX_KEY = "osler-ios-pwa-blur-fix-enabled";
const FIX_EVENT = "osler-ios-pwa-blur-fix-changed";
const STRIP_CLASS = "osler-ios-pwa-blur-fix";

const fixPref = createBooleanPref({ key: FIX_KEY, fallback: true });

export function isIosStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  return (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
}

export function isIosPwaBlurFixEnabled(): boolean {
  if (typeof window === "undefined") return true;
  return fixPref.get();
}

/** Idempotent DOM publication — mirror of the pre-paint layout script. */
export function applyIosPwaBlurFix(enabled: boolean): void {
  if (typeof document === "undefined" || !isIosStandalonePwa()) return;
  const html = document.documentElement;
  const existing = document.querySelector<HTMLElement>(`.${STRIP_CLASS}`);

  if (enabled) {
    if (!existing) {
      const el = document.createElement("div");
      el.className = STRIP_CLASS;
      el.setAttribute("aria-hidden", "true");
      // Keep the same parent as the pre-paint script so toggling never
      // reparents the node and the html:has() theme coupling stays live.
      html.appendChild(el);
    }
    html.dataset.iosPwaBlurFix = "on";
  } else {
    existing?.remove();
    delete html.dataset.iosPwaBlurFix;
  }
}

/**
 * Apply the switch. Returns false when the browser refused to store it — the
 * strip still comes and goes for this session, but Settings has to say so.
 */
export function setIosPwaBlurFixEnabled(enabled: boolean): boolean {
  if (typeof window === "undefined") return false;
  const persisted = fixPref.set(enabled);
  applyIosPwaBlurFix(enabled);
  window.dispatchEvent(new CustomEvent(FIX_EVENT));
  return persisted;
}

export function subscribeIosPwaBlurFix(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(FIX_EVENT, listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== FIX_KEY) return;
    // Another tab made the change, so its value wins over ours.
    fixPref.resetSession();
    applyIosPwaBlurFix(isIosPwaBlurFixEnabled());
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(FIX_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}
