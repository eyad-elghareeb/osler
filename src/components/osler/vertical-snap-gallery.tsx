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
 *    inside the container — padding, gutters, the question stem, a choice
 *    button — and a tap that never moves still reaches its real target.
 *
 *  • **Wheel ownership guard.** A wheel notch turns the page from anywhere
 *    inside the gallery — including on top of an answer choice, link or
 *    label, since those are the bulk of a question's surface. Only a
 *    control that gives the wheel a meaning of its own keeps the notch:
 *    <select>, a numeric / range / date <input>, or anything the consumer
 *    opted out with [data-no-swipe] / [data-swipe-interactive]. Scrollable
 *    regions keep it while they can still scroll in that direction.
 *
 *  • **Scroll-then-snap (dual-mode).** Because `touch-action: none`
 *    prevents the browser from scrolling at all, the hook owns ALL
 *    pointer movement. A SLOW drag inside a scrollable child (e.g. a long
 *    question stem) manually scrolls that child via `scrollTop -= delta`;
 *    a fast FLICK bypasses scrolling and pages immediately. When a slow
 *    scroll reaches its edge mid-drag, the hook seamlessly transitions to
 *    snap mode — driving `swipeY` to animate the page transition. This
 *    gives a continuous, fluid gesture: scroll → hit edge → snap to next
 *    page, all in one drag.
 *
 *  • **Axis-lock.** A swipe only commits when the dominant axis is Y. A
 *    horizontal drag inside a scrollable choice row, or a diagonal tap-
 *    drag, won't trigger a vertical snap — they're treated as taps/cancels.
 *
 *  • **Rubber-band edges.** At the first/last page, dragging past the
 *    edge applies a 0.3× resistance — feels native, prevents over-scroll.
 *
 *  • **True pager (Reels/TikTok).** A settle earns at most one NEW page,
 *    folded into any outstanding journey: same-direction re-flicks EXTEND
 *    it (a second fast flick earns the next page instead of restarting and
 *    swallowing the first), reversals RESTART from the display. Re-grabbing
 *    mid-snap is instant: pointer-down does zero parent/render work, just
 *    stops the flight and re-anchors from the presentation value.
 *
 *  • **Continuous paging.** Dragging a full page past the edge advances
 *    the display index LIVE and carries the remainder into the next page —
 *    one drag can traverse many pages without lifting the finger. Bounds
 *    come from the display index itself so rapid traversal can never
 *    overshoot the ends, even when the parent hasn't re-rendered yet.
 *
 *  • **Local display, one parent burst.** Crossings/landings advance a
 *    gallery-local display index (cheap subtree re-renders); the parent is
 *    told once at settle in a single batched burst — never a heavy render
 *    inside the glide window, never on grab.
 *
 *  • **Momentum + snap.** On release, threshold / flick-velocity /
 *    momentum-projection resolve to AT MOST one more page, snapped on the
 *    pager spring (~200ms, critically damped, velocity handoff). Otherwise
 *    it settles back onto the nearest page.
 *
 *  • **Proportional wheel.** Ticks accumulate into the same 1:1 offset
 *    touch uses (live crossing included); a debounced settle after ticks
 *    pause coasts at most one page or glides home. No cooldown gates.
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
 * To opt a child element OUT of wheel paging (e.g. a sticky header inside
 * the gallery that should always scroll naturally, or a chart that pans
 * with the wheel), add `data-no-swipe` to it. `data-swipe-interactive`
 * does the same for elements whose interactivity isn't a native control.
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
 * True pager: one flick = exactly one page, snapped on MOTION_SPRING.pager
 * (~200ms, critically damped, zero overshoot — only ±1 neighbours are
 * rendered, so ANY overshoot past the target flashes blank space). The
 * life comes from the 1:1 drag follow and the release-velocity handoff
 * (Apple §5), not from bounce and not from automated multi-page chains.
 * Speed comes from re-flicking (or one sustained drag through many pages),
 * never from the system travelling on its own. Cancels ride the same
 * spring. Nothing here is hardcoded; everything reads the shared tokens. */
const PAGER_SPRING = { ...MOTION_SPRING.pager };

/** Apple's momentum-projection function (Designing Fluid Interfaces):
 *  where a gesture travelling at v px/s is *going*, under exponential
 *  decay. The snap target is chosen from this projected endpoint —
 *  not from the release point — so flicks throw the page. */
