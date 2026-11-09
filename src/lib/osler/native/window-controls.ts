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
 * on <html> so CSS can shape the chrome. The measured corner-column widths
 * ship as CSS custom properties (see globals.css): --osler-controls-w on
 * the right and --osler-controls-left when the platform mirrors the
 * controls, each with an env(titlebar-area-*) fallback in the stylesheet.
 * On unsupported browsers (non-Chromium, or installed as a plain tab)
 * everything here is inert.
 */

interface WindowControlsOverlay {
  visible: boolean;
  addEventListener(type: "geometrychange", listener: () => void): void;
  removeEventListener(type: "geometrychange", listener: () => void): void;
}

type OverlayWithRect = WindowControlsOverlay & {
  getTitlebarAreaRect?: () => DOMRect | undefined;
};

function readOverlay(): OverlayWithRect | undefined {
  if (typeof window === "undefined") return undefined;
  const nav = window.navigator as unknown as { windowControlsOverlay?: OverlayWithRect };
  return nav.windowControlsOverlay;
}

export function isWindowControlsOverlaySupported(): boolean {
  return readOverlay() !== undefined;
}

export function readWindowControlsOverlayVisible(): boolean {
  return readOverlay()?.visible ?? false;
}

/**
 * The overlay hides while the document is fullscreen (the PWA owns every
 * pixel; no caption UI floats over it — same guidance as the web.dev
 * article's "UI considerations"). Chromium leaves `visible` untouched on
 * the platform, so the flag is ORed down here and restored on exit.
 */
export function publicationEffectiveVisible(overlayVisible: boolean): boolean {
  const fullscreen = typeof document !== "undefined" && !!document.fullscreenElement;
  return overlayVisible && !fullscreen;
}

/** Publish the data-wco flag on <html> and resolve once the listener is live. */
export function applyWindowControlsOverlayFlag(visible: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.wco = visible ? "on" : "off";
}

function clearControlsVars(root: HTMLElement): void {
  root.style.removeProperty("--osler-controls-w");
  root.style.removeProperty("--osler-controls-left");
  delete root.dataset.wcoLeft;
}

/**
 * Publishes the JS-measured widths of the corner column(s) Chromium
 * reserves for its own UI. env(titlebar-area-x/width) describe the
 * draggable span; the caption cluster (extensions/bookmark/⋮ menu icons
 * NEXT to the three window buttons) is wider than the window-controls
 * rect alone, which under-reserves and lets the native controls cover the
 * bars' tools. getTitlebarAreaRect() returns the viewport-relative
 * draggable rect, so each exclusion is `viewportEdge − dragSpanEdge`:
 * right-side controls → innerWidth − rect.right, and mirrored platforms
 * → rect.x on the left. Either side's var is REMOVED when that side has
 * no exclusion, so the stylesheet's env fallback takes over cleanly.
 */
function publishControlsGeometry(overlay: OverlayWithRect, root: HTMLElement): void {
  try {
    const rect = overlay.getTitlebarAreaRect?.();
    if (!rect) return;
    const w = Math.ceil(Math.max(0, window.innerWidth - rect.right));
    const l = Math.ceil(Math.max(0, rect.x));
    if (w > 0) root.style.setProperty("--osler-controls-w", `${w}px`);
    else root.style.removeProperty("--osler-controls-w");
    // The left reservation rides its own flag (CSS [data-wco-left]) so
    // right-side platforms keep the bars' own left padding untouched.
    if (l > 0) {
      root.style.setProperty("--osler-controls-left", `${l}px`);
      root.dataset.wcoLeft = "on";
    } else {
      root.style.removeProperty("--osler-controls-left");
      delete root.dataset.wcoLeft;
    }
  } catch {
    // ignore — the env(titlebar-area-*) calc fallback stays in place
  }
}

export function subscribeWindowControlsOverlay(listener: (visible: boolean) => void): () => void {
  const overlay = readOverlay();
  if (!overlay) {
    // Inert everywhere WCO is unavailable; unflag defensively in case a
    // previous build left the attribute or vars on <html>.
    applyWindowControlsOverlayFlag(false);
    clearControlsVars(document.documentElement);
    return () => undefined;
  }
  let overlayVisible = overlay.visible;
  const emit = () => {
    const effective = publicationEffectiveVisible(overlayVisible);
    applyWindowControlsOverlayFlag(effective);
    const root = document.documentElement;
    if (effective) publishControlsGeometry(overlay, root);
    else clearControlsVars(root);
    listener(effective);
  };
  const onGeometryChange = () => {
    overlayVisible = overlay.visible;
    emit();
  };
  const onFullscreenChange = () => emit();
  document.addEventListener("fullscreenchange", onFullscreenChange);
  emit();
  overlay.addEventListener("geometrychange", onGeometryChange);
  return () => {
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    overlay.removeEventListener("geometrychange", onGeometryChange);
    applyWindowControlsOverlayFlag(false);
    clearControlsVars(document.documentElement);
  };
}

/**
 * The CSS color variable whose value should paint the OS title-bar strip,
 * while some surface owns the window's top edge (set by useTitlebarTheme,
 * cleared on its cleanup). The theme provider consults it so a theme
 * switch mid-ownership re-tints the strip to the OWNING surface instead
 * of unconditionally resetting it to --background.
 */
let activeTitlebarThemeVar: string | null = null;

export function getActiveTitlebarThemeVar(): string | null {
  return activeTitlebarThemeVar;
}

export function setActiveTitlebarThemeVar(cssVar: string | null): void {
  activeTitlebarThemeVar = cssVar;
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
