"use client";

/**
 * Apple Pencil tap fallback.
 *
 * iPadOS Safari can deliver `pointerdown`/`pointerup` with pointerType `pen`
 * but skip the synthesized `click` on interactive elements. The result is a
 * pencil tap that looks like it lands but never activates a button. This
 * provider watches for exactly that case: a short, stationary pen press on an
 * interactive element with no following click. It then calls `.click()` on
 * that element once.
 *
 * It is deliberately narrow: mouse, touch, keyboard and drags are untouched,
 * and a native click arriving within the window cancels the fallback, so no
 * action ever double-fires.
 */

import * as React from "react";

const INTERACTIVE =
  'button, a[href], [role="button"], [role="tab"], input:not([type="hidden"]), select, textarea, label, summary, [tabindex]:not([tabindex="-1"])';
const IGNORE = '[data-no-pen-tap], [role="separator"], input[type="range"]';
const MAX_MOVE_PX = 14;
const MAX_TAP_MS = 800;
const NATIVE_CLICK_WAIT_MS = 600;

interface PendingTap {
  pointerId: number;
  x: number;
  y: number;
  startedAt: number;
  target: HTMLElement;
  sawClick: boolean;
}

export function PenTapProvider({ children }: { children: React.ReactNode }) {
  React.useEffect(() => {
    // Installed everywhere, but gated per event by `pointerType === "pen"`.
    // Mouse, touch and keyboard never reach the fallback; a native click
    // within the window cancels it. Previous PWA-only gating left Safari tabs
    // and other installed contexts without Pencil tap support.
    let pending: PendingTap | null = null;
    // Keep every tap in the window reachable: the native `click` arrives
    // AFTER pointerup, so mutating only `pending` would miss it.
    const activeTaps = new Set<PendingTap>();
    const timers = new Set<number>();

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== "pen" || e.button !== 0 || e.defaultPrevented) return;
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>(INTERACTIVE) : null;
      if (!el || el.closest(IGNORE)) return;
      const tap: PendingTap = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        startedAt: Date.now(),
        target: el,
        sawClick: false,
      };
      pending = tap;
      activeTaps.add(tap);
    };

    const onClickCapture = () => {
      for (const tap of activeTaps) tap.sawClick = true;
    };

    const onPointerUp = (e: PointerEvent) => {
      const tap = pending;
      pending = null;
      if (!tap || e.pointerId !== tap.pointerId) return;
      if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > MAX_MOVE_PX) {
        activeTaps.delete(tap);
        return;
      }
      if (Date.now() - tap.startedAt > MAX_TAP_MS) {
        activeTaps.delete(tap);
        return;
      }

      const timer = window.setTimeout(() => {
        timers.delete(timer);
        activeTaps.delete(tap);
        if (tap.sawClick || !tap.target.isConnected) return;
        tap.target.click();
      }, NATIVE_CLICK_WAIT_MS);
      timers.add(timer);
    };

    const onPointerCancel = () => {
      pending = null;
      activeTaps.clear();
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerCancel, true);
    // A real click (native or from an existing fast-path handler) wins.
    document.addEventListener("click", onClickCapture, true);

    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerCancel, true);
      document.removeEventListener("click", onClickCapture, true);
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, []);

  return <>{children}</>;
}
