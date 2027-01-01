"use client";

/**
 * Swipeable sheet surfaces — the two sheet primitives split out of
 * ui-primitives.tsx (verbatim, no behaviour change).
 *
 * They are the only primitives in that file that build their own motion
 * element around Radix's Dialog Content and carry a whole gesture state
 * machine, so they were most of the file's tail. `ui-primitives.tsx`
 * re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import { X as XIcon } from "lucide-react";
import * as SheetPrimitive from "@radix-ui/react-dialog";
import { SheetOverlay, SheetPortal } from "@/components/ui/sheet";
import { useReturnFocusHandler } from "@/components/ui/return-focus";
import { m as Motion, animate, useMotionValue, useReducedMotion } from "framer-motion";
import { MOTION_SPRING, MOTION_TRANSITION, useAnimationsEnabled } from "@/lib/osler/motion";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "../i18n-provider";

/* ─── SwipeableSheetContent ───────────────────────────────────────────
 * Bottom sheet whose ENTIRE surface — background, border, radius, close
 * button and content — tracks the finger. It renders the sheet shell
 * itself on a motion element (Motion.create on Radix's Dialog Content)
 * instead of nesting a drag wrapper inside <SheetContent>: a body-only
 * wrapper leaves the shell parked while its children slide out of it.
 *
 * iOS sheet physics: a 44px full-width grab strip arms the gesture
 * (dragControls — the scrollable body below keeps native scrolling since
 * dragListener is false), downward travel is free and upward is locked,
 * a fast flick commits the dismiss regardless of distance, and a release
 * below the threshold springs back with the release velocity handed off.
 * The Radix overlay scrim tracks the drag (brightens as the sheet travels
 * down) and brightens back in lockstep on release. A committed dismiss just
 * calls onClose(): Radix's own exit animation (slide-out-to-bottom)
 * continues from the current drag offset, so there is no seam between the
 * gesture and the close.
 *
 * Reopen safety: Radix REUSES this element when the sheet is reopened
 * before the exit animation finishes (and keeps it mounted indefinitely if
 * that animation never completes — backgrounded tab). A committed dismiss
 * leaves the drag offset at the sheet's full height, so a reused instance
 * would remount off-screen behind the dimmed overlay with a dead grab
 * handle. The data-state watcher below re-synchronizes the whole gesture
 * surface whenever the sheet reports "open" again.
 *
 * Usage instead of <SheetContent side="bottom">:
 *   <SwipeableSheetContent onClose={() => setOpen(false)}>
 *     ...sheet content...
 *   </SwipeableSheetContent>
 */

// Radix's Content re-declares React's DOM onDrag*/onAnimationStart handlers,
// which collide with framer-motion's same-named gesture/animation props on the
// merged component type — omitting them lets framer's signatures win.
type SheetContentProps = Omit<
  React.ComponentProps<typeof SheetPrimitive.Content>,
  "onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart"
>;
const MotionSheetContent = Motion.create(
  SheetPrimitive.Content as React.ForwardRefExoticComponent<
    SheetContentProps & React.RefAttributes<HTMLDivElement>
  >,
);

// Mirrors the side="bottom" recipe in @/components/ui/sheet — keep in sync.
// Two deliberate deviations: `transition` is dropped because Tailwind's
// transition-property includes `transform`, which would lag framer's
// per-frame drag updates behind the finger; and `fill-mode-both` is
// scoped to the closed state, because a forwards-filling ENTER animation
// keeps claiming `transform` while open and would mask the drag offset.
const SWIPEABLE_SHEET_CLASSES = cn(
  "bg-card fixed inset-x-0 bottom-0 z-50 flex flex-col gap-4 rounded-t-2xl border-t shadow-e3 overflow-hidden",
  // Enter and exit are transitions written from JS (see the slide effect
  // below), not keyframes: a keyframe restarts when it is interrupted, so a
  // sheet reopened mid-exit jumped back to the bottom and slid up again from
  // there. A transition resumes from the value on screen.
  // Radix's Presence only waits for `animationend` — it never listens for
  // `transitionend` — so this no-op keyframe is what keeps the element mounted
  // for as long as the exit transition runs. Its duration must be >= the exit
  // transition's, or the sheet pops mid-slide.
  "data-[state=closed]:[animation:osler-sheet-hold_260ms_linear_both]",
);

/** Dismiss commits past this drag distance (px) or downward velocity (px/s). */
const SHEET_DISMISS_DISTANCE = 96;
const SHEET_DISMISS_VELOCITY = 500;
/**
 * Projection horizon, in seconds: the drag is judged where the surface would
 * come to rest under its release velocity, not where the finger left the glass.
 * A slow drag to just under the distance threshold still snaps back; the same
 * drag with real momentum commits, which is what a flick is.
 */
const SHEET_PROJECTION_S = 0.15;

type SwipeableSheetContentProps = SheetContentProps & {
  /** Called when the user drags or flicks far enough to close the sheet. */
  onClose: () => void;
};