function projectMomentum(velocityPxPerSec: number, decelerationRate = 0.998) {
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

/* ───────────────────────── Types ──────────────────────────────── */

/**
 * Tailwind utility classes that mark scrollable page content. Used by the
 * scroll reset that keeps stable page keys at fresh-mount parity — see the
 * render-side layout effect.
 */
const SCROLL_CANDIDATE_SELECTOR =
  ".osler-scroll, .overflow-y-auto, .overflow-y-scroll, .overflow-auto, .overflow-scroll";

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
   * Judged on finger travel from the grab point, so slow deliberate pushes
   * commit while short/parked releases glide home.
   */
  threshold?: number;
  /**
   * Flick commit velocity in px/ms, measured over the trailing ~120ms of
   * the gesture — a fast flick advances even if it travels less than
   * `threshold` (Instagram/Reels feel). Default 0.45: trailing-window reads
   * of real flicks cluster at 0.50–0.65, so this keeps them in with margin
   * while staying ~2× above tap/scroll noise; always gated on ≥24px of
   * travel in the flick direction so scroll-edge nudges never false-snap.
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

/* ────────────── Wheel-owning controls hit-testing ─────────────── */

/** Inputs where a wheel notch means "change my value", so the notch must
 *  not be spent turning the page. */
const WHEEL_OWNED_INPUT_TYPES = new Set([
  "number",
  "range",
  "date",
  "time",
  "month",
  "week",
  "datetime-local",
]);

/**
 * Walk the DOM from `target` up to (but not including) `root`, returning
 * true if the wheel notch belongs to a control rather than to the page.
 *
 * Only controls that give the wheel a native meaning of its own qualify: a
 * <select>, or a numeric / range / date input whose value the notch changes,
 * plus anything a consumer opted out with `data-no-swipe` /
 * `data-swipe-interactive`. Buttons, links and labels deliberately do NOT —
 * a wheel over an answer choice must still turn the page, otherwise the
 * choice list (the largest part of a question) becomes a dead zone. A
 * scrollable region is handled separately by the ancestor walk in the wheel
 * handler, which lets native scrolling win until it reaches its edge.
 */
function wheelOwnedByControl(target: EventTarget | null, root: HTMLElement): boolean {
  let node = target as HTMLElement | null;
  while (node && node !== root) {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      node = node.parentElement;
      continue;
    }
    const el = node as HTMLElement;
    if (el.hasAttribute("data-no-swipe")) return true;
    if (el.hasAttribute("data-swipe-interactive")) return true;
    if (el.tagName === "SELECT") return true;
    if (el.tagName === "INPUT" && WHEEL_OWNED_INPUT_TYPES.has((el as HTMLInputElement).type)) {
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
  displayIndex: number;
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

  // Display index: the page actually on screen. Advanced locally the
  // instant a page is crossed or a chain step lands — a gallery-subtree
  // re-render only — while the parent is told in ONE burst at settle.
  // Without this, every landing pays a full parent re-render (the whole
  // QuizView tree) inside the glide window, which reads as catch-up
  // stutter after a multi-page traverse.
  const [displayIndex, setDisplayIndex] = React.useState(currentIndex);
  // Synchronous mirror of the display index for gesture closures (React
  // state updates async; consecutive moves must see each other's
  // crossings). Every mutation updates both together.
  const displayMirrorRef = React.useRef(currentIndex);
  // Steps the display ran ahead of the parent (signed). Bounds are checked
  // against the display/committed indices themselves, so rapid traversal
  // can never overshoot the ends even though consumers guard on stale
  // render-scope values (flashcard `cardIndex`, qbank `session`).
  const pendingRef = React.useRef(0);
  // Committed index: the furthest page any started snap promised, including
  // one killed mid-flight. The RENDERED display stays continuous under the
  // finger, but bounds and follow-up intent use committed — so a second
  // flick right before the first finishes CONTINUES the journey (net +2)
  // instead of restarting it (+1, first flick swallowed). A committed snap
  // the finger then reverses away from is simply overwritten.
  const committedRef = React.useRef(currentIndex);
  // Record one live crossing in all three places at once.
  const noteCrossed = React.useCallback((dir: 1 | -1) => {
    displayMirrorRef.current += dir;
    if (dir > 0) committedRef.current = Math.max(committedRef.current, displayMirrorRef.current);
    else committedRef.current = Math.min(committedRef.current, displayMirrorRef.current);
    pendingRef.current += dir;
    setDisplayIndex(displayMirrorRef.current);
    haptic("selection");
  }, []);

  const stateRef = React.useRef({
    currentIndex, itemCount, onNavigateNext, onNavigatePrev,
    threshold, velocityThreshold, maxDuration, maxDriftRatio, stageHeight,
    scrollModeProp, displayIndex,
  });
  stateRef.current = {
    currentIndex, itemCount, onNavigateNext, onNavigatePrev,
    threshold, velocityThreshold, maxDuration, maxDriftRatio, stageHeight,
    scrollModeProp, displayIndex,
  };
  // Generation counter: invalidated on every new grab / external jump so
  // a killed chain's .then can never fire its navigation late.
  const commitGenRef = React.useRef(0);
  // Set when the parent navigated externally mid-gesture: the gesture
  // closures abort on sight and the next press starts fresh.
  const deadRef = React.useRef(false);
  // True while a pointer gesture owns the page — wheel commits stand down
  // during it so the two drivers never fight over swipeY.
  const gestureActiveRef = React.useRef(false);
  // Tell the parent about every locally-advanced step in a single
  // synchronous burst (one batched re-render, not one per page).
  const flushParent = React.useCallback(() => {
    const n = pendingRef.current;
    if (n === 0) return;
    pendingRef.current = 0;
    const o = stateRef.current;
    if (n > 0) {
      for (let i = 0; i < n; i++) o.onNavigateNext();
    } else {
      for (let i = 0; i < -n; i++) o.onNavigatePrev();
    }
  }, []);

  // Wheel-owned offset (proportional model): accumulated unconsumed wheel
  // pixels driving swipeY 1:1. Consumed (zeroed) whenever an animation
  // takes over or another driver grabs the page.
  const wheelDyRef = React.useRef(0);
  const wheelSamplesRef = React.useRef<{ y: number; t: number }[]>([]);
  const wheelSettleRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // Display index at touch-down: the origin every position in this gesture
  // is measured from (live crossings move the display, so startY alone is
  // not the origin once pages stream past mid-drag).
  const gestureBaseRef = React.useRef(0);
  // Wheel spin-cycle equivalents: display at the first tick after idle,
  // plus raw accumulated pixels (finger-energy for the light-flick nudge).
  const wheelBaseRef = React.useRef(0);
  const wheelFreshRef = React.useRef(0);
  // swipeY at pointer-down: the threshold commit below judges finger travel
  // FROM THE GRAB POINT (snapDy minus this), never the rebased presentation
  // offset — so a grab that merely holds a killed snap mid-flight, or a
  // scroll-then-snap gesture whose scroll phase moved the finger a long way
  // through content, judges only what the snap phase itself did.
  const grabSwipeYRef = React.useRef(0);
  const clearWheelSettle = React.useCallback(() => {
    if (wheelSettleRef.current) {
      clearTimeout(wheelSettleRef.current);
      wheelSettleRef.current = null;
    }
    wheelDyRef.current = 0;
    wheelSamplesRef.current = [];
    wheelFreshRef.current = 0;
  }, []);

  // Step chain toward the committed index + ONE parent burst at the end:
  // each landing advances the display index (gallery-subtree re-render
  // only) while the parent hears nothing until the journey completes — a
  // single batched update instead of a full QuizView re-render per page
  // inside the glide. Journeys are at most 2 steps (a killed remainder +
  // one new intent); a grab that kills the chain keeps landed steps (they
  // flush on the next settle) and drops unlanded ones, so no navigation is
  // ever lost or double-fired.
  const chainSteps = React.useCallback(
    (total: number, dir: 1 | -1, velocityPxPerSec = 0) => {
      if (total <= 0) {
        movedRef.current = false;
        wheelDyRef.current = 0;
        flyTo(0, PAGER_SPRING, velocityPxPerSec);
        return;
      }
      const o = stateRef.current;
      const h = o.stageHeight || (typeof window !== "undefined" ? window.innerHeight : 600);
      haptic("selection");
      const myGen = ++commitGenRef.current;
      let landed = 0;
      const doStep = () => {
        if (deadRef.current || commitGenRef.current !== myGen) return;
        if (landed >= total) {
          movedRef.current = false;
          flushParent();
          return;
        }
        const target = dir > 0 ? -h : h;
        // Springs crawl over short hops (trace: ~310ms for a 150px
        // remainder vs 160ms for a full-page tween), so short first steps
        // take the deterministic tween like follow-ups. Long first steps
        // keep the release-velocity handoff on the pager spring (Apple §5).
        const hopIsShort = Math.abs(target - swipeY.get()) < h * 0.55;
        const glideFast = () => {
          flightRef.current?.stop();
          const controls = animate(swipeY, target, { ...MOTION_TRANSITION.fast });
          flightRef.current = controls;
          return controls;
        };
        const ride =
          landed === 0 && !hopIsShort
            // First step keeps the release velocity — no seam between the
            // end of input and the animation (Apple §5) — on the
            // critically-damped pager spring, so zero overshoot past the
            // target page (only ±1 neighbours are rendered).
            ? flyTo(target, PAGER_SPRING, velocityPxPerSec)
            // Short hops and second steps (only ever the killed remainder +
            // one new intent) are rapid deterministic glides: no dwell, no
            // overshoot.
            : glideFast();
          ride.then(() => {
            if (deadRef.current || commitGenRef.current !== myGen) return;
            landed += 1;
            displayMirrorRef.current += dir;
            pendingRef.current += dir;
            setDisplayIndex(displayMirrorRef.current);
            swipeY.set(0);
            doStep();
          });
      };
      doStep();
    },
    [flyTo, flushParent, swipeY],
  );

  // Run whatever journey is outstanding (|committed − display| ≤ 2 by
  // construction): the killed remainder, if any, plus at most one new
  // intent. Zero outstanding glides home.
  const completeJourney = React.useCallback(
    (velocityPxPerSec = 0) => {
      const diff = committedRef.current - displayMirrorRef.current;
      if (diff === 0) {
        chainSteps(0, 1, velocityPxPerSec);
        return;
      }
      chainSteps(Math.abs(diff), diff > 0 ? 1 : -1, velocityPxPerSec);
    },
    [chainSteps],
  );

  // Shared settle decision for both drivers (touch release, wheel pause).
  //
  // Judged in ABSOLUTE page position (nextward-positive), never in raw
  // offset: the release offset is rebased to the presentation point on
  // every grab, so it carries the killed snap's already-travelled distance
  // as a head start — gating on it double-counts (the second flick's real
  // travel gets swallowed) and judging a post-crossing remainder against
  // the distance threshold double-counts the crossed page. Instead:
  //   posNow  = pages crossed this cycle + presentation remainder
  //   target  = round(posNow + momentum projection)   // nearest page to
  //                                                // where we're GOING
  //   intent  = clamp(target − alreadyHave, −1, +1)   // at most one NEW
  //   page per settle; continuing extends committed, reversing restarts
  //   from the display. When rounding grants nothing, a light flick (fast)
  //   or a push past `threshold` (any speed, judged from the grab point)
  //   still earns one page — slow scrolls must turn pages too.
  // Runs on a static frame (input already ended) so the parent catch-up
  // burst never overlaps motion.
  const settleOffset = React.useCallback(
    (
      snapDy: number,
      releaseV: number,
      dt: number,
      // Signed finger travel this cycle in offset convention (negative =
      // next). Unlike the rebased presentation offset, this carries no
      // killed-snap head start — it is purely what THIS input did.
      freshDyPx: number,
      baseD: number,
    ) => {
      // Catch the parent up to the on-screen page FIRST — one render on a
      // static frame — so the journey below starts from a clean ledger.
      flushParent();
      const o = stateRef.current;
      const ic = o.itemCount;
      const disp = displayMirrorRef.current;
      const have = committedRef.current - baseD;
      const releaseVPxPerSec = releaseV * 1000;
      const step = o.stageHeight || (typeof window !== "undefined" ? window.innerHeight : 600);
      // Fresh gestures judge position with momentum projection (flicks throw
      // the page). Stale gestures (dt > maxDuration) skip the projection — a
      // parked release must not fling — and judge by position alone.
      const fresh = dt <= o.maxDuration;
      const settleVelocity = fresh ? releaseVPxPerSec : 0;
      const posNow = (disp - baseD) + -snapDy / step;
      const target = Math.round(posNow + (fresh ? -projectMomentum(releaseVPxPerSec) / step : 0));
      let intent = Math.max(-1, Math.min(1, target - have));

      if (intent === 0) {
        if (fresh && Math.abs(releaseV) > o.velocityThreshold && Math.abs(freshDyPx) > 24) {
          // Light-flick bridge: a short, fast nudge below rounding still earns
          // its page. The velocity bar sits just under the old 0.5: the trace
          // shows real flicks reading exactly 0.50 against a strict `> 0.5`,
          // failing coin-flip identical gestures. Noise (<0.3px/ms, <10px
          // travel) still falls well short of both bars.
          intent = releaseV < 0 ? 1 : -1;
        } else {
          // Threshold commit: a deliberate push past `threshold` earns its
          // page even when slow or fully stopped. Without this, reading-pace
          // scrolls — scroll-then-snap edge pushes are slow by nature — could
          // never turn the page and always glided home; only flicks worked.
          // Judged from the grab point (see grabSwipeYRef), so parked grabs
          // and content-scroll phases never count as a push.
          const travel = snapDy - grabSwipeYRef.current;
          if (travel <= -o.threshold) intent = 1;
          else if (travel >= o.threshold) intent = -1;
        }
      }
      if (intent !== 0) {
        let cand = -1;
        if (have === 0 || Math.sign(intent) === Math.sign(have)) cand = committedRef.current + intent;
        else if (
          // Genuine reversal ONLY: meaningful finger travel or velocity must
          // oppose the killed page. A weak grab-and-hold that merely rounds
          // below it is noise — the killed page stands and completes.
          (Math.abs(freshDyPx) > 24 && Math.sign(-freshDyPx) === Math.sign(intent)) ||
          (Math.abs(releaseV) > o.velocityThreshold && Math.sign(-releaseV) === Math.sign(intent))
        ) {
          // Land on the absolute target measured from this cycle's origin —
          // a weak follow-up settles back to the origin (never a page below
          // it), a strong reversal restarts past the display.
          const t = baseD + target;
          cand = t >= 0 && t < ic ? t : disp;
        }
        if (cand >= 0 && cand < ic) {
          committedRef.current = cand;
          // Journeys stay short: a killed remainder plus one new intent.
          if (Math.abs(cand - disp) > 2) {
            committedRef.current = disp + 2 * Math.sign(cand - disp);
          }
        }
      }
      completeJourney(settleVelocity);
    },
    [flushParent, completeJourney],
  );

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
      // Single-gesture ownership: a second finger mid-drag must not reset
      // the in-flight gesture's anchors (snapStartY/samples/pointer id).
      if (tracking) return;
      // NOTE: we do NOT capture the pointer on pointerdown. Capturing here
      // would redirect the synthetic `click` away from the actual element
      // under the pointer (e.g. an <img>), breaking image lightboxes and
      // other click handlers inside the card on both mouse and touch.
      // Instead we capture only once a real drag begins (see onMove), so a
      // plain tap keeps its native click target intact.
      // Grab the page mid-flight: stop any in-flight snap/settle so the
      // new gesture starts from the live presentation value (Apple §3).
      // Deliberately ZERO other work here — no parent updates, no ledger
      // churn — so re-grabbing mid-snap is instant, like Reels. A killed
      // snap never landed (display unmoved), so there is nothing to catch
      // up; its .then is invalidated below and can never fire late.
      // Landed live-crossings flush at the next settle instead.
      commitGenRef.current += 1;
      flightRef.current?.stop();
      // A wheel settle glide may be running — take over from its live
      // presentation value instead of snapping back to the grab point
      // (Apple §3: animate from the on-screen value, never the target).
      clearWheelSettle();
      gestureActiveRef.current = true;
      deadRef.current = false;
      // Anchor this gesture's origin: settle math measures position from
      // here, never from the rebased presentation offset.
      gestureBaseRef.current = displayMirrorRef.current;
      grabSwipeYRef.current = swipeY.get();
      tracking = true;
      axisLocked = null;
      scrollMode = false;
      scrollTarget = null;
      downTarget = e.target;
      snapStartY = e.clientY - swipeY.get();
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
      if (deadRef.current) {
        tracking = false;
        gestureActiveRef.current = false;
        return;
      }
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      // Axis lock. A fast flick only needs a vertical MAJORITY — hurried
      // reflicks arc, and the strict 1.67× ratio rejected them into the
      // horizontal recognizer, silently eating the page turn. Deliberate
      // slow drags keep the strict ratio so tab-swipes never misfire. The
      // +1px epsilon matters: absX*(1/0.6) can round to 10.000000000000002,
      // failing an exactly-boundary flick (observed live: dx=6 dy=-10
      // → xabort). Entry bar 0.75: field traces show deliberate
      // scrolls ≤0.64 and real flicks ≥0.83 — a clean split.
      if (axisLocked === null) {
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (absX > 8 || absY > 8) {
          const entryV = Math.hypot(dx, dy) / Math.max(1, Date.now() - startT);
          const needY = entryV > 0.75 ? absX : absX * (1 / maxDriftRatio);
          if (absY + 1 >= needY) {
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
            // Converge, don't abandon: an outstanding killed journey still
            // completes (different axis, no visual fight) so the ledger can
            // never strand the parent behind the display.
            flushParent();
            completeJourney(0);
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

      // First time crossing 8px: decide scroll vs snap. A genuine FLICK
      // (fast entry velocity) always pages — it must never get trapped
      // scrolling a long question stem first. Only deliberate slow drags
      // scroll content, and only while it has room in that direction.
      if (!movedRef.current && Math.abs(dy) > 8) {
        movedRef.current = true;
        const entryV = Math.abs(dy) / Math.max(1, Date.now() - startT);
        if (scrollModeProp && entryV <= 0.75) {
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
        // Dragging a full page past the edge advances the DISPLAY index
        // live and carries the remainder into the next page — one drag can
        // traverse many pages without lifting the finger (feed-scroll
        // feel). The card remounts around the new display index while
        // swipeY stays continuous, so there is no visual jump; the parent
        // is told once at settle (flushParent), not per crossing. Bounds
        // come from the display mirror itself, never from a possibly-stale
        // render-scope value. A single move crosses at most one page
        // (moves stream at pointer frequency, far below a stage per event).
        if (snapDy <= -step && committedRef.current < o.itemCount - 1) {
          snapStartY -= step;
          snapDy += step;
          noteCrossed(1);
        } else if (snapDy >= step && committedRef.current > 0) {
          snapStartY += step;
          snapDy -= step;
          noteCrossed(-1);
        }
        // Rubber-band against COMMITTED: a killed snap already claimed its
        // page, so pushing further must resist even while the display
        // hasn't caught up yet.
        const edge = committedRef.current;
        let clamped = snapDy;
        if (edge <= 0 && clamped > 0) clamped *= 0.3;
        if (edge >= o.itemCount - 1 && clamped < 0) clamped *= 0.3;
        swipeY.set(clamped);
        // Feed the flick-velocity sampler (trailing window only).
        const nowT = Date.now();
        samples.push({ y: e.clientY, t: nowT });
        if (samples.length > 10) samples.splice(0, samples.length - 10);
      }
    };

    const finishGesture = (endY: number, endT: number) => {
      if (!tracking) return;
      if (deadRef.current) {
        tracking = false;
        gestureActiveRef.current = false;
        return;
      }
      tracking = false;
      gestureActiveRef.current = false;
      // Tap (never moved): don't judge position — complete the outstanding
      // journey, if any (tap = stay + interact), else rest silently.
      // Without this, the rebased offset of a tap mid-snap reads as a drag
      // past threshold and phantom-advances a page on every tap.
      if (!movedRef.current) {
        flushParent();
        // completeJourney glides home itself when nothing is outstanding.
        completeJourney(0);
        return;
      }
      const dt = endT - startT;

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
          flyTo(0, PAGER_SPRING);
        }
        // Live crossings can't happen in scroll mode, but flush anyway —
        // every gesture exit converges the parent (cheap no-op otherwise).
        flushParent();
        return;
      }

      // ── Ended in snap mode ─────────────────────────────────────
      // Shared settle decision (distance → flick → momentum projection).
      // Trailing-window release velocity: oldest sample still inside the
      // last 120ms. Single-sample gestures (tap) yield 0 and take the
      // distance path only. px/ms here (×1000 happens inside).
      const snapDy = endY - snapStartY;
      let releaseV = 0;
      const cutoff = endT - 120;
      for (let i = 0; i < samples.length; i++) {
        if (samples[i].t >= cutoff) {
          const sdt = Math.max(1, endT - samples[i].t);
          releaseV = (endY - samples[i].y) / sdt;
          break;
        }
      }
      // Signed fresh finger travel only (presentation offset carries the
      // killed snap's head start and must not count as new travel).
      settleOffset(snapDy, releaseV, dt, endY - startY, gestureBaseRef.current);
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
      // Crossings already ran locally — catch the parent up before
      // settling so it is never left behind the on-screen page.
      flushParent();
      flyTo(0, PAGER_SPRING);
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
  }, [disabled, swipeY, maxDriftRatio, scrollModeProp, flyTo, flushParent, settleOffset, clearWheelSettle, noteCrossed, completeJourney]);

  // ── External navigation adopt ──────────────────────────────────
  // Buttons, keyboard, and navigator jumps drive `currentIndex` from the
  // parent. Our own bursts echo back exactly onto the display index and
  // are ignored; anything else wins immediately — in-flight chains are
  // invalidated (gen) and their flights stopped. The dead latch applies
  // ONLY while a finger is still down (aborts that gesture's closures);
  // otherwise it would wedge wheel input after any button tap until the
  // next gallery press.
  //
  // Depends on the PROP ONLY — never on displayIndex. Depending on display
  // re-ran this effect on the gallery's own landings/crossings, where
  // prop≠display is the healthy mid-journey state (parent is told at
  // settle, not per step); the effect then mistook its own progress for an
  // outside jump and rolled the traverse back, cancelling every multi-step
  // journey ~4ms after each landing.
  React.useEffect(() => {
    if (currentIndex === displayIndex) return;
    commitGenRef.current += 1;
    if (gestureActiveRef.current) deadRef.current = true;
    flightRef.current?.stop();
    clearWheelSettle();
    gestureActiveRef.current = false;
    pendingRef.current = 0;
    swipeY.set(0);
    displayMirrorRef.current = currentIndex;
    committedRef.current = currentIndex;
    setDisplayIndex(currentIndex);
    movedRef.current = false;
  }, [currentIndex]);

  // ── Wheel support (desktop): discrete stepper, like keyboard ────
  // Walks ancestors up to <body>. If ANY scrollable ancestor can still
  // scroll in the wheel direction, lets native scroll happen. Otherwise one
  // notch = exactly one page, applied instantly (display + parent converge
  // in the same task, swipeY parked at rest): the same directness as the
  // arrow-key shortcuts, with no glide running that later input could halt.
  // Trackpads accumulate sub-notch deltas across ticks; a short lockout
  // after each step keeps fast spins controllable instead of runaway.
  //
  // Hit-testing here is deliberately NOT the old "is this an interactive
  // element" guard: a page turn must survive the cursor resting on a choice
  // button, a link or a label. Only a control that gives the wheel its own
  // meaning (see wheelOwnedByControl) keeps the notch.
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || disabled) return;

    let acc = 0;
    let lockUntil = 0;

    const onWheel = (e: WheelEvent) => {
      if (gestureActiveRef.current || deadRef.current) return;
      // Pinch-zoom (ctrl/meta + wheel) belongs to the browser — never hijack.
      if (e.ctrlKey || e.metaKey) return;
      if (wheelOwnedByControl(e.target, container)) return;
      if (Math.abs(e.deltaY) < 1) return;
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
      // Direction flip starts a fresh accumulation (no fighting).
      if (acc !== 0 && (acc > 0) !== (e.deltaY > 0)) acc = 0;
      acc += e.deltaY;
      if (Math.abs(acc) < 60) return;
      const now = Date.now();
      if (now < lockUntil) return;
      lockUntil = now + 120;
      const dir: 1 | -1 = acc > 0 ? 1 : -1;
      acc = 0;
      const o = stateRef.current;
      // Bounds against committed (includes any in-flight snap's claim).
      // Scrolling DOWN (deltaY > 0) advances, like dragging up.
      const want = committedRef.current + dir;
      if (want < 0 || want >= o.itemCount) return;
      // Instant cut, keyboard-style: kill any flight, park at rest, step
      // the display and converge the parent synchronously. Nothing keeps
      // animating, so nothing later can halt or desync it.
      commitGenRef.current += 1;
      flightRef.current?.stop();
      displayMirrorRef.current += dir;
      committedRef.current = displayMirrorRef.current;
      pendingRef.current += dir;
      setDisplayIndex(displayMirrorRef.current);
      swipeY.set(0);
      flushParent();
    };

    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [disabled, flushParent, swipeY]);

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
    prevVisible, nextVisible, movedRef, stageHeight, displayIndex,
  };
}

