/**
 * Osler motion helpers — reusable framer-motion variants + a user-facing
 * animations toggle.
 *
 * Design:
 *   - All shared variants live here so animations are consistent across
 *     the app (same easing, same durations, same stagger cadence).
 *   - Durations stay under 0.3s per AGENTS.md rule 8.
 *   - A user can disable all UI animations from Settings → Native Features.
 *     When disabled, the `AnimationsProvider` wraps the tree in
 *     `<MotionConfig reducedMotion="always">` which makes every motion
 *     component instant. The CSS in globals.css also forces
 *     `transition-duration: 0.01ms` on everything under
 *     `[data-animations="off"]` so non-framer transitions are covered too.
 */

import * as React from "react";
import { type Variants, type Transition } from "framer-motion";
import { createBooleanPref } from "@/lib/osler/prefs";
import { getPerformanceTier, isConstrainedDevice } from "@/lib/osler/performance";

/* ───────────────────────── Storage ────────────────────────────── */

const ANIMATIONS_KEY = "osler-animations-enabled";
const ANIMATIONS_EVENT = "osler-animations-changed";

const animationsPref = createBooleanPref({
  key: ANIMATIONS_KEY,
  fallback: true,
  // Written explicitly in both directions, because "the user turned motion on"
  // has to be distinguishable from "nobody has chosen yet" — the second follows
  // the device, the first overrides it. Builds before this wrote absence for
  // "on", so those users read as unset and keep following their device.
  encode: (enabled) => (enabled ? "true" : "false"),
});

export function isAnimationsEnabled(): boolean {
  if (typeof window === "undefined") return true;
  // Every tier animates. The tier decides which *effects* a device can afford
  // (blur, snapshots, layered shadows — see performance.ts), not whether the
  // interface moves at all: a weak device should feel smooth, not dead. The
  // switch is the only thing that stops motion, and it always wins.
  return animationsPref.get();
}

/**
 * Apply the switch. Returns false when the browser refused to store it — the
 * choice still applies for this session, but Settings has to say so.
 */
export function setAnimationsEnabled(enabled: boolean): boolean {
  if (typeof window === "undefined") return false;
  const persisted = animationsPref.set(enabled);
  applyAnimationsFlag(isAnimationsEnabled());
  window.dispatchEvent(new CustomEvent(ANIMATIONS_EVENT));
  return persisted;
}

/** Reflect the flag on <html data-animations="off"> so CSS can react. */
export function applyAnimationsFlag(enabled: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (enabled) root.removeAttribute("data-animations");
  else root.setAttribute("data-animations", "off");
}

/** React hook — re-renders when the user toggles animations in Settings. */
export function useAnimationsEnabled(): boolean {
  const [enabled, setEnabled] = React.useState(() => isAnimationsEnabled());
  React.useEffect(() => {
    const update = () => setEnabled(isAnimationsEnabled());
    update();
    window.addEventListener(ANIMATIONS_EVENT, update);
    return () => window.removeEventListener(ANIMATIONS_EVENT, update);
  }, []);
  return enabled;
}

/* ───────────────────────── Canonical tokens ─────────────────────
 * Single source of truth for every animation in the app. Components must
 * read from these tokens — never hardcode durations, easings, or spring
 * configs inline. This is what makes the whole site share one rhythm.
 *
 * Durations are ≤0.28s (≤0.3s rule) except for ambient loops (skeleton
 * shimmer, voice orb) which are exempt. One easing curve everywhere so
 * fades, slides, and disclosures feel like the same system.
 */

/**
 * The tier is read once per page load: it is a boot fact, and a mid-session Low
 * Power Mode change lands on the next load. On the minimal tier every duration
 * is shortened and every spring becomes a short tween, so a weak device moves
 * quickly and cheaply (transform and opacity) instead of springing exactly like
 * a desktop — the point of the tier is that it feels smooth, not that it feels
 * still.
 */
const TIER = getPerformanceTier();
const shortMotion = TIER === "minimal";

