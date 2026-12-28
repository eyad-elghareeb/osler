"use client";

import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import * as React from "react";
import { createPortal } from "react-dom";
import { m as Motion } from "framer-motion";
import { ArrowLeft, ArrowRight, Check, Lightbulb, MousePointerClick, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { ensureWalkthroughStrings, walkthroughStringsReady } from "@/lib/osler/i18n";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION, MOTION_SPRING, MOTION_DURATION } from "@/lib/osler/motion";
import { useReducedMotion } from "framer-motion";
import {
  getTourSteps,
  TOUR_META,
  type TourId,
  type WalkthroughStep,
} from "./walkthrough-steps";

// v2: the tour content was overhauled (settings-panel teaching, dialog
// chains, navigation buttons) — bumping the prefix replays each tour once
// for users who completed the old v1 tours.
const STORAGE_PREFIX = "osler-walkthrough-v2-";

export function isWalkthroughCompleted(tour: TourId): boolean {
  if (typeof window === "undefined") return true;
  try {
    return readLocal(`${STORAGE_PREFIX}${tour}`) === "1";
  } catch {
    return true;
  }
}

export function markWalkthroughCompleted(tour: TourId): void {
  if (typeof window === "undefined") return;
  try {
    writeLocal(`${STORAGE_PREFIX}${tour}`, "1");
  } catch {
    // Ignore storage errors in private browsing
  }
}

/**
 * Forget that a tour was completed, so it auto-opens again.
 *
 * Returns false when the flag could not be removed (Safari "Block All
 * Cookies" refuses localStorage). The caller's Replay button navigates to the
 * view expecting the tour to start there; without this it would walk the user
 * into a view that silently does nothing.
 */
export function clearWalkthroughCompleted(tour: TourId): boolean {
  if (typeof window === "undefined") return false;
  return removeLocal(`${STORAGE_PREFIX}${tour}`);
}

interface SpotlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
  found: boolean;
}

export interface SpotlightWalkthroughProps {
  tour: TourId;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStepChange?: (step: WalkthroughStep, index: number) => void;
  onAction?: (actionKey: string) => void;
  /** Fires only when the user advances past the LAST step (Done) — never
   *  on skip/backdrop/Escape. Used to chain tours (dashboard → qbank). */
  onFinish?: () => void;
}

