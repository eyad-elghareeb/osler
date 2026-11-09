import * as React from "react";
import { haptic } from "@/lib/osler/native";

/**
 * Mouse-proximity explanation sidebar (desktop split mode, opt-in quiz setting).
 *
 * Arms only on viewports ≥1024px with a real hover-capable pointer — coarse or
 * small viewports stack the split into tabs, where a self-folding sidebar makes
 * no sense and touch drives the column with the manual toggle instead.
 *
 * Mechanics (single listener per surface, rAF-throttled):
 * - Pointer within EXPAND_PX of the explanation column's horizontal band
 *   (and vertically inside it) → expand instantly.
 * - Pointer beyond COLLAPSE_PX sustained for COLLAPSE_DELAY → fold to the rail.
 *   The gap between thresholds is hysteresis, the delay keeps reading flicker
 *   away from the column edge.
 * - Focus travelling into the column expands it; focus leaving collapses —
 *   keyboard users get the same affordance as the mouse.
 * Everything strips itself when `enabled` flips off; off is also the shipped
 * default, so an untouched install pays zero listeners.
 */

const PROXIMITY_MQ = "(min-width: 1024px) and (hover: hover) and (pointer: fine)";
const EXPAND_PX = 160;
/** Zero PX-distance at the rail edge lands inside the band (dx = 0). */
const COLLAPSE_PX = 280;
const COLLAPSE_DELAY = 800;

export function useProximitySidebar(
  enabled: boolean,
  splitRef: React.RefObject<HTMLElement | null>,
  acolRef: React.RefObject<HTMLElement | null>,
) {
  const [expanded, setExpanded] = React.useState(false);
  const expandedRef = React.useRef(expanded);
  expandedRef.current = expanded;
  const collapseTimer = React.useRef<number | null>(null);
  const frame = React.useRef(0);

  const clearCollapse = React.useCallback(() => {
    if (collapseTimer.current != null) {
      window.clearTimeout(collapseTimer.current);
      collapseTimer.current = null;
    }
  }, []);

  const scheduleCollapse = React.useCallback(() => {
    if (collapseTimer.current != null) return;
    collapseTimer.current = window.setTimeout(() => {
      collapseTimer.current = null;
      if (expandedRef.current) setExpanded(false);
    }, COLLAPSE_DELAY);
  }, []);

  const expand = React.useCallback(() => {
    clearCollapse();
    if (!expandedRef.current) setExpanded(true);
  }, []);

  React.useEffect(() => {
    if (!enabled) {
      setExpanded(false);
      clearCollapse();
      return;
    }
    const acolMq = window.matchMedia(PROXIMITY_MQ);
    // Fine pointer drives fold/unfold by proximity; coarse pointers (touch
    // tablets) start expanded and use the manual buttons only, and a touch
    // drag's pointermove must never fold the column mid-scroll.
    setExpanded(!acolMq.matches);
    const split = splitRef.current;
    if (!split) return;

    const onMove = (e: PointerEvent) => {
      if (frame.current) return;
      frame.current = window.requestAnimationFrame(() => {
        frame.current = 0;
        const acol = acolRef.current;
        if (!acol) return;
        const r = acol.getBoundingClientRect();
        const { clientX: x, clientY: y } = e;
        if (y < r.top || y > r.bottom) {
          scheduleCollapse();
          return;
        }
        const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
        if (dx <= EXPAND_PX) expand();
        else if (dx >= COLLAPSE_PX) scheduleCollapse();
        else clearCollapse();
      });
    };
    const onFocusIn = (e: FocusEvent) => {
      const acol = acolRef.current;
      if (acol?.contains(e.target as Node)) expand();
    };
    const onFocusOut = (e: FocusEvent) => {
      const acol = acolRef.current;
      if (!acol || acol.contains(e.relatedTarget as Node)) return;
      scheduleCollapse();
    };

    if (acolMq.matches) split.addEventListener("pointermove", onMove, { passive: true });
    split.addEventListener("focusin", onFocusIn);
    split.addEventListener("focusout", onFocusOut);
    const onMqChange = (e: MediaQueryListEvent) => {
      if (e.matches) split.addEventListener("pointermove", onMove, { passive: true });
      else {
        split.removeEventListener("pointermove", onMove);
        setExpanded(true);
      }
    };
    acolMq.addEventListener("change", onMqChange);
    return () => {
      acolMq.removeEventListener("change", onMqChange);
      split.removeEventListener("pointermove", onMove);
      split.removeEventListener("focusin", onFocusIn);
      split.removeEventListener("focusout", onFocusOut);
      if (frame.current) window.cancelAnimationFrame(frame.current);
      frame.current = 0;
      clearCollapse();
    };
  }, [enabled, acolRef, splitRef, expand, scheduleCollapse, clearCollapse]);

  const toggle = React.useCallback(() => {
    haptic("selection");
    setExpanded(v => !v);
  }, []);

  return { expanded, toggle };
}
