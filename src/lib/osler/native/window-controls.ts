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

export function subscribeWindowControlsOverlay(listener: (visible: boolean) => void): () => void {
  const overlay = readOverlay();
  if (!overlay) {
    // Inert everywhere WCO is unavailable; unflag defensively in case a
    // previous build left the attribute on <html>.
    applyWindowControlsOverlayFlag(false);
    return () => undefined;
  }
  const onGeometryChange = () => {
    applyWindowControlsOverlayFlag(overlay.visible);
    listener(overlay.visible);
  };
  applyWindowControlsOverlayFlag(overlay.visible);
  listener(overlay.visible);
  overlay.addEventListener("geometrychange", onGeometryChange);
  return () => {
    overlay.removeEventListener("geometrychange", onGeometryChange);
    applyWindowControlsOverlayFlag(false);
  };
}