export function SpotlightWalkthrough({
  tour,
  open,
  onOpenChange,
  onStepChange,
  onAction,
  onFinish,
}: SpotlightWalkthroughProps) {
  const { t, rtl, lang } = useI18n();
  // The tour is the only reader of the walkthrough.* strings, so it owns their
  // dictionary load (see ensureWalkthroughStrings). This component mounts long
  // before the tour is triggered, so the chunk is normally in place already;
  // until it is, the overlay renders nothing rather than a card full of keys.
  const [stringsReady, setStringsReady] = React.useState(() => walkthroughStringsReady(lang));
  React.useEffect(() => {
    if (walkthroughStringsReady(lang)) {
      setStringsReady(true);
      return;
    }
    let cancelled = false;
    setStringsReady(false);
    void ensureWalkthroughStrings(lang)
      .then(() => {
        if (!cancelled) setStringsReady(true);
      })
      .catch(() => {
        // Offline and the chunk is not cached: stay silent, the tour simply
        // does not open. The next mount retries (the loader clears its slot).
      });
    return () => {
      cancelled = true;
    };
  }, [lang]);
  const [mounted, setMounted] = React.useState(false);
  const [index, setIndex] = React.useState(0);
  // Bumping pulseKey replays the "tap me" bounce animation on the halo
  const [pulseKey, setPulseKey] = React.useState(0);
  const [spotlightRect, setSpotlightRect] = React.useState<SpotlightRect>({
    top: 0,
    left: 0,
    width: 0,
    height: 0,
    found: false,
  });
  // Measured coach-card height — drives above/below placement decisions.
  const [cardHeight, setCardHeight] = React.useState(170);
  const cardObsRef = React.useRef<ResizeObserver | null>(null);
  const attachCard = React.useCallback((el: HTMLDivElement | null) => {
    cardObsRef.current?.disconnect();
    cardObsRef.current = null;
    if (!el) return;
    setCardHeight(el.offsetHeight || 170);
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => setCardHeight(el.offsetHeight || 170));
    obs.observe(el);
    cardObsRef.current = obs;
  }, []);

  // Phone viewports drop desktop-only steps (sidebar chrome etc.) so the
  // tour never flashes a card for a target the form factor can't show.
  // Recomputed per open — a mid-tour rotation just keeps the current set.
  const steps = React.useMemo(
    () => getTourSteps(tour, { mobile: typeof window !== "undefined" && window.innerWidth < 768 }),
    [tour, open], // re-derive the step set each time the tour opens
  );
  const total = steps.length;
  const currentStep = steps[index] ?? steps[0];
  const isLast = index === total - 1;
  // Index of the last step auto-skipped via skipIfMissing — guards the
  // skip timer so each step skips at most once.
  const skippedRef = React.useRef(-1);

  // Viewport size as state, so rotation/resize re-lays-out the strips and
  // the card even when the target rect itself is unchanged (the rect
  // change-guard below would otherwise swallow the resize and leave stale
  // coverage). Exact-change guard: a scroll listener must never cause a
  // re-render per frame, and resizes that change nothing render nothing.
  const [viewport, setViewport] = React.useState(() =>
    typeof window !== "undefined" ? { w: window.innerWidth, h: window.innerHeight } : { w: 0, h: 0 },
  );

  React.useEffect(() => { setMounted(true); }, []);

  React.useEffect(() => {
    if (open) {
      setIndex(0);
      setPulseKey(0);
      skippedRef.current = -1;
    }
  }, [open]);

  React.useEffect(() => {
    if (!open || !currentStep) return;
    if (currentStep.onEnterTab && onAction) onAction(currentStep.onEnterTab);
    if (currentStep.onEnterAction && onAction) onAction(currentStep.onEnterAction);
    onStepChange?.(currentStep, index);
  }, [open, index]); // step-enter side effects deliberately key on index only

  // ── Target bounding box ──────────────────────────────────────────────────
  // Responsive duplicates (e.g. desktop + mobile footers both mounted with
  // one `display:none`) share one data-walkthrough key — pick the first
  // element with a non-zero rect so the spotlight lands on what's visible.
  const pickTarget = (selector: string): HTMLElement | null => {
    try {
      const all = Array.from(document.querySelectorAll<HTMLElement>(selector));
      return (
        all.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }) ?? null
      );
    } catch {
      return null;
    }
  };

  const reducedMotion = useReducedMotion();
  const autoScrolledRef = React.useRef<string | null>(null);
  React.useEffect(() => { autoScrolledRef.current = null; }, [currentStep?.id]);

  const updateTargetRect = React.useCallback(() => {
    if (!open || !currentStep) return;
    const el = currentStep.targetSelector ? pickTarget(currentStep.targetSelector) : null;
    if (el) {
      const r = el.getBoundingClientRect();
      const p = currentStep.highlightPadding ?? 8;
      const visible =
        r.top >= 0 && r.bottom <= window.innerHeight &&
        r.left >= 0 && r.right <= window.innerWidth;
      if (!visible && autoScrolledRef.current !== currentStep.id) {
        autoScrolledRef.current = currentStep.id;
        el.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
      }
      setSpotlightRect((prev) => {
        const next = { top: Math.max(0, r.top - p), left: Math.max(0, r.left - p), width: r.width + p * 2, height: r.height + p * 2, found: true };
        return prev.found === next.found && prev.top === next.top && prev.left === next.left && prev.width === next.width && prev.height === next.height ? prev : next;
      });
    } else {
      setSpotlightRect((prev) => prev.found ? { top: 0, left: 0, width: 0, height: 0, found: false } : prev);
    }
  }, [open, currentStep, reducedMotion]);

  React.useEffect(() => {
    if (!open) return;
    updateTargetRect();
    const t1 = setTimeout(updateTargetRect, 60);
    const t2 = setTimeout(updateTargetRect, 250);
    let raf = 0;
    const onUpdate = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; updateTargetRect(); });
    };
    const onViewport = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      setViewport((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    window.addEventListener("resize", onUpdate, { passive: true });
    window.addEventListener("resize", onViewport, { passive: true });
    window.addEventListener("scroll", onUpdate, { passive: true, capture: true });
    // Steps whose UI is mounted by an async action (dialog navigation,
    // panel open) have no scroll/resize event to announce their target —
    // poll until it shows up; the change-guard keeps this free when the
    // rect is stable.
    const poll = setInterval(updateTargetRect, 300);
    let obs: ResizeObserver | null = null;
    if (currentStep?.targetSelector) {
      try {
        const el = pickTarget(currentStep.targetSelector);
        if (el && typeof ResizeObserver !== "undefined") {
          obs = new ResizeObserver(onUpdate);
          obs.observe(el);
        }
      } catch { /* ignore */ }
    }
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearInterval(poll);
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("resize", onUpdate);
      window.removeEventListener("resize", onViewport);
      window.removeEventListener("scroll", onUpdate, { capture: true });
      obs?.disconnect();
    };
  }, [open, index, currentStep, updateTargetRect]);

  // ── Advance / back ───────────────────────────────────────────────────────
  const handleNext = React.useCallback(() => {
    if (isLast) {
      markWalkthroughCompleted(tour);
      haptic("success");
      onOpenChange(false);
      onFinish?.();
    } else {
      setIndex((i) => Math.min(total - 1, i + 1));
      haptic("selection");
    }
  }, [isLast, total, tour, onOpenChange, onFinish]);

  const handleBack = React.useCallback(() => {
    setIndex((i) => Math.max(0, i - 1));
    haptic("selection");
  }, []);

  const handleSkip = React.useCallback(() => {
    markWalkthroughCompleted(tour);
    haptic("light");
    onOpenChange(false);
  }, [tour, onOpenChange]);

  // ── Capture-phase click listener: detect taps inside spotlight rect ───────
  // The SVG dim is pointer-events:none, so the real button underneath is
  // naturally clickable. We listen at window capture phase to detect the click
  // and call handleNext() after letting it through to the real button.
  React.useEffect(() => {
    if (!open || !spotlightRect.found) return;
    const onCapture = (e: MouseEvent) => {
      // Card controls (Back/Next) live inside their own click handling —
      // never let a card press double-fire as a spotlight advance.
      if (e.target instanceof Element && e.target.closest("[data-walkthrough-card]")) return;
      const { clientX: x, clientY: y } = e;
      const { top, left, width, height } = spotlightRect;
      const inSpot = x >= left && x <= left + width && y >= top && y <= top + height;
      if (inSpot) requestAnimationFrame(handleNext);
    };
    window.addEventListener("click", onCapture, { capture: true });
    return () => window.removeEventListener("click", onCapture, { capture: true });
  }, [open, spotlightRect, handleNext]);

  // ── skipIfMissing: conditional targets (dialog sections, desktop-only
  // toggles) vanish gracefully — re-checked at two beats and a still-missing
  // target auto-advances (or finishes on last). Steps that fire an action
  // (tab switch, dialog navigation, article/deck open) get much slower beats
  // so the async content they trigger has time to mount before the step is
  // given up on. The checks clear as soon as the target appears.
  React.useEffect(() => {
    if (!open || !currentStep?.skipIfMissing || spotlightRect.found) return;
    if (skippedRef.current === index) return;
    const beats = currentStep.skipBeats ?? (currentStep.onEnterAction ? [4000, 10000] : [600, 1500]);
    const timers = beats.map((delay) =>
      setTimeout(() => {
        if (skippedRef.current === index) return;
        skippedRef.current = index;
        handleNext();
      }, delay),
    );
    return () => timers.forEach(clearTimeout);
  }, [open, index, currentStep, spotlightRect.found, handleNext]);

  // ── Keyboard: ←/→ step through the tour (flipped for RTL), Enter advances,
  // Escape skips. Buttons inside the card handle their own keys.
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { handleSkip(); return; }
      if (e.target instanceof Element && e.target.closest("[data-walkthrough-card]")) return;
      if (e.key === (rtl ? "ArrowLeft" : "ArrowRight") || e.key === "Enter") handleNext();
      else if (e.key === (rtl ? "ArrowRight" : "ArrowLeft")) handleBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, handleSkip, handleNext, handleBack, rtl]);

  // ── Card placement ───────────────────────────────────────────────────────
  const cardPosition = React.useMemo(() => {
    if (typeof window === "undefined") return { top: 0, left: 0, placement: "bottom" as const, cardWidth: 320 };
    const vw = viewport.w;
    const vh = viewport.h;
    const cardWidth = Math.min(340, vw - 32);
    const gap = 14;

    if (!spotlightRect.found) {
      return { top: Math.max(24, vh - cardHeight - 32), left: Math.max(16, (vw - cardWidth) / 2), placement: "bottom" as const, cardWidth };
    }

    const spaceBelow = vh - (spotlightRect.top + spotlightRect.height);
    const spaceAbove = spotlightRect.top;
    const verticalFit: "top" | "bottom" = spaceBelow >= cardHeight + gap || spaceBelow >= spaceAbove ? "bottom" : "top";
    const raw = currentStep.preferredPlacement;
    let placement: "top" | "bottom" | "left" | "right" = raw && raw !== "auto" ? raw : "bottom";

    // Side placements need room beside the target — degrade to vertical when
    // the card would clamp over it (narrow viewports, edge-docked targets).
    if (placement === "left" || placement === "right") {
      const spaceStart = spotlightRect.left;
      const spaceEnd = vw - (spotlightRect.left + spotlightRect.width);
      const sideFits = placement === "left" ? spaceStart >= cardWidth + gap : spaceEnd >= cardWidth + gap;
      if (!sideFits || vw < 640) placement = verticalFit;
    }

    if (placement === "bottom" && spaceBelow < cardHeight + gap && spaceAbove > spaceBelow) placement = "top";
    else if (placement === "top" && spaceAbove < cardHeight + gap && spaceBelow > spaceAbove) placement = "bottom";

    let top = 0;
    let left = 0;
    if (placement === "bottom") { top = spotlightRect.top + spotlightRect.height + gap; left = spotlightRect.left + spotlightRect.width / 2 - cardWidth / 2; }
    else if (placement === "top") { top = spotlightRect.top - cardHeight - gap; left = spotlightRect.left + spotlightRect.width / 2 - cardWidth / 2; }
    else if (placement === "right") { top = spotlightRect.top + spotlightRect.height / 2 - cardHeight / 2; left = spotlightRect.left + spotlightRect.width + gap; }
    else { top = spotlightRect.top + spotlightRect.height / 2 - cardHeight / 2; left = spotlightRect.left - cardWidth - gap; }

    return { top: Math.max(16, Math.min(vh - cardHeight - 16, top)), left: Math.max(16, Math.min(vw - cardWidth - 16, left)), placement, cardWidth };
  }, [spotlightRect, currentStep, cardHeight, viewport]);

  // Dim-strip geometry as viewport fractions (see the dim-layer note in the
  // render below). Driven by viewport state — not a render-time window read —
  // so rotation/resize re-lays-out even when the target rect is unchanged.
  const dimVw = viewport.w;
  const dimVh = viewport.h;
  const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
  const dimTopF = dimVh > 0 ? clamp01(spotlightRect.top / dimVh) : 0;
  const dimBottomF = dimVh > 0 ? clamp01((dimVh - (spotlightRect.top + spotlightRect.height)) / dimVh) : 0;
  const dimLeftF = dimVw > 0 ? clamp01(spotlightRect.left / dimVw) : 0;
  const dimRightF = dimVw > 0 ? clamp01((dimVw - (spotlightRect.left + spotlightRect.width)) / dimVw) : 0;
  const dimHeightF = dimVh > 0 ? clamp01(spotlightRect.height / dimVh) : 0;

  if (!mounted || !open || !stringsReady) return null;

  const StepIcon = currentStep.mainIcon;
  const radius = currentStep.highlightRadius ?? 12;

  return createPortal(
    // Not modal, and it must not claim to be: the walkthrough asks the user to
    // use the page underneath, so declaring it modal told assistive tech that
    // page was inert while the guide was pointing at it.
    //
    // Everything except the card is click-through, the dim strips included.
    // They used to take pointer events, which made a "non-modal" guide swallow
    // every tap on the app behind it - including on parts the dim did not even
    // cover - so a student with the guide open could not reach anything, with
    // nothing on screen explaining why. The dim is a picture, not a wall: the
    // card, its buttons, Escape and the keyboard arrows are the controls.
    <div className="fixed inset-0 z-[9999] overflow-hidden pointer-events-none" role="dialog" aria-modal="false" aria-label={t("walkthrough.trigger")}>

      {/* ── Dim layer: 4 strips around the spotlight so the hole stays fully
          transparent (no SVG mask to misalign) and fully click-through.
          The outer container is pointer-events-none; only these strips and
          the card re-enable pointer events, so taps in the hole reach the
          real button underneath.
          ──
          Geometry rides on transforms (scale/translate), never top/left/
          width/height: the strips re-measure on a 300ms poll plus scroll,
          resize and target-resize listeners, so while the page settles
          underneath (fonts, images, collapse chrome moving the target) the
          rect updates several times after opening. As layout geometry each
          update moved the strips and emitted a layout-shift entry (~0.14 CLS
          on the library tour); as transforms the identical motion is
          compositor-only and scores zero. Edges coincide mathematically
          (same rect, same viewport), so no seams. ── */}
      {spotlightRect.found ? (
        <>
          {/* top strip */}
          <div
            className="absolute top-0 start-0 end-0 h-full origin-top z-10 pointer-events-none osler-scrim"
            style={{ transform: `scaleY(${dimTopF})` }}
            aria-hidden="true"
          />
          {/* bottom strip */}
          <div
            className="absolute bottom-0 start-0 end-0 h-full origin-bottom z-10 pointer-events-none osler-scrim"
            style={{ transform: `scaleY(${dimBottomF})` }}
            aria-hidden="true"
          />
          {/* left strip */}
          <div
            className="absolute top-0 start-0 h-full w-full z-10 pointer-events-none osler-scrim"
            style={{ transform: `translateY(${spotlightRect.top}px) scale(${dimLeftF}, ${dimHeightF})`, transformOrigin: "0 0" }}
            aria-hidden="true"
          />
          {/* right strip */}
          <div
            className="absolute top-0 start-0 h-full w-full z-10 pointer-events-none osler-scrim"
            style={{ transform: `translate(${spotlightRect.left + spotlightRect.width}px, ${spotlightRect.top}px) scale(${dimRightF}, ${dimHeightF})`, transformOrigin: "0 0" }}
            aria-hidden="true"
          />
        </>
      ) : (
        /* No spotlight found — full dim backdrop catches clicks */
        <div
          className="absolute inset-0 z-10 pointer-events-none osler-scrim"
          aria-hidden="true"
        />
      )}

      {/* ── Halo ring (pointer-events:none so clicks pass through to real button) ──
          Position glides on x/y transforms (compositor-only) while width/
          height snap in style — animating top/left/width here emitted a
          layout-shift entry every frame (~0.03 CLS on first tour run). */}
      {spotlightRect.found && (
        <Motion.div
          key={`halo-${index}`}
          initial={false}
          animate={{ x: spotlightRect.left, y: spotlightRect.top }}
          transition={MOTION_SPRING.snappy}
          style={{ borderRadius: radius, position: "absolute", top: 0, left: 0, width: spotlightRect.width, height: spotlightRect.height }}
          className="z-20 pointer-events-none border-2 border-primary/90 ring-[3px] ring-primary/20"
          aria-hidden="true"
        >
          {/* Pulse beacon */}
          <Motion.span
            key={`beacon-${pulseKey}`}
            className="absolute -top-1.5 -end-1.5 flex size-3"
            animate={pulseKey > 0 ? { scale: [1, 1.8, 1], opacity: [1, 0.4, 1] } : {}}
            transition={{ duration: MOTION_DURATION.slow }}
          >
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-70" />
            <span className="relative inline-flex rounded-full size-3 bg-primary border-2 border-background" />
          </Motion.span>
        </Motion.div>
      )}

      {/* ── Coach mark card ──
          Enter-only: mode="wait" blanked the card between tour steps while
          the spotlight ring stayed put, reading as a flicker.
          Position rides on x/y transforms (compositor-only, zero CLS) with
          width pinned in style — the old top/left/width tween shifted layout
          every frame while the target rect settled. */}
      <Motion.div
          key={index}
          ref={attachCard}
          data-walkthrough-card
          role="status"
          aria-live="polite"
          initial={{ opacity: 0, scale: 0.96, x: cardPosition.left, y: cardPosition.top + 8 }}
          animate={{ opacity: 1, scale: 1, x: cardPosition.left, y: cardPosition.top }}
          transition={MOTION_TRANSITION.normal}
          style={{ top: 0, left: 0, width: cardPosition.cardWidth }}
          className="absolute z-30 pointer-events-auto rounded-xl border border-border/70 bg-card/95 backdrop-blur-sm shadow-e3 px-4 py-3 flex flex-col gap-2"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Arrow notch */}
          {spotlightRect.found && cardPosition.placement === "bottom" && (
            <div className="absolute -top-1.5 left-1/2 -translate-x-1/2 size-3 rotate-45 border-t border-l border-border/70 bg-card pointer-events-none" />
          )}
          {spotlightRect.found && cardPosition.placement === "top" && (
            <div className="absolute -bottom-1.5 left-1/2 -translate-x-1/2 size-3 rotate-45 border-b border-r border-border/70 bg-card pointer-events-none" />
          )}
          {spotlightRect.found && cardPosition.placement === "right" && (
            <div className="absolute top-1/2 -left-1.5 -translate-y-1/2 size-3 rotate-45 border-b border-l border-border/70 bg-card pointer-events-none" />
          )}
          {spotlightRect.found && cardPosition.placement === "left" && (
            <div className="absolute top-1/2 -right-1.5 -translate-y-1/2 size-3 rotate-45 border-t border-r border-border/70 bg-card pointer-events-none" />
          )}

          {/* Icon + tour badge + step count + title + skip */}
          <div className="flex items-start gap-2.5">
            <div className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0 border border-primary/20">
              <StepIcon className="size-4" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-1">
                <p className="text-2xs font-semibold text-primary-bright tracking-wide uppercase truncate">
                  {t(TOUR_META[tour].badgeKey)}
                </p>
                <Button
                  variant="ghost"
                  size="iconSm"
                  onClick={handleSkip}
                  className="text-muted-foreground hover:text-foreground -mt-0.5 -me-1.5 shrink-0"
                  title={t("walkthrough.skip")}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
              <p className="text-2xs font-medium text-muted-foreground tabular-nums tracking-wide">
                {t("walkthrough.step", { current: index + 1, total })}
              </p>
              <h3 className="text-sm font-semibold text-foreground leading-snug mt-0.5">
                {t(currentStep.titleKey)}
              </h3>
            </div>
          </div>

          {/* Teaching lines: 1-line summary + optional deeper description */}
          <p className="text-xs text-muted-foreground leading-relaxed ps-(--osler-indent-icon)">
            {t(currentStep.subtitleKey)}
          </p>
          {currentStep.descriptionKey && (
            <p className="text-xs text-muted-foreground/90 leading-relaxed ps-(--osler-indent-icon)">
              {t(currentStep.descriptionKey)}
            </p>
          )}

          {/* Optional coach tip callout */}
          {currentStep.tipKey && (
            <div className="ms-(--osler-indent-icon) rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-1.5">
              <p className="text-2xs font-semibold uppercase tracking-wider text-warning flex items-center gap-1">
                <Lightbulb className="size-3" />
                {t("walkthrough.coachTip")}
              </p>
              <p className="text-xs text-foreground leading-relaxed mt-0.5">
                {t(currentStep.tipKey)}
              </p>
            </div>
          )}

          {/* Progress segments */}
          <div className="flex gap-1 ps-(--osler-indent-icon)">
            {steps.map((_, i) => (
              <div
                key={i}
                className={cn(
                  "h-0.5 flex-1 rounded-full transition-[width] duration-200",
                  i <= index ? "bg-primary" : "bg-muted-foreground/20",
                )}
              />
            ))}
          </div>

          {/* Footer nav: Back · tap hint · Next/Done */}
          <div className="flex items-center gap-2 ps-(--osler-indent-icon)">
            <Button
              variant="ghost"
              size="sm"
              onClick={handleBack}
              disabled={index === 0}
              className="h-7 px-2 text-xs shrink-0"
            >
              <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
              {t("walkthrough.back")}
            </Button>
            {spotlightRect.found && (
              <p className="hidden sm:flex items-center gap-1 text-2xs text-muted-foreground/80 min-w-0 truncate">
                <MousePointerClick className="size-3 shrink-0" />
                {t("walkthrough.tapToAdvance")}
              </p>
            )}
            <Button size="sm" onClick={handleNext} className="h-7 px-3 text-xs ms-auto shrink-0">
              {isLast ? t("walkthrough.finish") : t("walkthrough.next")}
              {isLast
                ? <Check className="size-3.5" />
                : <ArrowRight className={cn("size-3.5", rtl && "rtl-flip-x")} />}
            </Button>
          </div>
      </Motion.div>
    </div>,
    document.body,
  );
  
}

// Backwards-compatible alias so existing components continue to work
export { SpotlightWalkthrough as WalkthroughDialog };
