"use client";

/**
 * Data-display primitives — MetricBar and ChartCard, split out of
 * ui-primitives.tsx (verbatim, no behaviour change).
 *
 * `ui-primitives.tsx` re-exports them, so every existing import keeps working.
 */

import * as React from "react";
import { m as Motion } from "framer-motion";
import { cn } from "@/lib/utils";

/* ─── MetricBar ───────────────────────────────────────────────────────
 * Compact labelled progress bar. Use inside StatTile-like surfaces to
 * show a percentage or ratio without taking the room of a full chart.
 */

interface MetricBarProps {
  /** Current value (0..max). */
  value: number;
  /** Max value. Defaults to 100. */
  max?: number;
  /** Semantic color for the fill. Defaults to primary. */
  color?: "primary" | "success" | "warning" | "destructive" | "info";
  /** Optional accessible label. */
  label?: string;
  className?: string;
}

const METRIC_BAR_COLOR: Record<NonNullable<MetricBarProps["color"]>, string> = {
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  info: "bg-info",
};

export function MetricBar({
  value,
  max = 100,
  color = "primary",
  label,
  className,
}: MetricBarProps) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div
      role="progressbar"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-label={label}
      className={cn("osler-metric-bar", className)}
    >
      <div
        className={cn("osler-metric-bar__fill", METRIC_BAR_COLOR[color])}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/* ─── ChartCard ───────────────────────────────────────────────────────
 * Shared analytics surface — see analytics-primitives.tsx for the full
 * chart vocabulary (ChartContainer, ChartTooltip, ChartEmpty, etc.).
 * ChartCard is the lightweight wrapper for embedding a chart + title
 * + optional actions in any hub view.
 */

interface ChartCardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  /** Compact variant — smaller padding for dense dashboards. */
  compact?: boolean;
  /** Heading level for the title. h3 under a section heading (the admin
   *  analytics cards); h2 when the card is itself a page section, as on
   *  the flashcards hub, so the outline never skips from the h1. */
  titleAs?: "h2" | "h3";
}

export function ChartCard({
  title,
  subtitle,
  actions,
  compact = false,
  titleAs: TitleTag = "h3",
  className,
  children,
  ...props
}: ChartCardProps) {
  return (
    <div
      className={cn("osler-chart-card", compact && "p-3", className)}
      {...props}
    >
      {(title || actions) && (
        <div className="osler-chart-card__header">
          <div className="min-w-0">
            {title && <TitleTag className="osler-chart-card__title truncate">{title}</TitleTag>}
            {subtitle && <p className="osler-chart-card__subtitle truncate">{subtitle}</p>}
          </div>
          {actions && <div className="flex items-center gap-1.5 shrink-0">{actions}</div>}
        </div>
      )}
      <div className="osler-chart-card__body">{children}</div>
    </div>
  );
}
