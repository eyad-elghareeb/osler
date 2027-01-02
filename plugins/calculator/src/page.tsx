"use client";

/**
 * The scientific calculator's navigation page — the calculator body
 * itself, fullscreen, with its pill chrome and cover-reference panel.
 * Page shape/UI lives here in the plugin folder (Eyad's rule: every
 * plugin-specific thing stays in its folder); the host
 * (plugins/_host/plugin-page.tsx) only dispatches to this component
 * for the declared page id and supplies the universal immersive/pill
 * chrome from plugins/_host/page-chrome.tsx.
 */

import * as React from "react";
import { ArrowLeft, BookOpen, Calculator as CalculatorIcon } from "lucide-react";
import { AnimatePresence, m as Motion, useReducedMotion } from "framer-motion";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { useOslerRouter } from "@/lib/osler/navigation";
import { haptic } from "@/lib/osler/native";
import {
  PLUGIN_PAGE_PILL_BUTTON, useImmersivePluginPage,
} from "@plugins/_host/page-chrome";
import type { CalculatorSettings } from "@plugins/calculator/src/calculator";
import {
  CalculatorActionButtons, CalculatorSurface,
} from "@plugins/calculator/src/surface";
import { openCalculatorWidget } from "@plugins/calculator/src/widget-events";
import { useCalculatorInstall } from "@plugins/calculator/src/install";
import { CalculatorCoverReference } from "@plugins/calculator/src/cover-reference";
import { useCalculatorCopy } from "@plugins/calculator/src/strings";
import "./page.css";

/**
 * The calculator page: the body itself, fullscreen. It is fitted to
 * the flex container's own box (container-query units, never viewport
 * arithmetic — the container already excludes the in-flow desktop
 * header, and URL-bar resizes cannot make it jump), centered on both
 * axes with an 8px gutter, soft-capped at 640px wide so the 548px
 * artwork is never upscaled into mush on huge screens. No scrolling
 * ever: the whole body, LCD to equals key, is always on screen.
 * Chrome is two small floating pill clusters in the margin (back at
 * the start corner, copy/insert/float at the end corner), clear of
 * the LCD.
 */
