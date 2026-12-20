"use client";

import * as React from "react";

/**
 * Covered content stops - the framer half.
 *
 * globals.css pauses CSS animations under an open modal with
 * animation-play-state, but that property does not reach a Web Animation, so
 * every framer animation in the page would keep running behind the overlay.
 * The same rule is applied here through the Web Animations API, which does
 * reach them.
 *
 * Paused, not cancelled: each animation is paused where it is and played again
 * on close, so the page comes back on the same frame - no restart, no jump, and
 * nothing unmounted.
 *
 * Scoped to the covered page subtree. Modals are portalled to <body> and the
 * chrome (top bar, tab capsule) sits outside .osler-page: those are still on
 * screen, and going inert is for what is covered, not for what is visible.
 *
 * Refcounted, because surfaces nest: closing one modal must not resume the page
 * while another is still up.
 */
let pauseCount = 0;

function pageAnimations(): Animation[] {
  if (typeof document === "undefined" || !document.getAnimations) return [];
  const page = document.querySelector(".osler-page");
  if (!page) return [];
  return document.getAnimations().filter((a) => {
    // KeyframeEffect carries the target; the base type does not.
    const target = (a.effect as KeyframeEffect | null)?.target;
    return !!target && page.contains(target as Node);
  });
}

export function useCoveredMotionPause(open: boolean): void {
  React.useEffect(() => {
    if (!open) return;
    pauseCount += 1;
    const paused = pageAnimations();
    for (const a of paused) {
      if (a.playState === "running") a.pause();
    }
    return () => {
      pauseCount = Math.max(0, pauseCount - 1);
      if (pauseCount > 0) return;
      for (const a of paused) {
        if (a.playState === "paused") a.play();
      }
    };
  }, [open]);
}