export function SwipeableSheetContent({ onClose, className, children, onCloseAutoFocus, ...props }: SwipeableSheetContentProps) {
  const { t } = useI18n();
  const handleCloseAutoFocus = useReturnFocusHandler(onCloseAutoFocus);
  const contentRef = React.useRef<HTMLDivElement>(null);
  // Direct motion value, written 1:1 from pointermove — no framer drag
  // machinery (dragConstraints/dragElastic/dragControls) in the hot path,
  // so the sheet mirrors the finger exactly on every frame. Framer's
  // `animate()` takes over only on release, for the smooth settle/exit.
  const y = useMotionValue(0);
  // Scrim opacity rides the same gesture (1 → 0.3 at full travel) — the iOS
  // cue that the page behind is "letting go". Applied to the Radix overlay
  // (the content's previous sibling in the portal) through the change
  // listener below; reaching 1 clears the inline style so the stylesheet
  // owns the resting state again.
  const scrim = useMotionValue(1);
  const scrimElRef = React.useRef<HTMLElement | null>(null);
  const reduceMotion = useReducedMotion();
  // Locks re-grabs while the dismiss fly-out is in flight — stopping that
  // animation resolves its promise, which would fire onClose under the
  // user's finger if they caught the sheet mid-exit.
  const dismissLock = React.useRef(false);
  // Cancels the dismiss fly-out's onClose callback — stopping the spring
  // (reopen-restore) resolves its promise, and that stale close must not
  // re-close a sheet the user just reopened.
  const dismissCancelRef = React.useRef<(() => void) | null>(null);
  const gesture = React.useRef<{ startY: number; startOffset: number; current: number; height: number; samples: { t: number; y: number }[] } | null>(null);
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  // During the drag the transform is written STRAIGHT to the DOM inside the
  // pointer event — the paint lands in that frame with zero scheduler hop.
  // (Framer's y.set() rides its frame loop, which costs one frame of lag.)
  const applyY = (px: number) => {
    const el = contentRef.current;
    if (el) el.style.transform = `translateY(${px}px)`;
  };

  // The overlay is rendered immediately before the content in the portal.
  const findScrim = (): HTMLElement | null => {
    if (scrimElRef.current?.isConnected) return scrimElRef.current;
    const sib = contentRef.current?.previousElementSibling as HTMLElement | null;
    if (sib?.dataset.slot === "sheet-overlay") scrimElRef.current = sib;
    return scrimElRef.current;
  };

  // Reopen restore — see the component doc comment. Runs once on mount
  // (fresh mount while open) and again whenever data-state flips back to
  // "open" (Radix element reuse on a quick reopen). Must run in layout
  // phase BEFORE the browser paints the enter animation: the CSS slide
  // keyframe's implicit end is the element's current inline transform, so
  // a stale `translateY(<height>px)` from the dismissed gesture would make
  // the re-enter animate to off-screen and stick there (the bug in Variant
  // B — a fresh mount whose DOM node was reused still carried 560px). An
  // after-paint effect is too late — the animation already snapshotted its
  // end state. Clearing the direct inline transform + motion value before
  // paint, and stopping the in-flight dismiss spring, keeps the enter at 0.
  // Reopen detection must survive both mount styles Radix uses:
  // - fresh mount after full unmount (new DOM node, new component instance)
  // - element reuse when reopening before the exit animation finishes
  // A per-element observer attached once at mount misses the second mount
  // when the component instance is reused (effect with [] doesn't re-run and
  // the old node is detached). Observing the portal subtree catches every
  // data-state flip regardless of which instance or DOM node carries it, and
  // the initial poll handles the case where data-state is already "open"
  // before the observer attaches.
  // Enter and exit, as transitions on the inline transform.
  //
  // The sheet has to be able to turn around mid-flight: a surface reopened
  // while it is still leaving must return along the path it left on, not
  // restart from the edge (apple-design §3, §7). Only a transition does that —
  // interrupting one resumes from the value currently on screen, while an
  // interrupted keyframe starts over.
  //
  // Radix keeps the element mounted only while a CSS *animation* is running
  // (Presence reads computed animationName and listens for animationend; there
  // is no transitionend path), hence the hold keyframe on the closed state in
  // SWIPEABLE_SHEET_CLASSES.
  const slideTimer = React.useRef<number | undefined>(undefined);
  const currentY = (node: HTMLElement) => {
    try {
      const m = new DOMMatrix(getComputedStyle(node).transform).m42;
      return Number.isFinite(m) ? m : 0;
    } catch {
      return 0;
    }
  };
  // The motion value stays the owner of the transform (framer writes it on
  // every render of style={{ y }}), so the transition target is written
  // through BOTH: y, so a later framer render cannot overwrite the inline
  // transform back to the old value mid-transition, and the inline style, so
  // the frame lands now rather than on framer's next tick.
  const write = (node: HTMLElement, px: number) => {
    y.jump(px);
    node.style.transform = px === 0 ? "" : `translateY(${px}px)`;
  };
  const slideTo = (node: HTMLElement, from: number, to: number, durationMs: number) => {
    window.clearTimeout(slideTimer.current);
    y.stop();
    node.style.transition = "none";
    write(node, from);
    // Flush, so the transition below starts from `from` and not from wherever
    // the previous one had reached.
    void node.offsetHeight;
    if (durationMs === 0) {
      write(node, to);
      return;
    }
    node.style.transition = `transform ${durationMs}ms cubic-bezier(0.32, 0.72, 0, 1)`;
    write(node, to);
    slideTimer.current = window.setTimeout(() => {
      node.style.transition = "";
      // At rest, drop the identity transform entirely — a lingering
      // translateY(0px) keeps the sheet composited (iPadOS floats the
      // keyboard inside editors).
      if (to === 0) write(node, 0);
    }, durationMs + 40);
  };

  React.useLayoutEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    let mo: MutationObserver | null = null;
    let rafId = 0;
    let cancelled = false;
    const settle = () => {
      dismissCancelRef.current?.();
      dismissCancelRef.current = null;
      dismissLock.current = false;
      // `y` is left to slideTo: resetting it here would write an identity
      // transform in between and shorten the return the user just asked for.
      scrim.set(1);
      const overlay = findScrim();
      if (overlay) overlay.style.opacity = "";
    };
    const checkNode = (node: HTMLElement | null) => {
      if (!node) return;
      const state = node.getAttribute("data-state");
      if (state === "open") {
        // Read the live position BEFORE anything resets it: on a reopen inside
        // the exit this is the point on screen the surface returns from.
        const from = currentY(node);
        settle();
        if (reduceMotion) {
          slideTo(node, 0, 0, 0);
          return;
        }
        slideTo(node, from > 1 ? from : node.offsetHeight, 0, 280);
        return;
      }
      if (state === "closed") {
        const height = node.offsetHeight;
        if (!height) return;
        y.stop();
        if (reduceMotion) {
          slideTo(node, 0, height, 0);
          return;
        }
        slideTo(node, currentY(node), height, 240);
      }
    };
    const poll = () => {
      if (cancelled) return;
      const node = contentRef.current ?? (document.querySelector('[data-slot="sheet-content"]') as HTMLElement | null);
      if (node) {
        checkNode(node);
      } else {
        rafId = requestAnimationFrame(poll) as unknown as number;
        return;
      }
      mo = new MutationObserver((mutants) => {
        for (const m of mutants) {
          const t = m.target as HTMLElement;
          if (m.type === "attributes" && t.getAttribute?.("data-slot") === "sheet-content") {
            checkNode(t);
          }
          if (m.type === "childList") {
            for (const n of Array.from(m.addedNodes)) {
              const el = n as HTMLElement;
              if (el?.getAttribute?.("data-slot") === "sheet-content") checkNode(el);
              const inner = el?.querySelector?.('[data-slot="sheet-content"]') as HTMLElement | null;
              if (inner) checkNode(inner);
            }
          }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state"] });
    };
    poll();
    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      window.clearTimeout(slideTimer.current);
      mo?.disconnect();
      dismissCancelRef.current?.();
      dismissCancelRef.current = null;
    };
  }, [reduceMotion]);

  React.useEffect(
    () =>
      scrim.on("change", (v) => {
        const el = findScrim();
        if (el) el.style.opacity = v >= 1 ? "" : v.toFixed(3);
      }),
    // Runs once per mount — deps are refs + stable motion values.
    [],
  );

  // Release velocity from ~100-140ms of recent pointer samples (px/s, +down).
  // Time-based, not frame-based — pointermove can fire at 120-240Hz, where a
  // fixed sample count spans too little time and produces noisy velocities.
  const releaseVelocity = () => {
    const g = gesture.current;
    if (!g || g.samples.length === 0) return 0;
    const last = g.samples[g.samples.length - 1];
    const ref = g.samples.find((s) => last.t - s.t > 100) ?? g.samples[0];
    const dt = last.t - ref.t;
    return dt > 0 ? ((last.y - ref.y) / dt) * 1000 : 0;
  };

  const endGesture = (e: React.PointerEvent) => {
    const g = gesture.current;
    // Read the velocity BEFORE clearing the gesture: releaseVelocity() reads
    // gesture.current, so computing it after the reset always returned 0 and
    // the velocity half of the dismiss rule never fired. A fast flick only
    // dismissed if it had also travelled past the distance threshold, which is
    // why a short hard flick felt stuck.
    const velocity = releaseVelocity();
    gesture.current = null;
    if (!g) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    const offset = g.current;
    const el = contentRef.current;
    const overlay = findScrim();
    // Sync motion values for the restore guard (stale check uses y.get()).
    const progress = g.height > 0 ? Math.max(0, Math.min(offset / g.height, 1)) : 0;
    y.jump(offset);
    scrim.jump(1 - progress * 0.7);
    // Judge the resting point, not the release point: a drag that is heading
    // for dismissal should not snap back just because it had not arrived yet.
    const rest = offset + velocity * SHEET_PROJECTION_S;
    const committed = rest > SHEET_DISMISS_DISTANCE || velocity > SHEET_DISMISS_VELOCITY;
    if (committed) {
      haptic("light");
      dismissLock.current = true;
      // vaul/21st.dev use a single 0.22-0.3s cubic-bezier(.32,.72,0,1)
      // for both directions — no spring mass, so small drags don't feel
      // heavy. Dismiss keeps the dragged overlay opacity and lets Radix
      // exit fade take over; we just slide the sheet out.
      if (el) {
        el.style.transition = "transform 0.22s cubic-bezier(0.32, 0.72, 0, 1)";
        el.style.transform = `translateY(${g.height}px)`;
        y.set(g.height);
      }
      let cancelled = false;
      dismissCancelRef.current = () => {
        cancelled = true;
        if (el) el.style.transition = "";
      };
      const done = () => {
        dismissCancelRef.current = null;
        if (!cancelled) onCloseRef.current();
      };
      if (el) el.addEventListener("transitionend", done, { once: true });
      else done();
      // Fallback if transitionend never fires (e.g. display:none)
      setTimeout(done, 260);
    } else if (reduceMotion) {
      if (el) {
        el.style.transition = "none";
        el.style.transform = "";
      }
      y.set(0);
      scrim.set(1);
      if (overlay) {
        overlay.style.transition = "none";
        overlay.style.opacity = "";
      }
    } else {
      // Fluid return — same curve as vaul, short enough that a 10px
      // nudge snaps back instantly instead of lingering.
      if (el) {
        el.style.transition = "transform 0.22s cubic-bezier(0.32, 0.72, 0, 1)";
        el.style.transform = "translateY(0px)";
        y.set(0);
      }
      if (overlay) {
        overlay.style.transition = "opacity 0.22s cubic-bezier(0.32, 0.72, 0, 1)";
        overlay.style.opacity = "";
      }
      scrim.set(1);
      const clearTransition = () => {
        if (el) {
          el.style.transition = "";
          // At rest, drop the identity transform entirely — a lingering
          // translateY(0px) keeps the sheet composited (floating iPad
          // keyboard inside editors).
          if (y.get() === 0) el.style.transform = "";
        }
        if (overlay) overlay.style.transition = "";
      };
      if (el) el.addEventListener("transitionend", clearTransition, { once: true });
      setTimeout(clearTransition, 260);
    }
  };

  return (
    <SheetPortal>
      <SheetOverlay />
      <MotionSheetContent
        ref={contentRef}
        data-slot="sheet-content"
        // No permanent will-change: a permanently promoted layer around an
        // editor makes iPadOS float the keyboard instead of docking it.
        // Motion promotes the layer while the drag/spring actually runs.
        style={{ y }}
        className={cn(SWIPEABLE_SHEET_CLASSES, className)}
        onCloseAutoFocus={handleCloseAutoFocus}
        {...props}
        aria-modal="true"
      >
        <div
          aria-hidden
          onPointerDown={(e) => {
            if (dismissLock.current) return; // the sheet is already leaving
            e.currentTarget.setPointerCapture(e.pointerId);
            y.stop(); // a settling spring must never fight the finger
            // Kill any in-flight CSS transition so the next pointermove lands 1:1.
            if (contentRef.current) contentRef.current.style.transition = "none";
            const _overlay = findScrim();
            if (_overlay) _overlay.style.transition = "none";
            // "Catch" the sheet mid-enter: a running CSS animation claims
            // transform and would eat the drag. Read its LIVE translateY and
            // seed the gesture from there instead of finish()ing (which
            // teleports the sheet to rest under the finger).
            let seed = y.get();
            const anims = contentRef.current?.getAnimations() ?? [];
            if (anims.length) {
              try {
                const m42 = new DOMMatrix(getComputedStyle(contentRef.current!).transform).m42;
                if (Number.isFinite(m42)) seed = Math.max(0, m42);
              } catch {
                // transform "none" or unsupported matrix — seed stays at y
              }
              anims.forEach((a) => a.finish());
              y.jump(seed);
              applyY(seed);
            }
            gesture.current = {
              startY: e.clientY,
              startOffset: seed,
              current: seed,
              height: contentRef.current?.offsetHeight ?? 0,
              samples: [{ t: e.timeStamp, y: seed }],
            };
            haptic("selection");
          }}
          onPointerMove={(e) => {
            const g = gesture.current;
            if (!g) return;
            const raw = g.startOffset + e.clientY - g.startY;
            // Upward travel meets resistance (⅓ rubber-band) instead of a
            // dead stop — release springs the overshoot back to rest.
            const next = raw < 0 ? raw / 3 : raw;
            g.current = next;
            // 1:1 direct DOM write — no framer batch, no next-frame lag.
            // `y` is left untouched until release so its style prop doesn't
            // fight the direct transform mid-gesture (vaul does the same:
            // `transition: none` + direct `translate3d` during drag).
            applyY(next);
            const progress = g.height > 0 ? Math.max(0, Math.min(next / g.height, 1)) : 0;
            const overlay = findScrim();
            if (overlay) overlay.style.opacity = (1 - progress * 0.7).toFixed(3);
            g.samples.push({ t: e.timeStamp, y: next });
            if (g.samples.length > 14) g.samples.shift();
          }}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          className="flex h-11 w-full shrink-0 touch-none cursor-grab items-center justify-center select-none active:cursor-grabbing"
        >
          <div className="h-1.5 w-12 rounded-full bg-muted-foreground/40" />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4">{children}</div>
        <SheetPrimitive.Close className="ring-offset-background focus-visible:ring-ring data-[state=open]:bg-secondary absolute top-1.5 end-1.5 flex size-9 items-center justify-center rounded-xs opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
          <XIcon className="size-4" />
          <span className="sr-only">{t("common.close")}</span>
        </SheetPrimitive.Close>
      </MotionSheetContent>
    </SheetPortal>
  );
}