export const MOTION_DURATION = shortMotion
  ? {
      /** Micro-interactions, icon pops, tooltip fades. */
      fast: 0.1,
      /** Quick fades, disclosure chevrons, inline feedback. */
      quick: 0.13,
      /** Default for cards, list items, loading states. */
      base: 0.15,
      /** Standard for fades and slides. */
      normal: 0.16,
      /** Hero, page-level, or larger surfaces. */
      slow: 0.18,
    }
  : {
      /** Micro-interactions, icon pops, tooltip fades. */
      fast: 0.15,
      /** Quick fades, disclosure chevrons, inline feedback. */
      quick: 0.2,
      /** Default for cards, list items, loading states. */
      base: 0.22,
      /** Standard for fades and slides. */
      normal: 0.25,
      /** Hero, page-level, or larger surfaces. */
      slow: 0.28,
    };

export const MOTION_EASE = {
  /** The one easing curve for all UI motion. */
  standard: [0.32, 0.72, 0, 1] as const,
} as const;

/** MOTION_EASE.standard as a CSS cubic-bezier() string, for inline style transitions. */
export const MOTION_EASE_CSS = `cubic-bezier(${MOTION_EASE.standard.join(", ")})`;

/** A spring on every tier above minimal; a short tween on minimal. */
const spring = (config: { stiffness: number; damping: number }): Transition =>
  shortMotion
    ? { duration: MOTION_DURATION.fast, ease: MOTION_EASE.standard }
    : { type: "spring", ...config };

export const MOTION_SPRING = {
  /** Layout, tab indicators, nav — snappy and precise. */
  snappy: spring({ stiffness: 380, damping: 30 }),
  /** Cards and list items — softer settle. */
  soft: spring({ stiffness: 280, damping: 26 }),
  /** Bouncy entrances — stat tiles, disclosure icons. */
  pop: spring({ stiffness: 450, damping: 24 }),
  /**
   * Push / pop navigation (NavigationStack layers + swipe-back snap-back).
   * Critically damped (zeta ~1.0: 35 / 2*sqrt(300)), so the layer glides to
   * rest with zero overshoot instead of slingshotting past x:0. Per Apple
   * §4 this is the default for UI the user didn't flick — bounce is
   * reserved for momentum-driven gestures, and a programmatic push has none.
   * Deliberately calmer than `snappy` so rapid folder drilling stays quiet.
   */
  push: spring({ stiffness: 300, damping: 35 }),
  /**
   * Full-page pager snaps (VerticalSnapGallery — Reels/TikTok-style quiz
   * + flashcard paging). Critically damped (zeta ~0.9: 40 / 2*sqrt(500))
   * so a full-stage trip lands in ~200ms with ZERO overshoot: only ±1
   * neighbours are rendered, so any overshoot past the target page flashes
   * blank space. The energy comes from the release-velocity handoff, not
   * from bounce. Faster than `push` (which reads as sluggish across a full
   * page) but equally overshoot-free.
   */
  pager: spring({ stiffness: 500, damping: 40 }),
  /**
   * The proximity sidebar's reveal. Critically damped (zeta ~1.0: 45 /
   * 2*sqrt(500)), so it settles in ~220ms with zero overshoot.
   *
   * Critically damped is not a taste call here: the panel's travel and the
   * two columns' widths are driven by ONE progress value, so the panel's
   * leading edge stays flush with the question column at every frame. An
   * overshoot would let the panel cross that edge and paint over the
   * question for a frame or two. One spring, one motion, no drift (Apple
   * §3: animate from the presentation value, and let a re-target carry the
   * velocity).
   */
  proxReveal: spring({ stiffness: 500, damping: 45 }),
};

export const MOTION_TRANSITION = {
  fast: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.standard } as Transition,
  quick: { duration: MOTION_DURATION.quick, ease: MOTION_EASE.standard } as Transition,
  base: { duration: MOTION_DURATION.base, ease: MOTION_EASE.standard } as Transition,
  normal: { duration: MOTION_DURATION.normal, ease: MOTION_EASE.standard } as Transition,
  slow: { duration: MOTION_DURATION.slow, ease: MOTION_EASE.standard } as Transition,
  /**
   * Scroll-away chrome (app bar, QBank hub header). Height does the layout
   * work on a slightly longer, eased curve so the reclaim reads as one
   * smooth motion; opacity finishes earlier so content is gone before it
   * would be visible mid-squish.
   */
  collapseBar: {
    height: { duration: MOTION_DURATION.quick, ease: MOTION_EASE.standard },
    opacity: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.standard },
  } as Transition,
} as const;

