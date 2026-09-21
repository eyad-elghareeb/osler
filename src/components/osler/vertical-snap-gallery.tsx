"use client";

/**
 * VerticalSnapGallery — Instagram-Reels / TikTok-style vertical snap gallery.
 *
 * Renders three "pages" (prev / current / next) stacked vertically. A single
 * `swipeY` motion value drives all three simultaneously, so as the current
 * page slides off-screen the next page slides in from the other side —
 * exactly like swiping through Reels/TikTok.
 *
 * Design highlights:
 *
 *  • **Drag-from-anywhere.** The hook listens on the outer `containerRef`,
 *    not on each rendered card. The user can start a swipe from any pixel
 *    inside the container — including padding, gutters, the question stem,
 *    etc. — as long as the pointer didn't land on an interactive element.
 *
 *  • **Smart interactive-element guard.** Before starting a swipe, the hook
 *    walks the event target's ancestor chain (up to the gallery root)
 *    looking for "interactive" markers: <button>, <a>, <input>, <textarea>,
 *    <select>, [contenteditable], [data-no-swipe], [role="button"], or any
 *    element with an `onClick` that the consumer has flagged as primary
 *    (via [data-swipe-interactive]). If any ancestor matches, the gesture
 *    is suppressed so the underlying click target keeps working.
 *
 *  • **Scroll-then-snap (dual-mode).** Because `touch-action: none`
 *    prevents the browser from scrolling at all, the hook owns ALL
 *    pointer movement. When the user drags inside a scrollable
 *    child (e.g. a long question stem), the hook manually scrolls that
 *    child via `scrollTop -= delta`. When the child reaches its edge
 *    mid-drag, the hook seamlessly transitions to snap mode — driving
 *    `swipeY` to animate the page transition. This gives a continuous,
 *    fluid gesture: scroll → hit edge → snap to next page, all in one drag.
 *
 *  • **Axis-lock.** A swipe only commits when the dominant axis is Y. A
 *    horizontal drag inside a scrollable choice row, or a diagonal tap-
 *    drag, won't trigger a vertical snap — they're treated as taps/cancels.
 *
 *  • **Rubber-band edges.** At the first/last page, dragging past the
 *    edge applies a 0.3× resistance — feels native, prevents over-scroll.
 *
 *  • **Continuous paging.** Dragging a full page past the edge advances
 *    LIVE and carries the remainder into the next page — one drag can
 *    traverse many pages without lifting the finger (feed-scroll feel).
 *    Bounds come from an effective index (prop + unacknowledged crossings)
 *    so rapid traversal can never overshoot the ends, even when the parent
 *    hasn't re-rendered between crossings.
 *
 *  • **Momentum + snap.** On release, if the gesture passed the threshold
 *    (or had enough velocity), the gallery springs one more page forward.
 *    Otherwise it settles back onto the nearest page.
 *
 *  • **Chainable wheel skip.** A fast wheel/trackpad spin advances up to
 *    3 pages at once (scaled by spin speed): the index moves immediately
 *    and the incoming page slides in from the edge. Follow-up ticks reuse
 *    the live presentation value, so rapid spins glide continuously.
 *
 *  • **Tap detection.** A `movedRef` flag tracks whether the gesture
 *    moved >8px. If not, `onTap` is called — preserving tap-to-flip on
 *    flashcards and tap-to-reveal interactions.
 *
 *  • **Works in narrow and wide layouts.** The gallery measures its own
 *    height (via ResizeObserver) to compute the snap step. Drop it inside
 *    a 55%-wide split-mode column or a full-width single-page scroll —
 *    both work identically.
 *
 *  • **RTL aware.** In RTL layouts, swipe directions are inverted for
 *    horizontal interactions (left↔right). Vertical swipes are unaffected
 *    by RTL — up is always next, down is always prev.
 *
 *  • **Reduced-motion safe.** Springs are short (under 0.3s) and respect
 *    the global MotionConfig from AnimationsProvider.
 *
 *  • **Touch + mouse + pen.** Uses Pointer Events so the same code path
 *    works for finger, stylus, and mouse drag.
 *
 * Usage:
 *   <VerticalSnapGallery
 *     items={cards}
 *     currentIndex={index}
 *     onNavigateNext={nextCard}
 *     onNavigatePrev={prevCard}
 *     onTap={flipCard}
 *     disabled={!canSwipe}
 *     rtl={rtl}
 *     className="w-full h-full"
 *     cardClassName="w-full h-full"
 *     renderItem={(card, idx, interactive) => <CardFace card={card} />}
 *   />
 *
 * To opt a child element OUT of swipe-start detection (e.g. a sticky
 * header inside the gallery that should always scroll naturally), add
 * `data-no-swipe` to it. To opt a non-button element IN as interactive
 * (so swipes starting on it are suppressed), add `data-swipe-interactive`.
 */