/* ─── SwipeableSideSheetContent ───────────────────────────────────────
 * Whole-shell side sheet (left/right) with the swipe-back dismiss: the
 * ENTIRE panel — border, shadow, close button and content — follows the
 * finger. Replaces a wrapper that dragged only the inner content out of a
 * parked shell, which read as broken (the shell, its shadow and its close
 * button stayed put while the body slid away).
 *
 * The gesture is hand-rolled pointer tracking (like SwipeableSheetContent
 * above), NOT framer's drag + useSwipeBackDismiss: that hook pins
 * dragConstraints to {0,0} with dragElastic 0.7, so the surface tracked
 * the finger at a constant 0.7× over the whole travel, and its
 * dragSnapToOrigin raced the exit on release — a flicked sheet visibly
 * snapped back to x=0, sat there a few frames, then faded out instead of
 * leaving in the direction it was thrown. Here the surface tracks 1:1
 * through its whole travel and only rubber-bands past its two bounds
 * (pushed into the screen past rest, or dragged past fully-off), the
 * release hands its velocity to the spring that either settles it home
 * or flies it out along the drag direction, and onClose fires only once
 * the surface is actually off-screen — so the fly-out stays grabbable:
 * catching it mid-exit cancels the close and the sheet follows the
 * finger again from wherever it was caught (apple-design §2, §3, §5, §9).
 * A programmatic close (button / overlay / Esc) is the one exit that
 * cannot be caught, because Radix already considers the dialog closed;
 * reopening inside it still returns from the live on-screen position.
 * Enter and exit share one path and one edge — in RTL that edge is the
 * left, matching the drag-left-to-dismiss direction.
 *
 * Mirrors the side recipes in @/components/ui/sheet — keep in sync. Two
 * deliberate deviations, same as SwipeableSheetContent: `transition` is
 * dropped (Tailwind's transition-property includes `transform`, which
 * would lag the per-frame drag writes behind the finger) and
 * `fill-mode-both` is scoped to the closed state (a forwards-filling
 * ENTER animation keeps claiming `transform` while open and would mask
 * the drag offset).
 *
 * Usage instead of <SheetContent side="right">:
 *   <SwipeableSideSheetContent side="right" onClose={() => setOpen(false)} rtl={rtl}>
 *     ...sheet body...
 *   </SwipeableSideSheetContent>
 * (Render inside <Sheet open onOpenChange> like any sheet content.)
 */

