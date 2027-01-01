"use client";

/**
 * Loading skeletons — SkeletonText, SkeletonCard and HubSkeleton, split out of
 * ui-primitives.tsx (verbatim, no behaviour change).
 *
 * They are the composed loading patterns (a paragraph of varied-width lines, a
 * card with header + body, and the whole hub-view placeholder built from both),
 * and they only depend on the base Skeleton. `ui-primitives.tsx` re-exports
 * them, so every existing import keeps working.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { useDelayedShow } from "./loading-delay";
import { useI18n } from "../i18n-provider";

/* ─── SkeletonText / SkeletonCard (21st.dev-inspired) ─────────────────
 * Composed skeleton patterns for the most common loading layouts:
 * a paragraph of varied-width lines, and a card with header + body.
 * Saves every view from re-rolling the same skeleton recipe.
 */

interface SkeletonTextProps {
  /** Number of lines. Defaults to 3. */
  lines?: number;
  className?: string;
}

export function SkeletonText({ lines = 3, className }: SkeletonTextProps) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {Array.from({ length: lines }).map((_, i) => (
        <Skeleton
          key={i}
          className="h-3"
          style={{ width: i === lines - 1 ? "60%" : "100%" }}
        />
      ))}
    </div>
  );
}

interface SkeletonCardProps {
  /** Show the header icon + title placeholder. Defaults to true. */
  header?: boolean;
  /** Number of body lines. Defaults to 3. Set to 0 for header-only. */
  lines?: number;
  className?: string;
}

export function SkeletonCard({ header = true, lines = 2, className }: SkeletonCardProps) {
  return (
    <div className={cn("osler-card--roomy min-h-[168px] flex flex-col justify-between", className)}>
      <div>
        {header && (
          <div className="flex items-center gap-3.5 mb-3">
            <Skeleton className="size-12 rounded-xl shrink-0" />
            <div className="flex flex-col gap-2 flex-1 min-w-0">
              <Skeleton className="h-4 w-3/5 max-w-[180px]" />
              <Skeleton className="h-3 w-2/5 max-w-[100px]" />
            </div>
          </div>
        )}
        {lines > 0 && <SkeletonText lines={lines} />}
      </div>
      <div className="pt-3 border-t border-border flex items-center justify-between">
        <Skeleton className="h-3 w-1/4 max-w-[80px]" />
        <Skeleton className="size-4 rounded-xs shrink-0" />
      </div>
    </div>
  );
}

/* ─── HubSkeleton ─────────────────────────────────────────────────────
 * Premium loading state for hub views (Dashboard, Learn, QBank, etc.).
 * Replaces the centered spinner with a structural skeleton that mirrors
 * the real layout: page header, stat tile row, section heading, and a
 * grid of skeleton cards. Reads as "content arriving" instead of "loading".
 *
 * Pattern source: 21st.dev-inspired shimmer + the Osler hub layout
 * structure documented in `AGENTS.md → Page layout`.
 */

interface HubSkeletonProps {
  /** Number of stat tiles in the top row. Defaults to 4. */
  statCount?: number;
  /** Number of cards in the main grid. Defaults to 3. */
  cardCount?: number;
  /** Show a hero card above the stats row (e.g. "continue learning"). */
  hero?: boolean;
  /** Page header eyebrow + title skeleton. Defaults to true. */
  header?: boolean;
  /**
   * Render only the body — no `.osler-page` / `.osler-page__inner` wrapper.
   * Set this when the skeleton is a `dynamic()` fallback inside a page that
   * already supplies its own frame (`AdminPageFrame`): the wrapper is itself
   * a full-height scroller, so nesting a second one leaves an inner scroll
   * region that swallows wheel events over the outer page.
   */
  bare?: boolean;
  className?: string;
  /**
   * Milliseconds to wait before painting (see useDelayedShow). Defaults to
   * 120 so cache-speed hub loads never flash a skeleton on route switches.
   */
  delayMs?: number;
}

export function HubSkeleton({
  statCount = 4,
  cardCount = 3,
  hero = false,
  header = true,
  bare = false,
  className,
  delayMs = 120,
}: HubSkeletonProps) {
  const { t } = useI18n();
  const show = useDelayedShow(delayMs);
  if (!show) return null;
  // Column count maps to responsive classes (Tailwind can't JIT-compile
  // dynamic `md:grid-cols-${n}`, so enumerate the handful of shapes used).
  const statCols =
    statCount >= 4
      ? "grid-cols-2 md:grid-cols-4"
      : statCount === 3
        ? "grid-cols-2 md:grid-cols-3"
        : statCount === 2
          ? "grid-cols-2"
          : "grid-cols-1";
  const Frame = bare ? React.Fragment : "div";
  return (
    <Frame {...(bare ? {} : { className: cn("osler-page", className) })}>
      <div role="status" aria-live="polite" aria-label={t("common.loading")} className={bare ? className : "osler-page__inner--wide w-full"}>
        {header && (
          <div className="mb-6 md:mb-8">
            <Skeleton className="h-3 w-24 mb-2" />
            <Skeleton className="h-8 w-64 mb-2" />
            <Skeleton className="h-4 w-96 max-w-full" />
          </div>
        )}
        {hero && (
          <Skeleton className="h-36 w-full rounded-xl mb-6" />
        )}
        {statCount > 0 && (
          <div className={cn("grid gap-3 mb-6", statCols)}>
            {Array.from({ length: statCount }).map((_, i) => (
              <div key={i} className="osler-stat-tile flex flex-col justify-between">
                <div className="flex items-center justify-between mb-2">
                  <Skeleton className="h-3 w-3/4 max-w-16" />
                  <Skeleton className="size-4 rounded-xs shrink-0" />
                </div>
                <Skeleton className="h-7 w-1/2 max-w-20" />
              </div>
            ))}
          </div>
        )}
        {cardCount > 0 && (
          <>
            <Skeleton className="h-4 w-32 mb-3" />
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {Array.from({ length: cardCount }).map((_, i) => (
                <SkeletonCard key={i} lines={2} />
              ))}
            </div>
          </>
        )}
      </div>
    </Frame>
  );
}