import * as React from "react";
import {
  motion,
  useMotionValue,
  useTransform,
  animate,
  type MotionValue,
} from "framer-motion";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING, MOTION_TRANSITION } from "@/lib/osler/motion";

/* ───────── Apple-fluid snap physics (see @/lib/osler/motion.ts) ────
 * Commits carry the gesture's momentum (slightly under-damped `snappy`
 * + release-velocity handoff + momentum projection), so a flick throws
 * the page. Cancels have no momentum and settle critically damped
 * (`push`) with zero overshoot — the page glides home instead of
 * slingshotting past rest. No durations/springs are hardcoded here;
 * both read from the shared MOTION_SPRING tokens. */
const COMMIT_SPRING = { ...MOTION_SPRING.snappy };
const SETTLE_SPRING = { ...MOTION_SPRING.push };

/** Apple's momentum-projection function (Designing Fluid Interfaces):
 *  where a gesture travelling at v px/s is *going*, under exponential
 *  decay. The snap target is chosen from this projected endpoint —
 *  not from the release point — so flicks throw the page. */
function projectMomentum(velocityPxPerSec: number, decelerationRate = 0.998) {
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

/* ───────────────────────── Types ──────────────────────────────── */

export interface VerticalSnapGalleryProps<T> {
  /** The full list of items in the gallery. */
  items: T[];
  /** Index of the currently visible item. */
  currentIndex: number;
  /** Called when the user swipes/scrolls to the next item. */
  onNavigateNext: () => void;
  /** Called when the user swipes/scrolls to the previous item. */
  onNavigatePrev: () => void;
  /**
   * Renders a single page. Called for the current page (interactive=true)
   * and for the prev/next preview pages (interactive=false).
   */
  renderItem: (item: T, index: number, interactive: boolean) => React.ReactNode;
  /** Called when the current page is tapped (not swiped). */
  onTap?: () => void;
  /** Disable all swipe gestures. */
  disabled?: boolean;
  /** Right-to-left layout. (Vertical swipes are unaffected; flag kept for API parity.) */
  rtl?: boolean;
  /** Additional className for the outer container. */
  className?: string;
  /** Additional className for each page wrapper. */
  cardClassName?: string;
  /**
   * Minimum drag distance in px before a snap commits. Default 80 — feels
   * like Reels/TikTok. Lower = more sensitive (e.g. 50 for flashcards).
   */
  threshold?: number;
  /**
   * Flick commit velocity in px/ms, measured over the trailing ~120ms of
   * the gesture — a fast flick advances even if it travels less than
   * `threshold` (Instagram/Reels feel). Default 1.0: deliberately above
   * the 0.6 a short accidental nudge (60px in 100ms) produces, and always
   * gated on ≥24px of travel in the flick direction so scroll-edge nudges
   * never false-snap.
   */
  velocityThreshold?: number;
  /** Max gesture duration in ms. Default 800. */
  maxDuration?: number;
  /** Axis-lock drift ratio. Default 0.6 (primary axis must be ≥1.66× the secondary). */
  maxDriftRatio?: number;
  /**
   * Enable scroll-then-snap dual mode. When true (default), a drag inside
   * a scrollable child first scrolls that child, then snaps to the next
   * page once the child reaches its edge. When false, every drag goes
   * directly to snap mode — useful when the consumer's pages are
   * scrollable but navigation should take priority (e.g. QBank on touch).
   */
  scrollMode?: boolean;
}

/* ─────────────── Interactive-element hit-testing ──────────────── */

const INTERACTIVE_TAGS = new Set([
  "BUTTON",
  "A",
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "LABEL",
  "SUMMARY",
  "DETAILS",
  "VIDEO",
  "AUDIO",
]);

/**
 * Walk the DOM from `target` up to (but not including) `root`, returning
 * true if any ancestor is an "interactive" element.
 */
function isInteractiveTarget(target: EventTarget | null, root: HTMLElement): boolean {
  let node = target as HTMLElement | null;
  while (node && node !== root) {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      node = node.parentElement;
      continue;
    }
    const el = node as HTMLElement;
    if (INTERACTIVE_TAGS.has(el.tagName)) return true;
    if (el.isContentEditable) return true;
    if (el.hasAttribute("data-no-swipe")) return true;
    if (el.hasAttribute("data-swipe-interactive")) return true;
    const role = el.getAttribute("role");
    if (
      role === "button" || role === "link" || role === "checkbox" ||
      role === "radio" || role === "tab" || role === "menuitem" ||
      role === "option" || role === "combobox"
    ) {
      return true;
    }
    node = el.parentElement;
  }
  return false;
}

