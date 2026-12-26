"use client";

/**
 * NavigationStack — iOS NavigationController-style stacked pages.
 *
 * Renders a home layer that is always present underneath, with one or more
 * subpage overlays stacked on top. Each subpage slides in from the
 * inline-end side. The topmost subpage can be dragged back to dismiss
 * (calling `onBack`), revealing the subpage (or home) underneath.
 *
 * The home layer is FIXED — it does not move or parallax during the drag.
 * It only dims (opacity fade) when any subpage is open, and brightens back
 * to full opacity when all subpages are dismissed. This gives the "fixed
 * and fading in from behind" effect the user expects from iOS Settings.
 *
 * Features:
 *   • Home layer is fixed at x:0 — no horizontal movement, no parallax.
 *   • Home layer dims to 65% opacity when any subpage is open.
 *   • Subpages slide in from the right (LTR) or left (RTL) on a
 *     critically-damped push spring — no overshoot, enter/exit mirrored.
 *   • Supports NESTED subpages — pass an array to `subpage` to stack
 *     multiple levels (e.g. home → section → sub-section → detail).
 *     Each level slides in on top of the previous. Drag-back pops the
 *     topmost level only, revealing the one underneath.
 *   • Drag the topmost subpage to go back. dragSnapToOrigin handles
 *     snap-back when the threshold isn't met.
 *   • Velocity-aware commit: a fast flick triggers back even below the
 *     distance threshold.
 *   • Uses the shared `useSwipeBackDismiss` hook internally — the exact
 *     same drag logic as standalone overlays (AI Assistant, Lab Values,
 *     Notes Panel, Article Modal, Quiz Settings, OSCE phases), so the
 *     gesture feels identical everywhere.
 *
 * Usage (single subpage — backwards compatible):
 *   <NavigationStack
 *     home={<SettingsHomeList />}
 *     subpage={activeSection ? <SettingsSubpage section={activeSection} /> : null}
 *     onBack={goHome}
 *     rtl={rtl}
 *     className="flex-1 min-h-0"
 *   />
 *
 * Usage (nested subpages — multi-level stack):
 *   <NavigationStack
 *     home={<DecksGrid />}
 *     subpage={[
 *       activeDeck && <SubdecksView deck={activeDeck} />,
 *       activeSubdeck && <CardListView subdeck={activeSubdeck} />,
 *     ].filter(Boolean)}
 *     onBack={popOne}
 *     rtl={rtl}
 *   />
 */

import * as React from "react";
import {
  m as Motion,
  AnimatePresence,
  useAnimationControls,
  useIsPresent,
} from "framer-motion";
import { cn } from "@/lib/utils";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { MOTION_SPRING, MOTION_TRANSITION } from "@/lib/osler/motion";

export interface NavigationStackProps {
  /** The home layer — always rendered underneath. */
  home: React.ReactNode;
  /**
   * The subpage overlay(s). Pass:
   *   • `null` / `undefined` → only home shows.
   *   • A single ReactNode → one subpage on top of home.
   *   • An array of ReactNodes → nested stack, topmost is last. Each
   *     level stacks on top of the previous; drag-back pops the topmost.
   *     Falsy entries in the array are filtered out.
   */
  subpage?: React.ReactNode | React.ReactNode[] | null;
  /**
   * Called when the user drags the topmost subpage back past the
   * threshold. The parent should update state to remove the topmost
   * subpage from the array (or set subpage to null if only one).
   */
  onBack: () => void;
  /** Right-to-left layout. Subpages enter from the left and drag-left goes back. */
  rtl?: boolean;
  /**
   * Force-disable the drag-to-dismiss gesture even when a subpage is open.
   * Used by readers while an immersive mode owns horizontal touch gestures
   * (e.g. the article highlighter — swiping to move text-selection handles
   * must never dismiss the page).
   */
  swipeDisabled?: boolean;
  /** Additional className for the outer container. */
  className?: string;
  /** Additional className for the home layer. */
  homeClassName?: string;
  /** Additional className for every subpage overlay. */
  subpageClassName?: string;
}

/**
 * One stacked subpage layer.
 *
 * The layer owns its enter animation through animation controls instead of
 * a declarative `animate={{ x: 0 }}`, for two failure modes a declarative
 * target cannot recover from:
 *
 *   • Grabbing the layer while it is still sliding in. The drag gesture
 *     used to be live from the first frame, so a press-and-move on the
 *     incoming page (a folder card tap with any pointer travel) started a
 *     drag that interrupted the push spring; on release below the dismiss
 *     threshold `dragSnapToOrigin` returned the layer to where the drag
 *     began — mid-enter — and nothing ever animated it the rest of the
 *     way. The page sat half-open over its parent (the EBM → AI Generated
 *     report: parent folder visible on the left, child clipped on the
 *     right). Drag now arms only once the enter spring has settled.
 *   • An enter spring that never settles (starved frames under load, a
 *     paused animation). A watchdog snaps the layer to x:0 if the spring
 *     has not finished shortly after mount, so a subpage can never rest
 *     at a fractional offset. It stands down while the layer is exiting
 *     (`useIsPresent`) so a quick pop still slides out.
 *
 * Every layer also carries an explicit z-index by depth. Without one, a
 * positioned descendant of an underlying layer (the folder cards' overflow
 * button is `relative z-10`) paints — and hit-tests — above the opaque
 * layer covering it, because the covering layer's transform makes it a
 * stacking context with z-index auto while the button's z-10 competes in
 * the parent context. The menu dots of the covered folder showed through
 * the page on top of it.
 */