/* ───────────────────────── Dialog materialise ────────────────────── */

/**
 * A modal forms in front of the page instead of sliding over it flat: the
 * surface comes up out of a blur while it scales and fades. Fade-and-zoom
 * alone is the web pattern (a card travelling across the viewport); the blur
 * is what makes it read as materialising at its own depth.
 *
 * Spread into a motion object and override `y`/`scale` per surface:
 *   initial={{ ...MODAL_MATERIALISE.enter, y: 12 }}
 *   animate={MODAL_MATERIALISE.rest}
 *   exit={{ ...MODAL_MATERIALISE.enter, y: 12 }}
 */
export const MODAL_MATERIALISE = {
  enter: { opacity: 0, scale: 0.96, filter: "blur(12px)" },
  rest: { opacity: 1, scale: 1, filter: "blur(0px)" },
} as const;

/**
 * The same motion with no blur, for surfaces that must not pay for a filter
 * layer. The blur flag is not a CSS-only concern: a framer `filter` is an
 * inline style, so `[data-blur="off"]` in globals.css cannot reach it, and the
 * minimal tier - whose whole point is that blur is off - would otherwise get a
 * 12px filter on the surface that opens most often.
 *
 * Gated on the TIER, not on isBlurActive(). That one also folds in the
 * frosted-material preference, which is off by default and is about backdrop
 * passes on persistent chrome; a 200ms enter blur on a dialog is a transition,
 * not a material. Coupling the two would quietly delete the materialise for
 * every user who never opted into frosted glass.
 */
export const MODAL_FADE_SCALE = {
  enter: { opacity: 0, scale: 0.96 },
  rest: { opacity: 1, scale: 1 },
} as const;

/** Pick the materialise values this device can afford. Call at render. */
export function modalMaterialise() {
  return isConstrainedDevice() ? MODAL_FADE_SCALE : MODAL_MATERIALISE;
}

/**
 * Drop the filter once a modal has settled. `blur(0px)` is still a live
 * filter layer: it keeps the whole surface rasterised while it is open and
 * can leave text a touch soft, for no visual gain once the animation is done.
 * Call from `onAnimationComplete`; the exit re-adds the blur on its own.
 * Deferred a frame so it lands after the last style write, not during it.
 */
export function settleMaterialise(el: HTMLElement | null | undefined) {
  if (!el) return;
  requestAnimationFrame(() => el.style.removeProperty("filter"));
}

/* ───────────────────────── Shared variants ────────────────────── */

/** Smooth, slightly-snappy spring used for layout-level animations. */
export const springSnappy: Transition = MOTION_SPRING.snappy;

/** Soft spring for cards / list items. */
export const springSoft: Transition = MOTION_SPRING.soft;

/** Bouncy spring for entrances that need a little pop. */
export const springPop: Transition = MOTION_SPRING.pop;

/** Standard ease for fades and slides. */
export const easeOut: Transition = MOTION_TRANSITION.normal;
export const easeOutSlow: Transition = MOTION_TRANSITION.slow;

/** Fade + lift up. Use for cards / list items entering the viewport. */
export const fadeUp: Variants = {
  hidden: { opacity: 0, y: 8 },
  visible: { opacity: 1, y: 0 },
};

/** Fade + slide in from the inline-start side. Use for nested pages. */
export const fadeSlideStart: Variants = {
  hidden: { opacity: 0, x: -12 },
  visible: { opacity: 1, x: 0 },
};

/** Fade + slide in from the inline-end side. Use for forward nav. */
export const fadeSlideEnd: Variants = {
  hidden: { opacity: 0, x: 12 },
  visible: { opacity: 1, x: 0 },
};

/** Pure fade — use when motion would be distracting (e.g. tooltips). */
export const fade: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1 },
};

/** Scale-in — use for popovers / dialogs / sheets. */
export const scaleIn: Variants = {
  hidden: { opacity: 0, scale: 0.96 },
  visible: { opacity: 1, scale: 1 },
};

/**
 * Stagger container — children with `variants={fadeUp}` (or any variant
 * with `hidden`/`visible` keys) animate in sequence. Use on the parent
 * `<Motion.div variants={staggerContainer} initial="hidden" animate="visible">`.
 *
 * `staggerChildren` is small so lists don't feel slow even with many items.
 */
