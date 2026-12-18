"use client";

import { readLocal } from "@/lib/osler/local";
import { createAppUpdateTracker } from "@/lib/osler/app-update-tracker";
import * as React from "react";

import { startBackgroundPrecaching, initBackgroundSyncListeners } from "@/lib/osler/precache";

/**
 * Registers the service worker at `/sw.js` and manages lightweight active-route
 * precaching and silent recaching on updates.
 *
 * The SW is built separately by `scripts/build-sw.js` (esbuild) into
 * `public/sw.js` before `next build` runs. This avoids the
 * `@serwist/turbopack` integration which doesn't support
 * `output: "export"`.
 *
 * Every build stamps sw.js with a fresh build id (byte-diff → browser
 * update detection), and this provider re-checks for updates hourly and
 * whenever the tab becomes visible, so a deploy activates without the
 * user having to navigate twice.
 *
 * Registration is deferred until after the page is interactive to avoid
 * competing with first-paint network requests, followed by silent idle precaching.
 *
 * When a deploy lands while the app is open, the new worker activates
 * (skipWaiting) but this page keeps running the old JS — so the provider
 * tracks the worker's build id and fires `APP_UPDATE_EVENT` when a newer
 * build takes control, letting the shell prompt for a reload.
 */
export const APP_UPDATE_EVENT = "osler-app-update-available";

/**
 * Ask WebKit/Chromium to treat this origin's storage as persistent.
 *
 * Safari's Intelligent Tracking Prevention deletes ALL script-writable
 * storage (IndexedDB, localStorage, Cache API — i.e. progress, notes and
 * downloaded packs) for sites not used in 7 days of browser use, and iOS
 * evicts under storage pressure. `persist()` is best-effort (Safari grants it
 * for installed web apps and engaged sites) and costs nothing when refused.
 */
async function requestPersistentStorage(): Promise<void> {
  try {
    const storage = navigator.storage;
    if (!storage?.persist || !storage.persisted) return;
    if (await storage.persisted()) return;
    await storage.persist();
  } catch {
    // unsupported or blocked — non-fatal
  }
}

export function SerwistProvider({ children }: { children: React.ReactNode }) {
  // Decides when to say "a deploy landed": once when the build changes, and
  // once more the next time the tab is visible, because a 30-second toast is
  // easy to miss and nothing else would tell the student they are on old code.
  const updateTrackerRef = React.useRef<ReturnType<typeof createAppUpdateTracker> | null>(null);
  if (updateTrackerRef.current === null) updateTrackerRef.current = createAppUpdateTracker();

  React.useEffect(() => {
    if (typeof window === "undefined") return;

    // Attach listeners for background controller and content changes
    initBackgroundSyncListeners();

    if (!("serviceWorker" in navigator)) return;
    // Register in production by default, or in development if enabled via flag/param/storage
    // Only evaluated outside production, and storage access is guarded:
    // Safari throws SecurityError from `localStorage` when "Block All Cookies"
    // or Lockdown Mode is on, which used to abort this whole effect in
    // production and leave the service worker unregistered.
    if (process.env.NODE_ENV !== "production") {
      let enableInDev = process.env.NEXT_PUBLIC_ENABLE_SW === "true" || window.location.search.includes("sw=1");
      if (!enableInDev) {
        try {
          enableInDev = readLocal("osler-dev-sw") === "true";
        } catch {
          // storage blocked — treat as disabled
        }
      }
      if (!enableInDev) return;
    }

    let registration: ServiceWorkerRegistration | null = null;
    let updateTimer: number | null = null;
    let cancelled = false;
    const update = () => {
      void registration?.update().catch(() => {});
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      // Second chance for the one prompt a student may have missed. The
      // tracker allows it once per build id, so switching tabs does not nag.
      if (updateTrackerRef.current?.noteVisible()) {
        window.dispatchEvent(new CustomEvent(APP_UPDATE_EVENT));
      }
      update();
    };

    // Ask the controlling worker for its build id; when a newer build
    // takes control mid-session, tell the shell so it can prompt for a
    // reload instead of running stale code.
    const querySwBuild = () => {
      try {
        const ctrl = navigator.serviceWorker.controller;
        if (!ctrl || cancelled) return;
        const onMsg = (e: MessageEvent) => {
          if ((e.data as { type?: string })?.type !== "SW_BUILD") return;
          navigator.serviceWorker.removeEventListener("message", onMsg);
          const id = (e.data as { buildId?: unknown }).buildId;
          if (typeof id !== "string" || !id) return;
          if (updateTrackerRef.current?.noteBuild(id)) {
            window.dispatchEvent(new CustomEvent(APP_UPDATE_EVENT));
          }
        };
        navigator.serviceWorker.addEventListener("message", onMsg);
        ctrl.postMessage({ type: "GET_SW_BUILD" });
      } catch {
        // ignore — update detection is best-effort
      }
    };

    const register = () => {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .then((reg) => {
          if (cancelled) return;
          registration = reg;
          updateTimer = window.setInterval(update, 60 * 60 * 1000);
          document.addEventListener("visibilitychange", onVisibilityChange);
          querySwBuild();
          navigator.serviceWorker.addEventListener("controllerchange", querySwBuild);
          // Existing installations already control this page. Fresh installs
          // trigger controllerchange and use the listener initialized above.
          void startBackgroundPrecaching();
          void requestPersistentStorage();
        })
        .catch((err) => {
          // Don't crash the app if SW registration fails — the app still
          // works as a regular website without offline support.
          console.warn("[serwist] registration failed:", err);
        });
    };

    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });

    return () => {
      cancelled = true;
      if (updateTimer !== null) window.clearInterval(updateTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("load", register);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("controllerchange", querySwBuild);
      }
    };
  }, []);

  return <>{children}</>;
}