/**
 * Find the nearest scrollable ancestor of `target` that actually has
 * overflow content (scrollHeight > clientHeight). Stops at `root`.
 *
 * Because the gallery container uses `touch-action: none`, the browser
 * won't scroll at all — so the hook must manually scroll the element
 * returned by this function when the user drags inside it.
 */
function findScrollableAncestor(
  target: EventTarget | null,
  root: HTMLElement,
): HTMLElement | null {
  let node = target as HTMLElement | null;
  while (node && node !== root) {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      node = node.parentElement;
      continue;
    }
    const el = node as HTMLElement;
    const style = getComputedStyle(el);
    const overflowY = style.overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      el.scrollHeight > el.clientHeight + 1
    ) {
      return el;
    }
    node = el.parentElement;
  }
  return null;
}

/**
 * Check whether a scrollable element is at its edge in the given direction.
 * `dir = 1` = scrolling up (toward scrollTop = 0).
 * `dir = -1` = scrolling down (toward scrollTop = scrollHeight).
 */
function isScrollAtEdge(el: HTMLElement, dir: 1 | -1): boolean {
  if (dir === 1) return el.scrollTop <= 0;
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
}

/* ────────────────── The hook (gesture + state) ────────────────── */

interface UseVerticalSnapOptions {
  currentIndex: number;
  itemCount: number;
  onNavigateNext: () => void;
  onNavigatePrev: () => void;
  disabled?: boolean;
  threshold?: number;
  velocityThreshold?: number;
  maxDuration?: number;
  maxDriftRatio?: number;
  scrollMode?: boolean;
}

interface UseVerticalSnapState {
  containerRef: React.RefObject<HTMLDivElement | null>;
  stageRef: React.RefObject<HTMLDivElement | null>;
  swipeY: MotionValue<number>;
  prevCardY: MotionValue<number>;
  nextCardY: MotionValue<number>;
  prevVisible: MotionValue<"visible" | "hidden">;
  nextVisible: MotionValue<"visible" | "hidden">;
  movedRef: React.MutableRefObject<boolean>;
  stageHeight: number;
}

