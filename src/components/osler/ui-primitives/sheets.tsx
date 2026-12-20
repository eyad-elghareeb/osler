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
import { m as Motion, useMotionValue, useReducedMotion } from "framer-motion";
import { MOTION_EASE } from "@/lib/osler/motion";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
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

export function SwipeableSheetContent({ onClose, className, children, ...props }: SwipeableSheetContentProps) {
  const { t } = useI18n();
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
        {...props}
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
              samples: [{ t: performance.now(), y: seed }],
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
            g.samples.push({ t: performance.now(), y: next });
            if (g.samples.length > 14) g.samples.shift();
          }}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          className="flex h-11 w-full shrink-0 touch-none cursor-grab items-center justify-center select-none active:cursor-grabbing"
        >
          <div className="h-1.5 w-12 rounded-full bg-muted-foreground/40" />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4">{children}</div>
        <SheetPrimitive.Close className="ring-offset-background focus-visible:ring-ring data-[state=open]:bg-secondary absolute top-4 end-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
          <XIcon className="size-4" />
          <span className="sr-only">{t("common.close")}</span>
        </SheetPrimitive.Close>
      </MotionSheetContent>
    </SheetPortal>
  );
}

/* ─── SwipeableSideSheetContent ───────────────────────────────────────
 * Whole-shell side sheet (left/right) with the AI-assistant swipe: the
 * ENTIRE panel — border, shadow, close button and content — follows the
 * finger. Replaces a wrapper that dragged only the inner content out of a
 * parked shell, which read as broken (the shell, its shadow and its close
 * button stayed put while the body slid away).
 *
 * Mirrors the side recipes in @/components/ui/sheet — keep in sync. Two
 * deliberate deviations, same as SwipeableSheetContent: `transition` is
 * dropped (Tailwind's transition-property includes `transform`, which
 * would lag framer's per-frame drag updates behind the finger) and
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
    // Same treatment as the bottom sheet, on the x axis: the travel is a framer
    // animation driven from the sheet's own data-state, not a keyframe. A
    // keyframe restarts when it is interrupted, so a sheet reopened mid-exit
    // jumped back to the edge and slid in again from there. Radix keeps the
    // element mounted only while a CSS *animation* runs, so this no-op keyframe
    // holds it for as long as the exit takes; its duration must stay >= the
    // exit transition's, or the sheet pops mid-slide.
    "data-[state=closed]:[animation:osler-sheet-hold_280ms_linear_both]",
    side === "right"
      ? "inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm"
      : "inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
  );
}

interface SwipeableSideSheetContentProps extends SheetContentProps {
  side?: "left" | "right";
  /** Called when the user drags or flicks far enough to close the sheet. */
  onClose: () => void;
  rtl?: boolean;
}

export function SwipeableSideSheetContent({
  side = "right",
  onClose,
  rtl = false,
  className,
  children,
  ...props
}: SwipeableSideSheetContentProps) {
  const { t } = useI18n();
  const reduceMotion = useReducedMotion();
  const dismiss = useSwipeBackDismiss({
    onDismiss: onClose,
    direction: "horizontal",
    rtl,
  });
  // The sheet's own open state, mirrored out of Radix so the surface can run
  // its exit — Radix would otherwise unmount it the moment it closes.
  const sheetRef = React.useRef<HTMLDivElement>(null);
  const [isOpen, setIsOpen] = React.useState(true);
  React.useEffect(() => {
    const node = sheetRef.current;
    if (!node) return;
    const sync = () => setIsOpen(node.getAttribute("data-state") !== "closed");
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(node, { attributes: true, attributeFilter: ["data-state"] });
    return () => mo.disconnect();
  }, []);
  const offscreen = side === "right" ? "100%" : "-100%";
  const travel = reduceMotion ? 0 : isOpen ? 0.28 : 0.24;

  return (
    <SheetPortal>
      <SheetOverlay />
      <MotionSideSheetContent
        ref={sheetRef}
        data-slot="sheet-content"
        // A reopen mid-exit re-targets from wherever the surface is, because
        // framer animates from the presentation value, not from the target it
        // left from.
        initial={{ x: offscreen }}
        animate={{ x: isOpen ? "0%" : offscreen }}
        transition={{ duration: travel, ease: MOTION_EASE.standard }}
        className={cn(swipeableSideSheetClasses(side), className)}
        {...dismiss}
        {...props}
      >
        {children}
        <SheetPrimitive.Close className="ring-offset-background focus-visible:ring-ring data-[state=open]:bg-secondary absolute top-4 end-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
          <XIcon className="size-4" />
          <span className="sr-only">{t("common.close")}</span>
        </SheetPrimitive.Close>
      </MotionSideSheetContent>
    </SheetPortal>
  );
}
