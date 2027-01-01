"use client";

/**
 * Stat and card surfaces — StatTile, OslerCard and InteractiveCard, split out
 * of ui-primitives.tsx (verbatim, no behaviour change).
 *
 * These are the primitives that pin the canonical card recipe and the stat
 * tile (label + big value + semantic colour, with the played-tile animation).
 * `ui-primitives.tsx` re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import { type LucideIcon } from "lucide-react";
import { m as Motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { MOTION_SPRING, MOTION_TRANSITION } from "@/lib/osler/motion";

/* ─── StatTile ──────────────────────────────────────────────────────── */

export interface StatTileProps {
  label: React.ReactNode;
  value: React.ReactNode;
  icon?: LucideIcon;
  /** Semantic accent color for the icon. Defaults to `text-primary`. */
  color?: "primary" | "success" | "warning" | "destructive" | "info";
  /** Compact variant — use in 3-column dense grids (QBank/Flashcard hubs). */
  compact?: boolean;
  /**
   * Optional trend indicator rendered beside the value — typically a
   * `<SparkTrend>` from `analytics-spark.tsx`. Omit entirely rather
   * than passing one for a tile that has no time-series backing it; this
   * is additive polish, not a required part of the tile.
   */
  trend?: React.ReactNode;
  /** Optional content pinned below the value row (e.g. a `<MetricBar>`). */
  footer?: React.ReactNode;
  onClick?: () => void;
  className?: string;
  /**
   * When set, the enter animation plays only the first time this key mounts
   * per page load; revisits mount settled. Use for hub stat grids that
   * remount on every tab switch — replaying the fade on each visit reads
   * as flashing. One-time reveals omit it and always play.
   */
  playOnceKey?: string;
}

/** Keys whose tile entrance already played this page load. */
const playedTileKeys = new Set<string>();

const STAT_TILE_COLOR: Record<NonNullable<StatTileProps["color"]>, string> = {
  primary: "text-primary",
  success: "text-success",
  warning: "text-warning",
  destructive: "text-destructive",
  info: "text-info",
};

export function StatTile({
  label,
  value,
  icon: Icon,
  color = "primary",
  compact = false,
  trend,
  footer,
  onClick,
  className,
  playOnceKey,
}: StatTileProps) {
  const Container = onClick ? Motion.button : Motion.div;
  // Registering a one-shot key during render can be poisoned by a discarded
  // concurrent render. Do it in an effect so only a committed mount counts.
  const playedRef = React.useRef(false);
  if (!playedRef.current && playOnceKey && playedTileKeys.has(playOnceKey)) playedRef.current = true;
  React.useEffect(() => {
    if (!playOnceKey || playedRef.current) return;
    playedRef.current = true;
    playedTileKeys.add(playOnceKey);
  }, [playOnceKey]);
  return (
    <Container
      type={onClick ? "button" : undefined}
      onClick={onClick}
      initial={playedRef.current ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={MOTION_TRANSITION.base}
      whileHover="hover"
      whileTap={onClick ? { scale: 0.98 } : undefined}
      className={cn(
        "text-start @max-[20rem]:p-3",
        compact ? "osler-stat-tile--compact" : "osler-stat-tile",
        onClick && "w-full cursor-pointer osler-motion-card",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-1 mb-2">
        <span className="osler-stat-tile__label min-w-0 leading-tight @max-[20rem]:tracking-normal">{label}</span>
        {Icon && (
          <Motion.span
            className="inline-flex @max-[20rem]:hidden"
            variants={{ hover: { scale: 1.08 } }}
            transition={MOTION_SPRING.push}
          >
            <Icon className={cn("size-4 shrink-0", STAT_TILE_COLOR[color])} />
          </Motion.span>
        )}
      </div>
      <div className="osler-stat-tile__row">
        <div className="osler-stat-tile__value min-w-0">{value}</div>
        {trend && <div className="shrink-0 pb-0.5">{trend}</div>}
      </div>
      {footer}
    </Container>
  );
}

/* ─── Card / InteractiveCard ────────────────────────────────────────── */

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Card padding scale. `default` = p-4, `compact` = p-3, `roomy` = p-5. */
  padding?: "compact" | "default" | "roomy";
}

export function OslerCard({ padding = "default", className, ...props }: CardProps) {
  return (
    <div
      className={cn(
        padding === "compact" && "osler-card--compact",
        padding === "default" && "osler-card--default",
        padding === "roomy" && "osler-card--roomy",
        className,
      )}
      {...props}
    />
  );
}

interface InteractiveCardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Optional animation delay (ms) for the osler-fade-in mount animation. */
  animationDelay?: number;
  /** Disable the mount animation. */
  noAnimation?: boolean;
}

export function InteractiveCard({
  animationDelay,
  noAnimation,
  className,
  ...props
}: InteractiveCardProps) {
  return (
    <div
      className={cn(
        "osler-card--interactive",
        !noAnimation && "osler-fade-in",
        className,
      )}
      style={animationDelay !== undefined ? { animationDelay: `${animationDelay}ms` } : undefined}
      {...props}
    />
  );
}