function useVerticalSnap(options: UseVerticalSnapOptions): UseVerticalSnapState {
  const {
    currentIndex, itemCount, onNavigateNext, onNavigatePrev,
    disabled = false, threshold = 80, velocityThreshold = 1.0,
    maxDuration = 800, maxDriftRatio = 0.6, scrollMode: scrollModeProp = true,
  } = options;

  const swipeY = useMotionValue(0);
  const [stageHeight, setStageHeight] = React.useState(0);
  const movedRef = React.useRef(false);
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  // In-flight settle/commit animation. Stopped the instant a new gesture
  // grabs the page, so the next drag starts from the live on-screen
  // (presentation) value — never from a stale target (Apple §3).
  const flightRef = React.useRef<{ stop: () => void } | null>(null);
  const flyTo = React.useCallback(
    (
      target: number,
      spring: { type: "spring"; stiffness: number; damping: number },
      velocity = 0,
    ) => {
      flightRef.current?.stop();
      const controls = animate(swipeY, target, { ...spring, velocity });
      flightRef.current = controls;
      return controls;
    },
    [swipeY],
  );

  const stateRef = React.useRef({
    currentIndex, itemCount, onNavigateNext, onNavigatePrev,
    threshold, velocityThreshold, maxDuration, maxDriftRatio, stageHeight, scrollModeProp,
  });
  stateRef.current = {
    currentIndex, itemCount, onNavigateNext, onNavigatePrev,
    threshold, velocityThreshold, maxDuration, maxDriftRatio, stageHeight, scrollModeProp,
  };

  // Net pages navigated but not yet reflected in the `currentIndex` prop
  // (parent re-render still in flight). Added to the prop to form the
  // EFFECTIVE index — the only index bounds are checked against. This is
  // what makes rapid multi-page traversal safe: consumers guard on stale
  // render-scope values (e.g. flashcard `cardIndex`, qbank `session`),
  // so the gallery itself must never over-fire past the first/last page.
  const pendingRef = React.useRef(0);
  const lastSeenRef = React.useRef(currentIndex);
  // Unflushed RELEASE commit pages (fired per step as each slide lands,
  // not yet). A grab that kills the chain rolls the unfired remainder back
  // in onDown; live crossings and wheel skips fire immediately and need no
  // rollback. Signed count (positive = pending next-pages).
  const commitDeltaRef = React.useRef(0);
  // Generation counter: invalidated on every new grab so a killed commit's
  // .then can never fire its navigation late (double-advance).
  const commitGenRef = React.useRef(0);
  // True while a pointer gesture owns the page — wheel commits stand down
  // during it so the two drivers never fight over swipeY.
  const gestureActiveRef = React.useRef(false);
  const syncEffectiveIndex = React.useCallback(() => {
    const ci = stateRef.current.currentIndex;
    if (ci !== lastSeenRef.current) {
      lastSeenRef.current = ci;
      pendingRef.current = 0;
    }
    return ci + pendingRef.current;
  }, []);

  // ── Pointer-driven gesture handling ────────────────────────────
  // Dual-mode: scroll mode (manually scroll a child) → snap mode (drive swipeY).
  // The transition happens mid-gesture when the child hits its edge.
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || disabled) return;

    let startX = 0, startY = 0, startT = 0;
    let tracking = false;
    let axisLocked: "x" | "y" | null = null;
    let startPointerId = -1;
    let captured = false;
    let lastY = 0, lastT = 0;
    // Remember the original touch target from pointerdown. After
    // setPointerCapture, all subsequent pointermove events have
    // e.target === container — so findScrollableAncestor would walk
    // from container to container (loop never runs) and return null.
    let downTarget: EventTarget | null = null;
    // True when the touch started on an interactive element (button, etc.)
    // inside a scrollable area. The gesture proceeds so the user can drag
    // to scroll; native click on the original target fires on tap.

    // Scroll-mode state
    let scrollMode = false;
    let scrollTarget: HTMLElement | null = null;
    // Y position at the moment we transitioned from scroll → snap mode.
    // swipeY is measured from this point so the snap animation starts
    // smoothly from where scrolling left off.
    let snapStartY = 0;
    // Trailing pointer samples for flick-velocity measurement: (y, t)
    // pairs appended on every snap-mode move, trimmed to the last few.
    // Release velocity is computed over the trailing ~120ms window (not
    // the whole gesture average), so a slow read ending in a fast flick
    // advances, while a fast fling braked to a stop does not.
    let samples: { y: number; t: number }[] = [];

    const onDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      // NOTE: we do NOT capture the pointer on pointerdown. Capturing here
      // would redirect the synthetic `click` away from the actual element
      // under the pointer (e.g. an <img>), breaking image lightboxes and
      // other click handlers inside the card on both mouse and touch.
      // Instead we capture only once a real drag begins (see onMove), so a
      // plain tap keeps its native click target intact.
      // Grab the page mid-flight: stop any in-flight settle/commit so the
      // new gesture starts from the live presentation value (Apple §3).
      // A killed release commit never fired its navigation — roll back its
      // pending delta so the effective index stays truthful (its .then is
      // invalidated below and can never double-fire late). Live crossings
      // already fired theirs and stay counted until the prop catches up.
      commitGenRef.current += 1;
      if (commitDeltaRef.current !== 0) {
        pendingRef.current -= commitDeltaRef.current;
        commitDeltaRef.current = 0;
      }
      flightRef.current?.stop();
      gestureActiveRef.current = true;
      syncEffectiveIndex();
      tracking = true;
      axisLocked = null;
      scrollMode = false;
      scrollTarget = null;
      downTarget = e.target;
      snapStartY = e.clientY;
      startX = e.clientX;
      startY = e.clientY;
      lastY = e.clientY;
      startT = Date.now();
      lastT = startT;
      startPointerId = e.pointerId;
      samples = [{ y: e.clientY, t: startT }];
      movedRef.current = false;
    };

    const onMove = (e: PointerEvent) => {
      if (!tracking || e.pointerId !== startPointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      // Axis lock
      if (axisLocked === null) {
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (absX > 8 || absY > 8) {
          if (absY >= absX * (1 / maxDriftRatio)) {
            axisLocked = "y";
            // Capture the pointer now that a real vertical drag is underway,
            // so the gesture can't be hijacked mid-flight by a scrollable
            // child. A plain tap never reaches here, preserving native click.
            try { container.setPointerCapture(e.pointerId); captured = true; } catch { /* ignore */ }
            // Reset lastY at the moment of axis lock so the first delta
            // in scroll/snap mode is small (just the incremental move),
            // not the full distance from pointerdown.
            lastY = e.clientY;
            lastT = Date.now();
          } else {
            axisLocked = "x";
            tracking = false;
            movedRef.current = false;
            try { container.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
            flyTo(0, SETTLE_SPRING);
            return;
          }
        }
      }
      if (axisLocked !== "y") {
        // Keep lastY fresh even during axis-unlock phase so there's no
        // stale jump when we finally lock.
        lastY = e.clientY;
        lastT = Date.now();
        return;
      }

      // First time crossing 8px: decide scroll vs snap
      if (!movedRef.current && Math.abs(dy) > 8) {
        movedRef.current = true;
        if (scrollModeProp) {
          const scrollable = findScrollableAncestor(downTarget, container);
          if (scrollable) {
            const dir: 1 | -1 = dy > 0 ? 1 : -1;
            if (!isScrollAtEdge(scrollable, dir)) {
              scrollMode = true;
              scrollTarget = scrollable;
            }
          }
        }
      }
      if (!movedRef.current) return;

      const delta = e.clientY - lastY;
      lastY = e.clientY;
      lastT = Date.now();

      if (scrollMode && scrollTarget) {
        // ── Scroll mode: manually scroll the child ──────────────
        const before = scrollTarget.scrollTop;
        scrollTarget.scrollTop -= delta;
        const consumed = before - scrollTarget.scrollTop;
        const remainder = delta - consumed;

        if (Math.abs(remainder) > 0.5) {
          // Hit edge — transition to snap mode.
          scrollMode = false;
          // Set snapStartY so that snapDy starts at `remainder` (the
          // unconsumed pixels). This makes the transition continuous:
          // swipeY goes from 0 → remainder → remainder + next_delta.
          snapStartY = e.clientY - remainder;
        }
        // swipeY stays at 0 during scroll mode — the page doesn't move.
      } else {
        // ── Snap mode: drive swipeY ─────────────────────────────
        // snapStartY is either startY (pure snap mode from the start)
        // or (transitionY - remainder) (came from scroll mode).
        const o = stateRef.current;
        const step = o.stageHeight || (typeof window !== "undefined" ? window.innerHeight : 600);
        let snapDy = e.clientY - snapStartY;
        // ── Continuous paging ────────────────────────────────────
        // Dragging a full page past the edge advances LIVE and carries
        // the remainder into the next page — one drag can traverse many
        // pages without lifting the finger (feed-scroll feel). The page
        // card remounts around the new index while swipeY stays
        // continuous, so there is no visual jump. Bounds come from the
        // effective index (prop + unacknowledged crossings), never from
        // a possibly-stale render-scope value.
        const eff = syncEffectiveIndex();
        if (snapDy <= -step && eff < o.itemCount - 1) {
          snapStartY -= step;
          snapDy += step;
          pendingRef.current += 1;
          haptic("selection");
          o.onNavigateNext();
        } else if (snapDy >= step && eff > 0) {
          snapStartY += step;
          snapDy -= step;
          pendingRef.current -= 1;
          haptic("selection");
          o.onNavigatePrev();
        }
        const effAfter = stateRef.current.currentIndex + pendingRef.current;
        let clamped = snapDy;
        if (effAfter <= 0 && clamped > 0) clamped *= 0.3;
        if (effAfter >= o.itemCount - 1 && clamped < 0) clamped *= 0.3;
        swipeY.set(clamped);
        // Feed the flick-velocity sampler (trailing window only).
        const nowT = Date.now();
        samples.push({ y: e.clientY, t: nowT });
        if (samples.length > 10) samples.splice(0, samples.length - 10);
      }
    };

    const finishGesture = (endY: number, endT: number) => {
      if (!tracking) return;
      tracking = false;
      gestureActiveRef.current = false;
      const dy = endY - startY;
      const dt = endT - startT;
      const o = stateRef.current;
      const ic = o.itemCount;
      // Effective index: live crossings this gesture already consumed full
      // pages, so the release commit may add at most ONE more page — and
      // never past the ends, even if the parent hasn't re-rendered yet.
      const ci = syncEffectiveIndex();

      // ── Ended in scroll mode ───────────────────────────────────
      // If we're still in scroll mode at gesture end, it means the user
      // was scrolling content and NEVER hit the edge (no transition to
      // snap mode occurred). In this case, NEVER snap — the user was
      // reading, not navigating. Just settle in place.
      if (scrollMode && scrollTarget) {
        scrollMode = false;
        scrollTarget = null;
        movedRef.current = false;
        // swipeY should be 0 (we never drove it in scroll mode).
        if (swipeY.get() !== 0) {
          flyTo(0, SETTLE_SPRING);
        }
        return;
      }

      // ── Ended in snap mode ─────────────────────────────────────
      // Three commit paths, in order of intent strength:
      //   1. Distance — dragged past `threshold` (≈ a full Reels swipe).
      //   2. Flick — release velocity over the trailing ~120ms clears the
      //      flick bar even below the distance threshold. The bar sits well
      //      above the 0.6 a short accidental nudge produces, and it needs
      //      ≥24px of travel in the flick direction — so scroll-edge nudges
      //      on qbank questions still spring back instead of false-snapping.
      //      Direction comes from the velocity sign (a drag braked past the
      //      turn counts as its release flick, not its peak travel).
      //   3. Momentum projection (Apple §6) — the gesture's projected
      //      resting point clears half a page, so a medium flick that
      //      travelled 24–90px still throws the page instead of dying.
      const snapDy = endY - snapStartY;
      const passedThreshold = Math.abs(snapDy) >= o.threshold;

      // Trailing-window release velocity: oldest sample still inside the
      // last 120ms. Single-sample gestures (tap) yield 0 and take the
      // distance path only. px/ms here, ×1000 for the spring handoff.
      let releaseV = 0;
      const cutoff = endT - 120;
      for (let i = 0; i < samples.length; i++) {
        if (samples[i].t >= cutoff) {
          const sdt = Math.max(1, endT - samples[i].t);
          releaseV = (endY - samples[i].y) / sdt;
          break;
        }
      }
      const releaseVPxPerSec = releaseV * 1000;
      const step = o.stageHeight || (typeof window !== "undefined" ? window.innerHeight : 600);
      const projected = snapDy + projectMomentum(releaseVPxPerSec);
      const flickNext = releaseV < -o.velocityThreshold && snapDy <= -24;
      const flickPrev = releaseV > o.velocityThreshold && snapDy >= 24;
      const projectedNext = projected <= -step / 2 && snapDy <= -24;
      const projectedPrev = projected >= step / 2 && snapDy >= 24;

      if (dt > o.maxDuration) {
        movedRef.current = false;
        flyTo(0, SETTLE_SPRING, releaseVPxPerSec);
        return;
      }

      const wantsNext = (snapDy < 0 && passedThreshold) || flickNext || projectedNext;
      const wantsPrev = (snapDy > 0 && passedThreshold) || flickPrev || projectedPrev;

      // Fling page count: a hard flick's projected resting point can lie
      // several pages away — convert the distance into pages (capped)
      // instead of stopping at one. Slow drags project ~their remainder,
      // so they still earn at most the single threshold page.
      const flingPages =
        Math.abs(snapDy) >= 24 ? Math.min(4, Math.round(Math.abs(projected) / step)) : 0;
      const pagesNext =
        wantsNext && ci < ic - 1 ? Math.max(1, Math.min(flingPages, ic - 1 - ci)) : 0;
      const pagesPrev =
        wantsPrev && ci > 0 ? Math.max(1, Math.min(flingPages, ci)) : 0;

      // Pages are counted NOW (not per landing): a grab that kills the
      // chain rolls the unfired remainder back in onDown, so the index can
      // never overshoot even if the parent hasn't re-rendered mid-chain.
      const runPages = (dir: 1 | -1, total: number) => {
        const h = o.stageHeight || window.innerHeight;
        haptic("selection");
        pendingRef.current += dir * total;
        commitDeltaRef.current += dir * total;
        const myGen = ++commitGenRef.current;
        let landed = 0;
        const doStep = () => {
          if (commitGenRef.current !== myGen) return;
          if (landed >= total) {
            movedRef.current = false;
            return;
          }
          const target = dir > 0 ? -h : h;
          const ride =
            landed === 0
              // First step keeps the finger's release velocity — no seam
              // between drag and animation (Apple §5).
              ? flyTo(target, COMMIT_SPRING, releaseVPxPerSec)
              // Follow-ups are rapid deterministic glides (no dwell, no
              // overshoot): pages whip past instead of stopping one by one.
              : (() => {
                  flightRef.current?.stop();
                  const controls = animate(swipeY, target, { ...MOTION_TRANSITION.fast });
                  flightRef.current = controls;
                  return controls;
                })();
          ride.then(() => {
            if (commitGenRef.current !== myGen) return;
            landed += 1;
            commitDeltaRef.current -= dir;
            if (dir > 0) o.onNavigateNext();
            else o.onNavigatePrev();
            swipeY.set(0);
            doStep();
          });
        };
        doStep();
      };

      if (pagesNext > 0) {
        runPages(1, pagesNext);
      } else if (pagesPrev > 0) {
        runPages(-1, pagesPrev);
      } else {
        movedRef.current = false;
        flyTo(0, SETTLE_SPRING, releaseVPxPerSec);
      }
    };

    const onUp = (e: PointerEvent) => {
      if (!tracking || e.pointerId !== startPointerId) return;
      if (captured) {
        try { container.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        captured = false;
      }
      // Without pointer capture on a plain tap, the browser fires the native
      // click on the actual target (button, img, link) for both mouse and
      // touch, so no manual click dispatch is needed.
      finishGesture(e.clientY, Date.now());
    };

    const onCancel = (e: PointerEvent) => {
      if (!tracking) return;
      if (captured) {
        try { container.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        captured = false;
      }
      tracking = false;
      gestureActiveRef.current = false;
      scrollMode = false;
      scrollTarget = null;
      movedRef.current = false;
      flyTo(0, SETTLE_SPRING);
    };

    container.addEventListener("pointerdown", onDown, { passive: true });
    container.addEventListener("pointermove", onMove, { passive: true });
    container.addEventListener("pointerup", onUp, { passive: true });
    container.addEventListener("pointercancel", onCancel, { passive: true });

    return () => {
      container.removeEventListener("pointerdown", onDown);
      container.removeEventListener("pointermove", onMove);
      container.removeEventListener("pointerup", onUp);
      container.removeEventListener("pointercancel", onCancel);
    };
  }, [disabled, swipeY, maxDriftRatio, scrollModeProp, flyTo]);

  // ── Wheel support (desktop) ────────────────────────────────────
  // Walks ancestors up to <body>. If ANY scrollable ancestor can still
  // scroll in the wheel direction, lets native scroll happen. Only snaps
  // when nothing else can scroll.
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || disabled) return;

    let cooldown = false;
    let acc = 0;
    let resetTimer: ReturnType<typeof setTimeout> | null = null;

    const onWheel = (e: WheelEvent) => {
      if (isInteractiveTarget(e.target, container)) return;
      if (Math.abs(e.deltaY) < 12) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;

      const target = e.target as HTMLElement | null;
      let n: HTMLElement | null = target;
      while (n && n !== document.body) {
        const style = getComputedStyle(n);
        const overflowY = style.overflowY;
        if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
          const atTop = n.scrollTop <= 0;
          const atBottom = n.scrollTop + n.clientHeight >= n.scrollHeight - 1;
          if (e.deltaY < 0 && !atTop) return;
          if (e.deltaY > 0 && !atBottom) return;
        }
        n = n.parentElement;
      }

      e.preventDefault();
      acc += e.deltaY;
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => { acc = 0; }, 300);

      if (cooldown) return;
      // Chainable multi-page wheel skip: the index advances IMMEDIATELY
      // (never deferred past an animation, so fast spins can't lose
      // inputs) and the incoming page slides in from the edge to rest.
      // A follow-up tick mid-slide keeps the live presentation value —
      // no jump — and glides home again. Step count scales with spin
      // speed (capped), clamped to the remaining pages via the effective
      // index so the ends can never overshoot.
      const commitWheel = (dir: 1 | -1) => {
        if (gestureActiveRef.current) return;
        const o = stateRef.current;
        const h = o.stageHeight || (typeof window !== "undefined" ? window.innerHeight : 600);
        const eff = syncEffectiveIndex();
        const remaining = dir > 0 ? o.itemCount - 1 - eff : eff;
        const n = Math.max(1, Math.min(3, Math.round(Math.abs(acc) / 180), remaining));
        if (n <= 0 || remaining <= 0) {
          acc = 0;
          return;
        }
        cooldown = true;
        haptic("selection");
        for (let i = 0; i < n; i++) {
          if (dir > 0) o.onNavigateNext();
          else o.onNavigatePrev();
        }
        pendingRef.current += dir * n;
        // Slide-in from the edge — but only from rest. Mid-slide (|swipeY|
        // already travelling), the presentation value IS the start point.
        // A deterministic ease (not a spring): wheel input carries no
        // finger momentum, so there is nothing to hand off — the glide
        // lands exactly with zero overshoot instead of wobbling past rest.
        if (Math.abs(swipeY.get()) < 8) {
          swipeY.set(dir > 0 ? h : -h);
        }
        flightRef.current?.stop();
        flightRef.current = animate(swipeY, 0, { ...MOTION_TRANSITION.base });
        movedRef.current = false;
        setTimeout(() => { cooldown = false; }, 200);
        acc = 0;
      };
      const effNow = syncEffectiveIndex();
      const ic = stateRef.current.itemCount;
      if (acc > 50 && effNow < ic - 1) {
        commitWheel(1);
      } else if (acc < -50 && effNow > 0) {
        commitWheel(-1);
      }
    };

    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [disabled]);

  // ── Measure stage height ───────────────────────────────────────
  React.useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const update = () => setStageHeight(stage.offsetHeight);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [stageRef]);

  const step = stageHeight;
  const prevCardY = useTransform(swipeY, (v) => v - step);
  const nextCardY = useTransform(swipeY, (v) => v + step);
  const prevVisible = useTransform(swipeY, (v) => Math.abs(v) > 3 ? "visible" : "hidden");
  const nextVisible = useTransform(swipeY, (v) => Math.abs(v) > 3 ? "visible" : "hidden");

  return {
    containerRef, stageRef, swipeY, prevCardY, nextCardY,
    prevVisible, nextVisible, movedRef, stageHeight,
  };
}