function NavigationStackLayer({
  enterX,
  depth,
  isTop,
  dismissProps,
  className,
  children,
}: {
  enterX: string;
  depth: number;
  isTop: boolean;
  dismissProps: ReturnType<typeof useSwipeBackDismiss>;
  className?: string;
  children: React.ReactNode;
}) {
  const controls = useAnimationControls();
  const isPresent = useIsPresent();
  const [entered, setEntered] = React.useState(false);
  const enteredRef = React.useRef(false);
  const presentRef = React.useRef(isPresent);
  presentRef.current = isPresent;

  React.useEffect(() => {
    let cancelled = false;
    const settle = () => {
      if (cancelled || enteredRef.current) return;
      enteredRef.current = true;
      setEntered(true);
    };
    void controls
      .start({ x: 0, transition: MOTION_SPRING.push })
      .then(settle)
      .catch(settle);
    // Watchdog: the push spring settles in ~400ms; if it has not finished
    // well past that, snap to rest instead of leaving the layer offset.
    const watchdog = window.setTimeout(() => {
      if (!enteredRef.current && presentRef.current) {
        controls.set({ x: 0 });
        settle();
      }
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(watchdog);
    };
    // Mount-only: the enter runs once per layer; depth/top changes must
    // not replay it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dragProps = isTop && entered && isPresent ? dismissProps : {};
  return (
    <Motion.div
      initial={{ x: enterX }}
      animate={controls}
      exit={{ x: enterX }}
      // Critically-damped push spring (no overshoot): enter and exit
      // share the same curve so the path is symmetric (Apple §7).
      // The swipe-back snap-back matches via the hook's dragTransition.
      transition={MOTION_SPRING.push}
      {...dragProps}
      // Covered layers must not take focus or read to assistive tech.
      inert={!isTop || !isPresent}
      aria-hidden={!isTop || !isPresent}
      style={{ ...dragProps.style, zIndex: depth + 1 }}
      className={cn("absolute inset-0 bg-background shadow-e4", className)}
    >
      {children}
    </Motion.div>
  );
}

export function NavigationStack({
  home,
  subpage,
  onBack,
  rtl = false,
  swipeDisabled = false,
  className,
  homeClassName,
  subpageClassName,
}: NavigationStackProps) {
  // Normalize `subpage` into a flat array of non-null ReactNodes.
  // This lets callers pass a single node (backwards compatible), an
  // array of nodes (nested pages), or null/undefined (home only).
  const pages: React.ReactNode[] = React.useMemo(() => {
    if (subpage == null) return [];
    if (Array.isArray(subpage)) {
      return subpage.filter((p): p is React.ReactNode => p != null && p !== false);
    }
    if (subpage === false) return [];
    return [subpage];
  }, [subpage]);

  const hasPages = pages.length > 0;
  // Subpages enter from the right (LTR) or left (RTL).
  const enterX = rtl ? "-100%" : "100%";

  // The topmost subpage gets the drag-to-dismiss behavior. We use the
  // shared `useSwipeBackDismiss` hook — the exact same logic used by
  // standalone overlays (AI Assistant, Lab Values, etc.) — so the
  // gesture feels identical everywhere in the app.
  const dismissProps = useSwipeBackDismiss({
    onDismiss: onBack,
    direction: "horizontal",
    rtl,
    disabled: !hasPages || swipeDisabled,
  });

  return (
    <div
      className={cn(
        // WEBKIT-FLEX-HEIGHT FIX: the stack is a flex column child wherever it
        // mounts (studio roots pass flex-1 min-h-0), so its height comes from
        // the flex algorithm instead of a `h-full` percentage chain — older
        // WebKit treats flexed parent heights as indefinite for percentage
        // children, which collapsed this box to 0 and clipped the
        // absolute-inset-0 home/subpage layers entirely (the "content does
        // not show" report). `flex flex-col` keeps that true for callers.
        "relative overflow-hidden flex flex-col",
        className,
      )}
    >
      {/* Home layer — FIXED at x:0. Only opacity changes (dims softly when
          any subpage is open, brightens when all are dismissed). No parallax,
          no horizontal movement, no scaling. This gives the "fixed and
          fading in from behind" effect. The dim is a calm tween (springs can
          overshoot opacity past 1 and flash) and stays shallow (0.85) so
          rapid folder drilling doesn't strobe the home layer. */}
      <Motion.div
        initial={false}
        animate={{ opacity: hasPages ? 0.85 : 1 }}
        transition={MOTION_TRANSITION.normal}
        style={{ zIndex: 0 }}
        inert={hasPages}
        aria-hidden={hasPages}
        className={cn("absolute inset-0", homeClassName)}
      >
        {home}
      </Motion.div>

      {/* Stacked subpage overlays — each slides in from the inline-end
          side. Only the topmost is draggable (gets `dismissProps`); the
          ones underneath are static layers revealed as the topmost is
          dragged away. AnimatePresence handles enter/exit for each.
          Layers key off the caller's element key when present (e.g. a
          folder uid), so pushing/popping/sibling-switching animates per
          layer instead of hot-swapping one index-keyed slot. */}
      <AnimatePresence initial={false}>
        {pages.map((page, idx) => {
          const isTop = idx === pages.length - 1;
          const layerKey =
            React.isValidElement(page) && page.key != null
              ? `navstack-page-${String(page.key)}`
              : `navstack-page-${idx}`;
          return (
            <NavigationStackLayer
              key={layerKey}
              enterX={enterX}
              depth={idx}
              isTop={isTop}
              dismissProps={dismissProps}
              className={subpageClassName}
            >
              {page}
            </NavigationStackLayer>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