export function CalculatorPage({ settings }: { settings: CalculatorSettings }) {
  const { t, rtl } = useI18n();
  const tc = useCalculatorCopy();
  const { navigate } = useOslerRouter();
  const immersive = useImmersivePluginPage();
  const reduceMotion = useReducedMotion() ?? false;
  // The cover reference (constants / conversions / quick keys printed
  // inside the sliding cover) is a full-page extra: default closed so
  // the body keeps its fullscreen fit, a side panel beside the body
  // on wide screens, an overlay sheet on phone/tablet portrait. The
  // floating widget never gets it.
  const [coverOpen, setCoverOpen] = React.useState(false);
  const bodyWrapRef = React.useRef<HTMLDivElement>(null);
  const closeCover = React.useCallback(() => {
    setCoverOpen(false);
    // Hand keyboard focus back to the calculator body so physical-key
    // entry works again immediately after closing the reference.
    bodyWrapRef.current
      ?.querySelector<HTMLElement>('[role="application"]')
      ?.focus();
  }, []);
  return (
    <div
      className={cn(
        "relative flex min-h-0 flex-1 items-stretch justify-center gap-3 overflow-hidden px-2 pt-14",
        // Chrome band: the pill clusters (top) live in a reserved
        // padding band, and the body fit uses the container content
        // box, so the frame can never slide under the chrome at any
        // size or rotation — width-constrained phones used to overlap
        // the top corners. The bottom is just the safe area plus the
        // same 8px gutter as the sides: this page owns the bottom
        // inset in every form factor (the capsule is hidden while
        // immersive, and no in-flow bar sits under the body on
        // desktop).
        "pb-[calc(0.5rem+var(--osler-bottom-inset,0px))]",
        // Inline safe areas (landscape notch): the body centers in the
        // safe box, not the physical one. env() insets are physical,
        // so the logical sides swap under RTL.
        "ps-[calc(0.5rem+env(safe-area-inset-left,0px))] rtl:ps-[calc(0.5rem+env(safe-area-inset-right,0px))]",
        "pe-[calc(0.5rem+env(safe-area-inset-right,0px))] rtl:pe-[calc(0.5rem+env(safe-area-inset-left,0px))]",
        // Top inset ownership, exactly once: on phones <main> already
        // pads var(--osler-top-inset); on md+ the in-flow header owns
        // it — except a short immersive window, where the header is
        // hidden and this page must pad it itself.
        immersive && "md:pt-[calc(3.5rem+var(--osler-top-inset,0px))]",
      )}
    >
      {/* The fit container is the body's own flex cell, not the whole
          page: closed, it is the full content box (the fullscreen fit
          is unchanged); open on a wide screen, the reference panel
          takes its column and the body refits into what remains
          instead of sliding under the panel or the LCD. */}
      <div
        ref={bodyWrapRef}
        className="flex min-w-0 flex-1 items-center justify-center [container-type:size]"
      >
        <div className="osler-calculator-page-body drop-shadow-[0_24px_40px_rgba(0,0,0,.45)] [container-type:inline-size]">
          <CalculatorSurface settings={settings} autoFocus />
        </div>
      </div>
      <AnimatePresence>
        {coverOpen ? (
          <Motion.div
            key="calculator-cover-reference"
            id="calculator-cover-reference"
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 12 }}
            transition={{ duration: reduceMotion ? 0 : 0.22 }}
            className={cn(
              // Phone / tablet portrait: an overlay sheet below the
              // pill chrome band, inside the safe areas, scrolling
              // its own content — the body behind it never resizes.
              "absolute top-14 bottom-[calc(0.5rem+var(--osler-bottom-inset,0px))] z-30",
              "left-[calc(0.5rem+env(safe-area-inset-left,0px))]",
              "right-[calc(0.5rem+env(safe-area-inset-right,0px))]",
              immersive && "md:top-[calc(3.5rem+var(--osler-top-inset,0px))]",
              // Wide screens: a real side column beside the body
              // (reading-end side in both directions), capped so the
              // body keeps a usable width next to it.
              "min-[1024px]:static min-[1024px]:z-auto min-[1024px]:w-[min(400px,38vw)] min-[1024px]:shrink-0",
            )}
          >
            <CalculatorCoverReference
              onClose={closeCover}
              className="h-full w-full"
            />
          </Motion.div>
        ) : null}
      </AnimatePresence>
      <div
        className={cn(
          // Inline offset folds the landscape notch inset on the
          // physical side the start corner sits on; titlebar-safe-x
          // covers the WCO caption column when that corner is the
          // physical right (RTL).
          "osler-titlebar-safe-x absolute top-2 z-20",
          "start-[calc(0.5rem+env(safe-area-inset-left,0px))]",
          "rtl:start-[calc(0.5rem+env(safe-area-inset-right,0px))]",
          immersive && "md:top-[calc(0.5rem+var(--osler-top-inset,0px))]",
        )}
      >
        <button
          type="button"
          aria-label={t("common.back")}
          title={t("common.back")}
          onClick={() => {
            haptic("selection");
            navigate("dashboard");
          }}
          className={PLUGIN_PAGE_PILL_BUTTON}
        >
          <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
        </button>
      </div>
      <div
        className={cn(
          // titlebar-safe-x reserves the Window Controls Overlay
          // caption column (physical right) so the pills never sit
          // under the native buttons in a short immersive window.
          "osler-titlebar-safe-x absolute top-2 z-20 flex gap-2",
          "end-[calc(0.5rem+env(safe-area-inset-right,0px))]",
          "rtl:end-[calc(0.5rem+env(safe-area-inset-left,0px))]",
          immersive && "md:top-[calc(0.5rem+var(--osler-top-inset,0px))]",
        )}
      >
        <button
          type="button"
          aria-label={tc("sciCalc.cover")}
          title={tc("sciCalc.cover")}
          aria-expanded={coverOpen}
          aria-controls={coverOpen ? "calculator-cover-reference" : undefined}
          onClick={() => {
            haptic("light");
            if (coverOpen) closeCover();
            else setCoverOpen(true);
          }}
          className={cn(
            PLUGIN_PAGE_PILL_BUTTON,
            coverOpen && "bg-primary text-primary-foreground hover:bg-primary",
          )}
        >
          <BookOpen className="size-4" />
        </button>
        <CalculatorActionButtons
          settings={settings}
          buttonClassName={PLUGIN_PAGE_PILL_BUTTON}
        />
        {/* Pop the same calculator out into the draggable floating
            widget without leaving the page. It sits in this cluster,
            directly beside the copy button and in the same pill
            style, not as a separate labelled button at the bottom. */}
        <button
          type="button"
          aria-label={tc("sciCalc.float")}
          title={tc("sciCalc.float")}
          onClick={() => {
            haptic("light");
            openCalculatorWidget();
          }}
          className={PLUGIN_PAGE_PILL_BUTTON}
        >
          <CalculatorIcon className="size-4" />
        </button>
      </div>
    </div>
  );
}

/**
 * Host gate: renders the page only while the plugin is installed and
 * enabled (with the student's settings), otherwise the host's generic
 * plugin page. Registered in plugins/_host/first-party-pages.tsx —
 * the host dispatches generically and knows nothing calculator-shaped.
 */
export function CalculatorPageGate({ fallback }: { fallback: React.ReactNode }) {
  const install = useCalculatorInstall();
  if (!install) return <>{fallback}</>;
  return <CalculatorPage settings={install.settings} />;
}