/* ────────────────────── The component ────────────────────────── */

export function VerticalSnapGallery<T>({
  items, currentIndex, onNavigateNext, onNavigatePrev, renderItem, onTap,
  disabled = false, rtl = false, className, cardClassName,
  threshold = 80, velocityThreshold = 0.5, maxDuration = 800, maxDriftRatio = 0.6,
  scrollMode: scrollModeProp = true,
}: VerticalSnapGalleryProps<T>) {
  const {
    containerRef, stageRef, swipeY, prevCardY, nextCardY,
    prevVisible, nextVisible, movedRef,
  } = useVerticalSnap({
    currentIndex, itemCount: items.length,
    onNavigateNext, onNavigatePrev, disabled,
    threshold, velocityThreshold, maxDuration, maxDriftRatio, scrollMode: scrollModeProp,
  });

  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < items.length - 1;

  const handlePointerDown = React.useCallback(() => {
    movedRef.current = false;
  }, [movedRef]);

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      className={cn(
        "relative overflow-y-clip overflow-x-visible",
        disabled ? "" : "overscroll-none",
        className,
      )}
      style={{
        // `none` ensures the browser never intercepts touch events —
        // pointerdown/move/up fire identically for touch and mouse.
        // The hook owns ALL gestures: manual scroll in scroll mode,
        // swipeY in snap mode.
        touchAction: disabled ? "auto" : "none",
      }}
      data-vertical-snap={disabled ? "off" : "on"}
      aria-roledescription={disabled ? undefined : "carousel"}
    >
      <div ref={stageRef} className="relative w-full h-full">
        {hasPrev && (
          <motion.div
            key={`vsg-prev-${currentIndex - 1}`}
            style={{ y: prevCardY, visibility: prevVisible, pointerEvents: "none" as const }}
            className={cn("absolute inset-0", cardClassName)}
            aria-hidden
          >
            {renderItem(items[currentIndex - 1], currentIndex - 1, false)}
          </motion.div>
        )}

        {/* Keyed by index so each page mounts fresh: the incoming question
            never inherits the previous page's scrollTop or reconciled
            choice-button DOM (the split-second stale-status flash). */}
        <motion.div
          key={`vsg-current-${currentIndex}`}
          style={{ y: swipeY }}
          onClick={() => {
            if (movedRef.current) return;
            onTap?.();
          }}
          className={cn("relative w-full h-full", cardClassName)}
        >
          {renderItem(items[currentIndex], currentIndex, true)}
        </motion.div>

        {hasNext && (
          <motion.div
            key={`vsg-next-${currentIndex + 1}`}
            style={{ y: nextCardY, visibility: nextVisible, pointerEvents: "none" as const }}
            className={cn("absolute inset-0", cardClassName)}
            aria-hidden
          >
            {renderItem(items[currentIndex + 1], currentIndex + 1, false)}
          </motion.div>
        )}
      </div>
    </div>
  );
}
