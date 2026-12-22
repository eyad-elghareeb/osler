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
 *
 * ARMS ONCE, AND ONLY IF THE ELEMENT IS THERE YET. The effect reads
 * `splitRef.current` and returns early when it is null, and a ref assignment
 * does not re-run an effect — so if the element this armed on is ever replaced
 * while `enabled` stays true, the reveal is dead until the setting is toggled
 * off and on, with no error and nothing to see but a sidebar that stops
 * responding. Today that is out of reach through the UI: the proximity toggle
 * only renders once the split is on (quiz-settings-panel gates it on
 * explanationMode === "split"), so the container always exists first. Keep it
 * that way. Any extraction of this hook, or any change that can mount the
 * split container after the setting is already on, makes the shape reachable —
 * the fix is to re-arm when the ref populates (state, not a bare ref), not to
 * add a second listener.
 *
 * THE ACOL REF MUST BE ATTACHED FROM MOUNT. The column is a Motion.div, and
 * framer-motion hydrates an external ref only from the ref it mounts with —
 * passing `ref={enabled ? acolRef : undefined}` means the ref object that
 * appears when the setting flips on is never assigned, `acolRef.current`
 * stays null, and onMove returns before expanding: the column sits at the
 * 36px rail forever while the manual toggle still works (measured in the UI
 * suite, data-prox=folded with the pointer inside the band). Pass the ref
 * unconditionally; while disabled this hook reads nothing.
 *
 * THE BAND IS NARROW. EXPAND_PX is 160, and when the column is folded the acol
 * is a ~36px rail at the far edge, so on a 1400px screen the usable approach
 * band is a small target: a pointer 250px away is inside the hysteresis gap
 * (160 < dx < COLLAPSE_PX 280), where this hook deliberately neither expands
 * nor collapses. A test that approaches from the question column's own box can
 * therefore miss the band entirely and look like a broken reveal.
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

    // The pointer listener lives on window, not the split element. A pointer
    // that leaves the column for the question navigator, the header or the
    // action bar never crosses the split again, so a split-scoped listener
    // never hears it leave and the panel stays open forever (measured in the
    // UI suite: approach opened it, parking at x=30 over the navigator did
    // not fold it). onMove already judges by distance to the column, so
    // hearing every move is the same logic with no blind spot. Focus stays
    // split-scoped: focus outside the split is not this hook's business.
    if (acolMq.matches) window.addEventListener("pointermove", onMove, { passive: true });
    split.addEventListener("focusin", onFocusIn);
    split.addEventListener("focusout", onFocusOut);
    const onMqChange = (e: MediaQueryListEvent) => {
      if (e.matches) window.addEventListener("pointermove", onMove, { passive: true });
      else {
        window.removeEventListener("pointermove", onMove);
        setExpanded(true);
      }
    };
    acolMq.addEventListener("change", onMqChange);
    return () => {
      acolMq.removeEventListener("change", onMqChange);
      window.removeEventListener("pointermove", onMove);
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