/* ────────────────────── The component ────────────────────────── */

export function VerticalSnapGallery<T>({
  items, currentIndex, onNavigateNext, onNavigatePrev, renderItem, onTap,
  disabled = false, rtl = false, className, cardClassName,
  // Flick-velocity bar: trailing-window reads of real flicks cluster at
  // 0.50–0.65px/ms, so 0.45 keeps them in with margin while staying ~2×
  // above tap/scroll noise (<0.3px/ms).
  threshold = 80, velocityThreshold = 0.45, maxDuration = 800, maxDriftRatio = 0.6,
  scrollMode: scrollModeProp = true,
}: VerticalSnapGalleryProps<T>) {
  const {
    containerRef, stageRef, swipeY, prevCardY, nextCardY,
    prevVisible, nextVisible, movedRef, displayIndex,
  } = useVerticalSnap({
    currentIndex, itemCount: items.length,
    onNavigateNext, onNavigatePrev, disabled,
    threshold, velocityThreshold, maxDuration, maxDriftRatio, scrollMode: scrollModeProp,
  });

  // Render from the DISPLAY index (leads the parent prop mid-traverse and
  // converges at settle) so multi-page glides never wait on parent renders.
  const shown = Math.max(0, Math.min(displayIndex, items.length - 1));
  const hasPrev = shown > 0;
  const hasNext = shown < items.length - 1;

  const handlePointerDown = React.useCallback(() => {
    movedRef.current = false;
  }, [movedRef]);

  // ── Stable page keys ────────────────────────────────────────────
  // Each slot renders a page keyed by its ITEM index, so a crossing
  // swaps slot ROLES (which transform/interactivity a page wears) instead
  // of remounting all three rendered React trees — free on clients where
  // a full-page remount was the heaviest part of every page turn.
  //
  // Fresh-mount parity is preserved explicitly: see the useLayoutEffect
  // below (scroll positions reset before paint) — the other fresh-mount
  // guarantee (no stale reconciled choice-button DOM) never applied to
  // page state, which is parent-owned, so preview→current upgrades flip
  // only `interactive`-gated subtrees in.
  const currentSlotRef = React.useRef<HTMLDivElement | null>(null);
  const lastShownRef = React.useRef<number | null>(null);
  React.useLayoutEffect(() => {
    const changed = lastShownRef.current !== shown;
    lastShownRef.current = shown;
    if (!changed) return;
    // A page entering the current slot had no pointer interaction while it
    // was a preview (pointer-events: none), so only re-entries of a page
    // that previously held the current slot can carry a non-zero scroll.
    // Reset every scrollable back to top — exactly what a fresh mount did.
    const root = currentSlotRef.current;
    if (!root) return;
    const reset = (el: HTMLElement) => {
      if (el.scrollHeight > el.clientHeight + 1 && el.scrollTop !== 0) {
        el.scrollTop = 0;
      }
    };
    reset(root);
    for (const el of root.querySelectorAll<HTMLElement>(SCROLL_CANDIDATE_SELECTOR)) {
      reset(el);
    }
  }, [shown]);

  // Pages announce themselves through three roles: only the current one
  // takes the live transform, owns taps, or renders backdrop edges.
  type Slot = { idx: number; role: -1 | 0 | 1 };
  const slots: Slot[] = [];
  if (hasPrev) slots.push({ idx: shown - 1, role: -1 });
  slots.push({ idx: shown, role: 0 });
  if (hasNext) slots.push({ idx: shown + 1, role: 1 });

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
        {slots.map(({ idx, role }) => {
          const isCurrent = role === 0;
          return (
            <motion.div
              key={`vsg-${idx}`}
              ref={isCurrent ? currentSlotRef : undefined}
              style={
                isCurrent
                  ? { y: swipeY }
                  : role === -1
                    ? { y: prevCardY, visibility: prevVisible, pointerEvents: "none" as const }
                    : { y: nextCardY, visibility: nextVisible, pointerEvents: "none" as const }
              }
              onClick={isCurrent ? () => { if (!movedRef.current) onTap?.(); } : undefined}
              // Off-screen neighbours skip rendering until a drag brings them
              // near (absolute inset-0 gives them size, so nothing collapses).
              // Keeps full-page slides at 60fps on phones (Apple §11).
              className={cn(
                isCurrent ? "relative w-full h-full" : "absolute inset-0 [content-visibility:auto]",
                cardClassName,
              )}
              aria-hidden={!isCurrent || undefined}
            >
              {renderItem(items[idx], idx, isCurrent)}
            </motion.div>
          );
        })}
      </div>
    </div>
  );
}