export const staggerContainer: Variants = {
  hidden: {},
  visible: {
    transition: {
      staggerChildren: 0.04,
      delayChildren: 0.02,
    },
  },
};

/** Slightly larger stagger for hero sections (fewer items, more drama). */
export const staggerContainerSlow: Variants = {
  hidden: {},
  visible: {
    transition: {
      staggerChildren: 0.08,
      delayChildren: 0.04,
    },
  },
};

/**
 * Zero-stagger container — children with `variants={fadeUp}` all animate
 * together in one sweep. Use for large grids (50+ cards) where a per-card
 * stagger makes the tail start seconds late and reads as still loading.
 */
export const staggerContainerFlat: Variants = {
  hidden: {},
  visible: {
    transition: {
      staggerChildren: 0,
      delayChildren: 0,
    },
  },
};

/* ───────────────────────── Motion-Primitives-inspired recipes ────────
 * Adapted from Motion Primitives patterns (motion-primitives.com) per
 * `docs/design-library-roadmap.md` § "Establish an interaction layer".
 * Every duration is ≤0.3s and every pattern respects reduced-motion via
 * the `AnimationsProvider` wrapping the tree in `<MotionConfig
 * reducedMotion="always">` when the user opts out.
 */

/** List item enter — subtle fade + 4px lift. Use for grids of cards.
 * Smaller than `fadeUp` so a 6-card grid feels like a single sweep. */
export const listItemEnter: Variants = {
  hidden: { opacity: 0, y: 4 },
  visible: { opacity: 1, y: 0 },
};

/** Tab indicator — used by `<SegmentedControl>` and pill tabs.
 * Pair with `layoutId` on the moving element so Framer animates the
 * shared-layout transition between two positions. */
export const tabIndicator: Transition = MOTION_SPRING.snappy;

/** Disclosure / accordion open — animates height + opacity together.
 * Apply to the inner content wrapper of an expandable section. */
export const disclosureVariants: Variants = {
  hidden: { opacity: 0, height: 0 },
  visible: {
    opacity: 1,
    height: "auto",
    transition: MOTION_TRANSITION.normal,
  },
  exit: {
    opacity: 0,
    height: 0,
    transition: MOTION_TRANSITION.quick,
  },
};

/** Press feedback — a 0.97 scale on tap, restored on release.
 * Use on `Motion.button` with `whileTap="press"`. */
export const pressFeedback: Variants = {
  rest: { scale: 1 },
  press: { scale: 0.97, transition: MOTION_TRANSITION.fast },
};

/** Stacked panel enter — used by `<AnimatePresence>` for sheets, drawers,
 * and stacked modals that slide in from a consistent edge. */
export function stackedPanelEnter(edge: "start" | "end" | "bottom" | "top" = "bottom") {
  const dir =
    edge === "bottom" ? { y: 16 } :
    edge === "top" ? { y: -16 } :
    edge === "start" ? { x: -16 } :
    { x: 16 };
  return {
    initial: { opacity: 0, ...dir },
    animate: { opacity: 1, x: 0, y: 0 },
    exit: { opacity: 0, ...dir, transition: MOTION_TRANSITION.quick },
    transition: MOTION_TRANSITION.normal,
  };
}

/**
 * Page-level enter — used by AppShell's main content area when the View
 * Transitions API is unavailable. Keeps the feel of a native push nav.
 */
export const pageEnter: Variants = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0, transition: MOTION_TRANSITION.normal },
  exit: { opacity: 0, y: -6, transition: MOTION_TRANSITION.quick },
};

/**
 * Instagram-carousel-style slide transition for card-based views.
 * Returns `initial`/`animate`/`exit`/`transition` props for a `Motion.div`
 * inside `<AnimatePresence mode="wait">`.
 *
 * @param dir  - navigation direction ("next" or "prev")
 * @param rtl  - right-to-left layout flag
 */
export function carouselSlide(dir: "next" | "prev", rtl: boolean) {
  const sign = rtl ? -1 : 1;
  const enterX = dir === "next" ? sign * 80 : -sign * 80;
  return {
    initial: { opacity: 0, scale: 0.92, x: enterX },
    animate: { opacity: 1, scale: 1, x: 0 },
    exit: { opacity: 0, scale: 0.92, x: -enterX },
    transition: MOTION_SPRING.snappy,
  };
}
