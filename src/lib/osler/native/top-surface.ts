"use client";

import * as React from "react";

/**
 * The colour of whatever surface sits at the very top of the screen.
 *
 * The iOS status-bar blur workaround (src/lib/osler/native/ios-pwa-blur.ts)
 * appends a fixed strip over the unusable status-bar band, and that strip has to
 * be painted in the colour of the surface it covers. It used to guess: CSS rules
 * keyed on `html:has(.uworld-experience)` painted it UWorld blue whenever a
 * runner existed anywhere in the tree, and `--uworld-bar` was never declared, so
 * the rule silently fell back to a literal. Both are gone: the surface publishes
 * its own resolved colour here and the strip reads only that.
 *
 * Publishing reads the surface's computed background rather than a token or a
 * literal, so a theme, a dark variant or a reverse-colour variant is picked up
 * without a second rule to keep in sync.
 */

const TOP_SURFACE_VAR = "--osler-top-surface";

/** Publish a colour for the top strip, or clear it so the strip falls back. */
export function publishTopSurfaceColor(color: string | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (color) root.style.setProperty(TOP_SURFACE_VAR, color);
  else root.style.removeProperty(TOP_SURFACE_VAR);
}

/**
 * Read the colour a surface actually resolved to. A transparent surface has no
 * colour of its own (a header over the page background is one case), so the
 * walk up to the first ancestor with a visible background is what the eye sees
 * through it.
 */
export function resolvedSurfaceColor(el: HTMLElement | null): string | null {
  if (!el || typeof window === "undefined") return null;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const color = window.getComputedStyle(node).backgroundColor;
    if (!color) continue;
    if (color === "transparent") continue;
    // rgba(0, 0, 0, 0) is what Safari reports for a transparent background.
    if (/^rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(color)) continue;
    return color;
  }
  return null;
}

/**
 * Publish the colour of `ref`'s surface for as long as it is mounted, and again
 * whenever the surface changes underneath it: `deps` is the caller's list of
 * things that can change the colour (a dark-mode flag, a reverse-colour flag, a
 * theme), so switching theme while the surface stays mounted repaints the strip
 * instead of leaving the old colour behind.
 *
 * The cleanup clears the variable rather than restoring a previous value: the
 * surface that publishes next owns the strip, and a stale colour from a surface
 * that is gone is exactly the bug this replaces.
 */
export function useTopSurfaceColor(
  ref: React.RefObject<HTMLElement | null>,
  deps: React.DependencyList,
): void {
  React.useEffect(() => {
    const publish = () => publishTopSurfaceColor(resolvedSurfaceColor(ref.current));
    publish();
    // A theme or dark-mode flip changes the class on <html>, not this component's
    // props: without this the strip keeps the colour it was mounted with. The
    // observer watches attributes only, never `style`, because publishing writes
    // inline style and would otherwise wake itself in a loop.
    const observer =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(publish);
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });
    return () => {
      observer?.disconnect();
      publishTopSurfaceColor(null);
    };
  }, deps);
}
