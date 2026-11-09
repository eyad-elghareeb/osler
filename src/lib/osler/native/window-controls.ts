"use client";

/**
 * Window Controls Overlay (WCO)
 *
 * Per https://web.dev/articles/window-controls-overlay: a PWA installed
 * with `display_override: "window-controls-overlay"` draws its UI INSIDE
 * the OS title bar — the window's minimise / maximise / close controls
 * float over the viewport's top corners while our own chrome owns the
 * rest of that strip.
 *
 * `geometrychange` fires whenever the overlay appears/disappears or its
 * geometry re-sizes (user switches window mode, resizes, moves between
 * monitors). This module is framework-agnostic: subscribers get the bare
 * boolean, and `applyWindowControlsOverlayFlag` publishes data-wco="on|off"
 * on <html> so CSS can shape the chrome. The geometry itself never lives
 * in JS: bars read `env(titlebar-area-*)` directly in CSS (see globals.css),
 * reserving the OS-controls CORNER column (.osler-titlebar-safe-x) while
 * keeping their normal heights. On unsupported browsers
 * (non-Chromium, or installed as a plain tab) everything here is inert.
 */

interface WindowControlsOverlay {
  visible: boolean;
  addEventListener(type: "geometrychange", listener: () => void): void;
  removeEventListener(type: "geometrychange", listener: () => void): void;
}

function readOverlay(): WindowControlsOverlay | undefined {
  if (typeof window === "undefined") return undefined;
  const nav = window.navigator as unknown as { windowControlsOverlay?: WindowControlsOverlay };
  return nav.windowControlsOverlay;
}

export function isWindowControlsOverlaySupported(): boolean {
  return readOverlay() !== undefined;
}

export function readWindowControlsOverlayVisible(): boolean {
  return readOverlay()?.visible ?? false;
}

/** Publish the data-wco flag on <html> and resolve once the listener is live. */
export function applyWindowControlsOverlayFlag(visible: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.wco = visible ? "on" : "off";
}

/**
 * Publishes the JS-measured width of the corner column Chromium reserves
 * for its own UI. env(titlebar-area-x/width) describe only the draggable
 * span; the caption cluster (extensions/bookmark/⋮ menu icons LEFT of the
 * three window buttons) is wider than the window-controls rect alone, which
 * under-reserves and lets the native controls cover the bars' right-hand
 * tools. getTitlebarAreaRect() returns the viewport-relative draggable
 * rect, so the exclusion is: right-side controls → innerWidth − rect.right
 * (left-side platforms are not targeted — the env fallback covers them).
 */
function publishControlsWidth(overlay: WindowControlsOverlayWithRect): void {
  if (typeof document === "undefined") return;
  try {
    const rect = overlay.getTitlebarAreaRect?.();
    const w = rect ? Math.max(0, window.innerWidth - rect.right) : undefined;
    if (w === undefined) return;
    document.documentElement.style.setProperty("--osler-controls-w", `${Math.ceil(w)}px`);
  } catch {
    // ignore — the env(titlebar-area-*) calc fallback stays in place
  }
}

type WindowControlsOverlayWithRect = WindowControlsOverlay & {
  getTitlebarAreaRect?: () => DOMRect | undefined;
};

export function subscribeWindowControlsOverlay(listener: (visible: boolean) => void): () => void {
  const overlay = readOverlay() as WindowControlsOverlayWithRect | undefined;
  if (!overlay) {
    // Inert everywhere WCO is unavailable; unflag defensively in case a
    // previous build left the attribute on <html>.
    applyWindowControlsOverlayFlag(false);
    return () => undefined;
  }
  const onGeometryChange = () => {
    applyWindowControlsOverlayFlag(overlay.visible);
    publishControlsWidth(overlay);
    listener(overlay.visible);
  };
  applyWindowControlsOverlayFlag(overlay.visible);
  publishControlsWidth(overlay);
  listener(overlay.visible);
  overlay.addEventListener("geometrychange", onGeometryChange);
  return () => {
    overlay.removeEventListener("geometrychange", onGeometryChange);
    applyWindowControlsOverlayFlag(false);
  };
}

/**
 * Rewrites the PWA theme-color to the tone of the surface that currently
 * owns the window's top edge. On desktop Chromium the overlay region that
 * carries the window controls (and the standalone title bar) is painted
 * with the resolved <meta name="theme-color">; a bar whose tone differs
 * from --background (the quiz session's primary bar) therefore leaves a
 * foreign-colored patch around the native buttons. Same content-only meta
 * mutation as the theme provider's syncPwaThemeColor, so Next's metadata
 * reconciliation is untouched.
 */
export function syncTitlebarTheme(cssVar: string): void {
  if (typeof document === "undefined") return;
  const color = getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim();
  if (!color) return;
  try {
    document.head.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute("content", color));
  } catch {
    // ignore — the static fallback metas stay in place
  }
}
