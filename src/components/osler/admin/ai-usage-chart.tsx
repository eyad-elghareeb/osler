"use client";

/**
 * Instance spend per day, as bars.
 *
 * Drawn by hand in SVG rather than pulled in with a charting library: it is one
 * series over fourteen points, and a dependency for that is weight the panel
 * does not need. The numbers come from the same ledger the spending caps
 * enforce, so the picture and the refusal cannot drift apart.
 *
 * RTL mirrors the whole drawing, oldest day on the right, because a chart that
 * reads left-to-right inside an Arabic panel reads backwards.
 */

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";

export interface UsageDay {
  day: string;
  usd: number;
  tokens: number;
}

interface Props {
  days: UsageDay[];
  capUsdPerDay: number | null;
}

const WIDTH = 320;
const HEIGHT = 128;
const PAD_LEFT = 30;
const PAD_RIGHT = 8;
const PAD_TOP = 10;
const PAD_BOTTOM = 22;

function money(value: number): string {
  if (value >= 1) return `$${value.toFixed(2)}`;
  if (value > 0) return `$${value.toFixed(3)}`;
  return "$0";
}

export function AiUsageChart({ days, capUsdPerDay }: Props) {
  const { t, rtl } = useI18n();

  const peak = days.reduce((max, entry) => Math.max(max, entry.usd), 0);
  // The cap is part of the scale when there is one: a bar that reaches the line
  // is the point of the chart.
  const top = Math.max(peak, capUsdPerDay ?? 0, 0.01);
  const plotWidth = WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotHeight = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const step = days.length ? plotWidth / days.length : plotWidth;
  const barWidth = Math.max(3, Math.min(18, step * 0.62));

  const x = (index: number) => (rtl ? PAD_LEFT + plotWidth - step * (index + 1) : PAD_LEFT + step * index);
  const y = (value: number) => PAD_TOP + plotHeight - (value / top) * plotHeight;

  const total = days.reduce((sum, entry) => sum + entry.usd, 0);
  const today = days.length ? days[days.length - 1] : null;
  const hasSpend = peak > 0;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("admin.ai.usage.title")}</h3>
        <p className="text-[11px] tabular-nums text-muted-foreground">
          {t("admin.ai.usage.total", { value: money(total) })}
          {today ? ` · ${t("admin.ai.usage.tokens", { value: String(today.tokens) })}` : ""}
        </p>
      </div>
      <p className="text-xs text-muted-foreground">{t("admin.ai.usage.desc")}</p>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="h-auto w-full max-w-full"
        role="img"
        aria-label={t("admin.ai.usage.aria", { value: money(total) })}
      >
        {/* The baseline and the cap line: the two references a bar is read against. */}
        <line x1={PAD_LEFT} y1={PAD_TOP + plotHeight} x2={WIDTH - PAD_RIGHT} y2={PAD_TOP + plotHeight} className="stroke-border" strokeWidth={1} />
        <text x={rtl ? WIDTH - PAD_RIGHT : PAD_LEFT - 4} y={PAD_TOP + plotHeight + 3} textAnchor={rtl ? "end" : "end"} className="fill-muted-foreground" fontSize={8}>
          0
        </text>
        <text x={rtl ? WIDTH - PAD_RIGHT : PAD_LEFT - 4} y={y(top) + 3} textAnchor="end" className="fill-muted-foreground" fontSize={8}>
          {money(top)}
        </text>

        {capUsdPerDay && capUsdPerDay > 0 ? (
          <>
            <line
              x1={PAD_LEFT}
              y1={y(capUsdPerDay)}
              x2={WIDTH - PAD_RIGHT}
              y2={y(capUsdPerDay)}
              className="stroke-amber-500/70"
              strokeWidth={1}
              strokeDasharray="3 3"
            />
            <text
              x={rtl ? PAD_LEFT + 2 : WIDTH - PAD_RIGHT}
              y={y(capUsdPerDay) - 3}
              textAnchor={rtl ? "start" : "end"}
              className="fill-amber-600 dark:fill-amber-400"
              fontSize={8}
            >
              {t("admin.ai.usage.cap", { value: money(capUsdPerDay) })}
            </text>
          </>
        ) : null}

        {days.map((entry, index) => {
          const height = Math.max(entry.usd > 0 ? 1.5 : 0, plotHeight - (y(entry.usd) - PAD_TOP));
          const barX = x(index) + (step - barWidth) / 2;
          return (
            <g key={entry.day}>
              {height > 0 ? (
                <rect
                  x={barX}
                  y={PAD_TOP + plotHeight - height}
                  width={barWidth}
                  height={height}
                  rx={2}
                  className="fill-primary/80"
                >
                  <title>{`${entry.day}: ${money(entry.usd)}`}</title>
                </rect>
              ) : null}
              {/* First, middle and last days only: fourteen labels do not fit. */}
              {index === 0 || index === days.length - 1 || index === Math.floor(days.length / 2) ? (
                <text
                  x={barX + barWidth / 2}
                  y={HEIGHT - 6}
                  textAnchor="middle"
                  className="fill-muted-foreground"
                  fontSize={8}
                >
                  {entry.day.slice(5)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>

      {!hasSpend ? <p className="text-[11px] text-muted-foreground">{t("admin.ai.usage.empty")}</p> : null}
    </div>
  );
}