const MotionSideSheetContent = Motion.create(
  SheetPrimitive.Content as React.ForwardRefExoticComponent<
    SheetContentProps & React.RefAttributes<HTMLDivElement>
  >,
);

function swipeableSideSheetClasses(side: "left" | "right"): string {
  return cn(
    "bg-card fixed z-50 flex flex-col shadow-e3",
    // The travel is a JS-driven animation on the x motion value, not a
    // keyframe. A keyframe restarts when it is interrupted, so a sheet
    // reopened mid-exit jumped back to the edge and slid in again from
    // there. Radix keeps the element mounted only while a CSS *animation*
    // runs, so this no-op keyframe holds it for as long as the exit takes;
    // its duration must stay >= the programmatic exit's (MOTION_TRANSITION
    // .base, 220ms), or the sheet pops mid-slide. (A gesture exit calls
    // onClose only once off-screen, so for that path the hold is just
    // unmount latency — keep it as short as the programmatic exit allows.)
    "data-[state=closed]:[animation:osler-sheet-hold_240ms_linear_both]",
    side === "right"
      ? "inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm"
      : "inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
  );
}

/** Dismiss commits past this drag distance (px) or exit-ward velocity (px/s) — the useSwipeBackDismiss defaults, now measured 1:1 instead of through its 0.7 elastic. */
const SIDE_DISMISS_DISTANCE = 80;
const SIDE_DISMISS_VELOCITY = 550;
/** Minimum exit-ward travel before any commit, so touch jitter can never dismiss. */
const SIDE_MIN_OFFSET = 24;
/**
 * Projection horizon, in seconds (same rule as the bottom sheet): the drag
 * is judged where the surface would come to rest under its release
 * velocity, not where the finger left the glass.
 */
