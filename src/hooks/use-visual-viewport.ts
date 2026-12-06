"use client";

import * as React from "react";

/**
 * Visual-viewport geometry for iOS keyboard handling.
 *
 * `interactive-widget=resizes-content` is WebKit bug 259770 — it is NOT
 * implemented in Safari. `dvh` therefore stays at the layout viewport when
 * the keyboard opens, and bottom-pinned UI is covered. visualViewport is the
 * only reliable signal. Following the ios-keyboard-viewport skill, we publish
 * the visible rectangle `--vv-height` / `--vv-top` and the obscured space
 * `--vv-bottom`; `--osler-keyboard-height` is kept as the consumer-facing name.
 *
 * Delay samples after focus/blur/orientation because WebKit settles the
 * keyboard asynchronously. Updates are rAF-throttled and ignored while
 * pinch-zoomed (scale > 1), so a zoomed dialog never chases the user.
 */
export function useVisualViewportHeight(): void {
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    const viewport = window.visualViewport;
    let frame = 0;
    const settleTimers = new Set<number>();

    const isEditable = (el: Element | null): boolean => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.isContentEditable) return true;
      return el.matches(
        "textarea, input:not([type]), input[type='text'], input[type='search'], " +
        "input[type='email'], input[type='url'], input[type='tel'], " +
        "input[type='password'], input[type='number']",
      );
    };

    const update = () => {
      frame = 0;
      if (viewport && viewport.scale > 1) return;
      const height = viewport?.height ?? window.innerHeight;
      const top = viewport?.offsetTop ?? 0;
      const layoutHeight = window.innerHeight;
      const bottom = Math.max(0, Math.round(layoutHeight - height - top));
      const keyboardOpen = isEditable(document.activeElement) && bottom > 150;
      root.style.setProperty("--vv-height", `${height}px`);
      root.style.setProperty("--vv-top", `${top}px`);
      root.style.setProperty("--vv-bottom", `${bottom}px`);
      root.style.setProperty("--vv-layout-height", `${layoutHeight}px`);
      root.style.setProperty("--osler-keyboard-height", `${bottom}px`);
      root.style.setProperty("--keyboard-open", keyboardOpen ? "1" : "0");
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const scheduleSettled = () => {
      schedule();
      for (const delay of [50, 150, 300]) {
        const timer = window.setTimeout(() => {
          settleTimers.delete(timer);
          schedule();
        }, delay) as number;
        settleTimers.add(timer);
      }
    };

    update();
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", scheduleSettled);
    window.addEventListener("pageshow", schedule);
    document.addEventListener("focusin", scheduleSettled);
    document.addEventListener("focusout", scheduleSettled);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      settleTimers.forEach((timer) => window.clearTimeout(timer));
      settleTimers.clear();
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", scheduleSettled);
      window.removeEventListener("pageshow", schedule);
      document.removeEventListener("focusin", scheduleSettled);
      document.removeEventListener("focusout", scheduleSettled);
      for (const name of [
        "--vv-height", "--vv-top", "--vv-bottom", "--vv-layout-height",
        "--osler-keyboard-height", "--keyboard-open",
      ]) root.style.removeProperty(name);
    };
  }, []);
}
