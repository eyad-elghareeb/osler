"use client";

import * as React from "react";

/**
 * Registers a bottom-pinned bar so floating surfaces can rest above it.
 *
 * THE RULE (AGENTS.md, "Floating surfaces"): a floating surface rests ABOVE the
 * pinned bar, never on top of a control in it. Anything fixed to the viewport
 * bottom — the toast viewport, the shortcut hint, a floating pill — offsets by
 * `--osler-float-bottom` instead of assuming the bottom edge is free.
 *
 * A bar can be `position: fixed` (the phone tab bar) or the last in-flow child
 * of a full-height column (the quiz action bar, the exam runner's `.rt-bot`);
 * either way it owns the bottom edge, so it registers here. Heights add up
 * across live bars, and a bar that is hidden measures 0 and drops out — so a
 * view switch can never leave a stale height behind.
 */
const liveBars = new Map<symbol, number>();
let published: number | null = null;

function publish(): void {
  const root = document.documentElement;
  // The highest top edge wins, not the sum of heights: bars sit at
  // different bottom offsets (the capsule at safe+8, the export bar at
  // safe+64), and summing heights alone left the floating pill 28px
  // over the export bar's Generate button on a safe-area phone.
  let total = 0;
  for (const edge of liveBars.values()) total = Math.max(total, edge);
  if (total === published) return;
  published = total;
  if (total > 0) root.style.setProperty("--osler-pinned-bottom", `${total}px`);
  else root.style.removeProperty("--osler-pinned-bottom");
}

export function usePinnedBottomBar<T extends HTMLElement>(
  ref: React.RefObject<T | null>,
): void {
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const key = Symbol("pinned-bottom-bar");
    const measure = () => {
      // Layout height, not the painted rect: a bar may animate a scale on
      // scroll (the tab bar collapses to 0.94), and a transformed measurement
      // would shrink the offset the surface rests on.
      const height = el.offsetHeight;
      const style = getComputedStyle(el);
      const offset = style.position === "fixed" ? Number.parseFloat(style.bottom) || 0 : 0;
      if (height > 0) liveBars.set(key, height + offset);
      else liveBars.delete(key);
      publish();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // A bar that swaps with a breakpoint (the quiz's desktop row at lg, the
    // touch row below it) changes visibility without any React render, and a
    // resize listener alone measures before the media query has re-laid out —
    // so the incoming bar reads 0 and a floating surface lands on it. Measure
    // again on the next frame, after layout settles.
    let frame = 0;
    const measureSettled = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = 0;
          measure();
        });
      });
    };
    window.addEventListener("resize", measureSettled);
    window.addEventListener("orientationchange", measureSettled);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("resize", measureSettled);
      window.removeEventListener("orientationchange", measureSettled);
      liveBars.delete(key);
      publish();
    };
  }, [ref]);
}