const SIDE_PROJECTION_S = 0.15;
/** Horizontal travel before the gesture locks to the sheet; vertical travel past this first means the user is scrolling the body. */
const SIDE_DRAG_LOCK_PX = 10;

/** Apple's rubber-band: resistance grows the further past the bound the finger goes, instead of a constant damping factor over the whole drag. */
function rubberBand(overshoot: number, dimension: number): number {
  const constant = 0.55;
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

interface SwipeableSideSheetContentProps extends SheetContentProps {
  side?: "left" | "right";
  /** Called when the user drags or flicks far enough to close the sheet. */
  onClose: () => void;
  rtl?: boolean;
  /**
   * Increment to say "open this again" while it may already be open. A tap
   * on the row behind a flying-out sheet dismisses and reopens in the same
   * gesture, so the open state never net-changes and nothing else tells
   * the surface to cancel its exit - without the signal the tap was
   * swallowed and the sheet closed anyway.
   */
  reopenSignal?: number;
}

type SideSheetGesture = {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  /** x on screen when the finger landed — a sheet caught mid-flight drags from there, never from rest. */
  startOffset: number;
  locked: boolean;
  /** The gesture turned out to be a vertical scroll; stop tracking it. */
  dead: boolean;
  width: number;
  samples: { t: number; x: number }[];
};

export function SwipeableSideSheetContent({
  side = "right",
  onClose,
  rtl = false,
  reopenSignal,
  className,
  children,
  onCloseAutoFocus,
  ...props
}: SwipeableSideSheetContentProps) {
  const { t } = useI18n();
  const handleCloseAutoFocus = useReturnFocusHandler(onCloseAutoFocus);
  // Standalone animate() on the motion value bypasses MotionConfig's
  // skipAnimations, so the in-app animations toggle is folded in here
  // alongside the OS preference: either one makes enter/exit instant.
  const animationsEnabled = useAnimationsEnabled();
  const reduceMotion = useReducedMotion() || !animationsEnabled;
  const sheetRef = React.useRef<HTMLDivElement>(null);
  // Direct motion value in px, written 1:1 from pointermove. Framer's
  // animate() takes over only on release (settle / fly-out), on enter, and
  // on a programmatic close — always from the presentation value.
  const x = useMotionValue(0);
  // The sheet's own open state, mirrored out of Radix so the surface can run
  // its exit — Radix would otherwise unmount it the moment it closes.
  const [isOpen, setIsOpen] = React.useState(true);
  const isOpenRef = React.useRef(isOpen);
  isOpenRef.current = isOpen;
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  // Exit direction: toward the inline-end edge. RTL mirrors it — the sheet
  // is dragged left to dismiss and leaves to the left, even though the
  // shell is anchored right.
  const sign = rtl ? -1 : side === "right" ? 1 : -1;
  const gesture = React.useRef<SideSheetGesture | null>(null);
  // Pending gesture fly-out. Cancelling it (the user caught the sheet)
  // must also cancel its onClose, or the sheet would close under the finger.
  const exitRef = React.useRef<{ cancel: () => void } | null>(null);
  // A gesture fly-out is still "open" in Radix until it crosses the edge,
  // so without this the scrim stays a wall for the whole flight: a tap on
  // the row behind it - the reopen the user just asked for - landed on the
  // overlay and was swallowed, and the sheet closed anyway. While flying
  // out the scrim lets taps through like a closed sheet's does; the tap
  // dismisses (already dismissing) and then acts on what it hit, so a row
  // tap reopens from the live position instead of after a finished exit.
  const [exiting, setExiting] = React.useState(false);
  const exitingRef = React.useRef(exiting);
  exitingRef.current = exiting;
  // An outside tap during the flight stops it and suppresses Radix's
  // dismiss (below); if that tap's click does not reopen, this resumes
  // the exit so the sheet does not hang mid-screen, tap-through forever.
  const resumeExitTimer = React.useRef<number | null>(null);
  // Radix defers onPointerDownOutside to the click, by which time a
  // reopen tap has already rendered and cleared exiting - the deferred
  // dismiss then closed the reopened sheet. A reopen signal suppresses
  // that one deferred dismiss.
  const suppressDismissUntil = React.useRef(0);
  const cancelExit = (keepScrimThrough = false) => {
    exitRef.current?.cancel();
    exitRef.current = null;
    if (resumeExitTimer.current !== null) {
      window.clearTimeout(resumeExitTimer.current);
      resumeExitTimer.current = null;
    }
    if (!keepScrimThrough) setExiting(false);
  };
  // Radix's modal layer also locks the body (pointer-events: none) while
  // open, which would keep the row behind an exiting sheet unreachable
  // even with the scrim letting taps through. Release the lock for the
  // flight; Radix restores its own value when the close lands, and a
  // cancelled exit (caught, or reopened) re-locks while still open.
  React.useEffect(() => {
    if (!exiting) return;
    document.body.style.pointerEvents = "auto";
    return () => {
      if (isOpenRef.current) document.body.style.pointerEvents = "none";
    };
  }, [exiting]);
  // The scrim tracks the gesture only — enter and programmatic exit keep
  // the overlay's own CSS fade, and an inline opacity left over from a
  // drag would fight it.
  const scrimActive = React.useRef(false);
  const scrimElRef = React.useRef<HTMLElement | null>(null);
  const suppressClickUntil = React.useRef(0);

  // The overlay is rendered immediately before the content in the portal.
  const findScrim = (): HTMLElement | null => {
    if (scrimElRef.current?.isConnected) return scrimElRef.current;
    const sib = sheetRef.current?.previousElementSibling as HTMLElement | null;
    if (sib?.dataset.slot === "sheet-overlay") scrimElRef.current = sib;
    return scrimElRef.current;
  };

  const clearScrim = () => {
    scrimActive.current = false;
    const overlay = findScrim();
    if (overlay) overlay.style.opacity = "";
  };

  React.useEffect(() => {
    const node = sheetRef.current;
    if (!node) return;
    const sync = () => setIsOpen(node.getAttribute("data-state") !== "closed");
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(node, { attributes: true, attributeFilter: ["data-state"] });
    return () => mo.disconnect();
  }, []);

  // Scrim opacity rides the drag (1 → 0.3 at full travel) — the iOS cue
  // that the page behind is "letting go", in lockstep both ways.
  React.useEffect(
    () =>
      x.on("change", (v) => {
        if (!scrimActive.current) return;
        const width = sheetRef.current?.offsetWidth ?? 0;
        if (!width) return;
        const progress = Math.max(0, Math.min((v * sign) / width, 1));
        const overlay = findScrim();
        if (overlay) overlay.style.opacity = progress <= 0 ? "" : (1 - progress * 0.7).toFixed(3);
      }),
    // findScrim reads refs only; sign re-subscribes on a language flip.
    [x, sign],
  );

  // Unmount must not leave a fly-out timer behind to close a reopened sheet.
  React.useEffect(
    () => () => {
      exitRef.current?.cancel();
      exitRef.current = null;
      if (resumeExitTimer.current !== null) window.clearTimeout(resumeExitTimer.current);
    },
    [],
  );

  // Enter / reopen / programmatic exit, driven off Radix's data-state.
  // Layout phase so the first mount can park the surface off-screen before
  // paint and slide it in, instead of flashing at rest for one frame.
  const firstRun = React.useRef(true);
  const prevOpen = React.useRef(isOpen);
  React.useLayoutEffect(() => {
    const node = sheetRef.current;
    if (!node) return;
    const width = node.offsetWidth;
    const wasOpen = prevOpen.current;
    prevOpen.current = isOpen;
    if (firstRun.current) {
      firstRun.current = false;
      // Mounted already closed (a reopen race): park off-screen and let
      // the data-state sync settle isOpen, instead of sliding in first.
      if (node.getAttribute("data-state") === "closed") {
        prevOpen.current = false;
        x.jump(sign * width);
        return;
      }
      if (isOpen && !reduceMotion && width) x.jump(sign * width);
    }
    // A locked drag owns x; a language flip mid-drag must not yank it home.
    if (gesture.current?.locked) return;
    if (isOpen) {
      // Reopened inside a programmatic exit: return along the path it left
      // on, carrying the exit's velocity through the reversal instead of
      // hitting a brick wall. A fresh enter has no velocity and keeps the
      // slow tween it always had.
      if (!wasOpen) {
        cancelExit();
        // A reused overlay may still carry the drag's inline opacity;
        // the fade-in must land on the stylesheet's resting scrim.
        clearScrim();
      }
      if (reduceMotion) {
        x.jump(0);
        return;
      }
      const velocity = x.getVelocity();
      animate(
        x,
        0,
        Math.abs(velocity) > 50
          ? { ...MOTION_SPRING.push, velocity }
          : MOTION_TRANSITION.slow,
      );
      return;
    }
    // Programmatic close. A gesture exit has already flown the surface
    // off-screen before onClose, so this lands as a no-op there; a close
    // from rest (or mid-drag via Esc) slides out from the live position.
    gesture.current = null;
    // Stop driving the scrim but leave its inline opacity where the drag
    // left it: the overlay's CSS fade-out starts from that value instead
    // of flashing back to full dim first.
    scrimActive.current = false;
    if (reduceMotion || !width) {
      x.jump(sign * width);
      return;
    }
    animate(x, sign * width, MOTION_TRANSITION.base);
  }, [isOpen, reduceMotion, sign, x]);

  // Release velocity from ~100-140ms of recent pointer samples (px/s,
  // signed x). A finger that paused before lifting has no release velocity,
  // however fast it was moving before the pause.
  const releaseVelocity = (g: SideSheetGesture, endTimeStamp: number) => {
    const last = g.samples[g.samples.length - 1];
    // Sample times are the pointer events' own timeStamps, not handler
    // times: on a busy main thread the handler runs late, and measuring
    // from then stretches a fast flick into a slow drag (and the 80ms
    // pause guard below fired on handler delay alone, zeroing the
    // velocity of a flick that never paused). The event knows when the
    // finger actually moved; performance.now() in the handler does not.
    if (!last || endTimeStamp - last.t > 80) return 0;
    const ref = g.samples.find((s) => last.t - s.t > 100) ?? g.samples[0];
    const dt = last.t - ref.t;
    return dt > 0 ? ((last.x - ref.x) / dt) * 1000 : 0;
  };

  const settleHome = (velocity: number) => {
    if (reduceMotion) {
      x.jump(0);
      clearScrim();
      return;
    }
    animate(x, 0, { ...MOTION_SPRING.push, velocity, onComplete: clearScrim });
  };

  // A reopen asked for mid-fly-out returns from the live position,
  // carrying the exit velocity through the reversal like a caught sheet.
  const seenReopenSignal = React.useRef(reopenSignal);
  const reopenSignalRef = React.useRef(reopenSignal);
  reopenSignalRef.current = reopenSignal;
  // Layout phase: the flight crosses the edge ~100ms after release, and a
  // passive effect could run after finish() had already closed the sheet
  // under a reopen tap that landed in time.
  React.useLayoutEffect(() => {
    if (seenReopenSignal.current === reopenSignal) return;
    seenReopenSignal.current = reopenSignal;
    // Clear the tap-through scrim even when the flight was already
    // stopped at pointerdown: exiting stuck true left the reopened
    // sheet's scrim and body lock released for good. cancelExit also
    // drops the resume-exit timer that tap scheduled, and settling home
    // is owed either way - a flight stopped at pointerdown left the
    // surface hanging at its live position.
    suppressDismissUntil.current = performance.now() + 500;
    cancelExit();
    settleHome(x.getVelocity());
    // cancelExit/settleHome read refs and stable setters only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reopenSignal]);

  // Fly out along the drag direction with the release velocity handed to
  // the spring, and only then tell the parent to close — the seam between
  // finger and animation disappears, and until onClose fires the sheet is
  // still open in Radix, so a re-grab can catch it (see onPointerDown).
  const flyOut = (velocity: number, width: number) => {
    if (reduceMotion || !width || x.get() * sign >= width - 1) {
      x.jump(sign * width);
      scrimActive.current = false;
      onCloseRef.current();
      return;
    }
    let done = false;
    setExiting(true);
    const signalAtStart = reopenSignalRef.current;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      exitRef.current = null;
      // A reopen tap that landed during the flight wins over the close:
      // its click and this finish race, and when finish processed after
      // the click's reopen it closed the sheet the user had just
      // reopened, after it had already settled home. The check runs a
      // frame later because the click's state update may not have
      // rendered (and updated the signal ref) when finish fires.
      const reopened = () => reopenSignalRef.current !== signalAtStart;
      if (reopened()) {
        setExiting(false);
        settleHome(x.getVelocity());
        return;
      }
      requestAnimationFrame(() => {
        if (reopened()) {
          setExiting(false);
          settleHome(x.getVelocity());
          return;
        }
        // exiting stays true through the close: Radix keeps the overlay
        // mounted for the hold animation after onClose, and clearing it
        // here put the scrim and body lock back for that window - a
        // reopen tap landing then hit the overlay and was swallowed,
        // however early it was aimed. The reopen paths clear it.
        onCloseRef.current();
      });
    };
    // Aim past the edge, not at it: a spring targeted exactly at the edge
    // decelerates into it and takes ~450ms to cover the last pixels,
    // while a thrown sheet should still be moving when it leaves. With
    // the overshoot target the surface crosses the edge mid-flight
    // (~115ms from a typical flick release) and finish() fires there.
    const controls = animate(x, sign * (width + Math.max(120, width * 0.35)), {
      ...MOTION_SPRING.push,
      velocity,
      onUpdate: (v) => {
        if (v * sign >= width - 1) finish();
      },
      onComplete: finish,
    });
    // Fallback if the spring somehow never crosses (interrupted frame
    // loop, backgrounded tab): by now it is within a pixel of the edge.
    const timer = window.setTimeout(finish, 450);
    exitRef.current = {
      cancel: () => {
        done = true;
        window.clearTimeout(timer);
        controls.stop();
      },
    };
  };

  const endGesture = (e: React.PointerEvent, allowCommit: boolean) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.pointerId) return;
    gesture.current = null;
    if (sheetRef.current) sheetRef.current.style.userSelect = "";
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    if (!g.locked) {
      // A tap or a scroll. If the finger had caught the sheet mid-flight
      // (enter, settle, or fly-out) and let go without dragging, the catch
      // wins: it settles home instead of resuming its exit.
      if (isOpenRef.current && x.get() !== 0) settleHome(0);
      return;
    }
    // The drag already acted; the click it ends with must not also press
    // whatever row or button the finger started on.
    suppressClickUntil.current = performance.now() + 350;
    const velocity = allowCommit ? releaseVelocity(g, e.timeStamp) : 0;
    const travelled = x.get() * sign;
    const exitVelocity = velocity * sign;
    // Judge the resting point, not the release point: a drag heading for
    // dismissal should not snap back just because it had not arrived yet.
    const rest = travelled + exitVelocity * SIDE_PROJECTION_S;
    const committed =
      allowCommit &&
      travelled > SIDE_MIN_OFFSET &&
      (rest > SIDE_DISMISS_DISTANCE || exitVelocity > SIDE_DISMISS_VELOCITY);
    if (committed) {
      haptic("selection");
      flyOut(velocity, g.width);
    } else {
      settleHome(velocity);
    }
  };

  return (
    <SheetPortal>
      {/* Inline, not the pointer-events-none utility: that utility's CSS
          lives in whichever route chunk first used it, and on this route
          it was not loaded - the class was on the element and the scrim
          still caught the tap. */}
      <SheetOverlay style={exiting ? { pointerEvents: "none" } : undefined} />
      <MotionSideSheetContent
        {...props}
        onCloseAutoFocus={handleCloseAutoFocus}
        ref={sheetRef}
        data-slot="sheet-content"
        aria-modal="true"
        data-side={side}
        // While flying out, an outside tap acts on what it hit (the scrim
        // and body lock are released above); the handlers below keep that
        // tap from losing the race against the flight itself.
        onPointerDownOutside={(e) => {
          if (!exiting && performance.now() < suppressDismissUntil.current) {
            e.preventDefault();
          }
          if (exiting) {
            // Stop the flight synchronously, before the tap's click: the
            // spring crosses the edge ~100ms after release, and a reopen
            // signal processed after finish() lost to its onClose. The
            // scrim stays tap-through until the click, or it would
            // swallow it. Radix's own dismiss is suppressed: it raced the
            // click's reopen and closed the sheet again after it had
            // settled home. If the click does not reopen (the tap hit
            // empty page), the exit resumes on the timer.
            e.preventDefault();
            cancelExit(true);
            resumeExitTimer.current = window.setTimeout(() => {
              resumeExitTimer.current = null;
              // Radix defers this handler to the click, so it can run
              // after the reopen signal already settled the sheet and
              // cleared exiting; resuming then would close a sheet the
              // user just reopened. Only a still-exiting sheet resumes.
              if (isOpenRef.current && exitingRef.current) {
                flyOut(0, sheetRef.current?.offsetWidth ?? 0);
              }
            }, 400);
          }
          props.onPointerDownOutside?.(e);
        }}
        onFocusOutside={(e) => {
          // Always suppressed: this is a modal sheet, so focus leaving
          // is the trap's business, not a dismiss. A reopen tap focuses
          // the row behind the sheet; that focus event can be delivered
          // after the reopen settled, and Radix's dismiss then closed
          // the sheet the user had just reopened.
          e.preventDefault();
          props.onFocusOutside?.(e);
        }}
        // No permanent will-change: a permanently promoted layer around an
        // editor makes iPadOS float the keyboard instead of docking it.
        // Motion promotes the layer while the drag/spring actually runs.
        // pan-y: the body keeps native vertical scrolling; horizontal
        // travel is delivered to the pointer handlers below.
        style={{ x, touchAction: "pan-y" }}
        className={cn(swipeableSideSheetClasses(side), className)}
        onPointerDown={(e) => {
          if (e.pointerType === "mouse" && e.button !== 0) return;
          // Closed (or leaving programmatically): Radix has already let
          // go, so there is nothing to catch. A gesture fly-out is still
          // open here, which is what makes it catchable.
          if (!isOpenRef.current || gesture.current) return;
          // Catch the surface wherever it is — mid-enter, mid-settle, or
          // mid-fly-out — and cancel any pending close. The drag seeds
          // from the live x, so there is no jump under the finger.
          cancelExit();
          x.stop();
          const startOffset = x.get();
          gesture.current = {
            pointerId: e.pointerId,
            startClientX: e.clientX,
            startClientY: e.clientY,
            startOffset,
            locked: false,
            dead: false,
            width: sheetRef.current?.offsetWidth ?? 0,
            samples: [{ t: e.timeStamp, x: startOffset }],
          };
        }}
        onPointerMove={(e) => {
          const g = gesture.current;
          if (!g || e.pointerId !== g.pointerId || g.dead) return;
          const dx = e.clientX - g.startClientX;
          const dy = e.clientY - g.startClientY;
          if (!g.locked) {
            // Direction lock with hysteresis: whichever axis clearly wins
            // first owns the gesture. Vertical means the body scrolls.
            if (Math.abs(dy) > SIDE_DRAG_LOCK_PX && Math.abs(dy) >= Math.abs(dx)) {
              g.dead = true;
              return;
            }
            if (Math.abs(dx) <= SIDE_DRAG_LOCK_PX || Math.abs(dx) <= Math.abs(dy)) return;
            g.locked = true;
            scrimActive.current = true;
            // Rebase past the lock distance so the surface starts moving
            // from where it sits instead of jumping by the hysteresis.
            g.startClientX += Math.sign(dx) * SIDE_DRAG_LOCK_PX;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {}
            if (sheetRef.current) sheetRef.current.style.userSelect = "none";
            // Velocity samples start at the lock, so time spent deciding
            // (or holding still before the drag) cannot dilute the flick.
            g.samples = [{ t: e.timeStamp, x: x.get() }];
            haptic("selection");
          }
          const raw = g.startOffset + (e.clientX - g.startClientX);
          const travelled = raw * sign;
          // 1:1 through the whole travel; rubber-band only past the two
          // bounds — pushed into the screen past rest, or past fully-off.
          const shownTravelled =
            travelled < 0
              ? -rubberBand(-travelled, g.width)
              : g.width > 0 && travelled > g.width
                ? g.width + rubberBand(travelled - g.width, g.width)
                : travelled;
          const shown = shownTravelled * sign;
          // Straight to the DOM inside the pointer event so the paint
          // lands in this frame; the motion value jumps along so release
          // physics and the scrim read the same position.
          if (sheetRef.current) sheetRef.current.style.transform = `translateX(${shown}px)`;
          x.jump(shown);
          g.samples.push({ t: e.timeStamp, x: shown });
          if (g.samples.length > 14) g.samples.shift();
        }}
        onPointerUp={(e) => endGesture(e, true)}
        onPointerCancel={(e) => endGesture(e, false)}
        onClickCapture={(e) => {
          if (performance.now() < suppressClickUntil.current) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        {children}
        <SheetPrimitive.Close className="osler-sheet-close ring-offset-background focus-visible:ring-ring data-[state=open]:bg-secondary absolute top-1.5 end-1.5 flex size-9 items-center justify-center rounded-xs opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
          <XIcon className="size-4" />
          <span className="sr-only">{t("common.close")}</span>
        </SheetPrimitive.Close>
      </MotionSideSheetContent>
    </SheetPortal>
  );
}
