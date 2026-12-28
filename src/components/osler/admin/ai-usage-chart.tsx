"use client";

/**
 * Instance spend per day, as bars.
 *
 * Drawn by hand in SVG rather than pulled in with a charting library: it is one
 * series over fourteen points, and a dependency for that is weight the panel
 * does not need. The numbers come from the same ledger the spending caps
 * enforce, so the picture and the refusal cannot drift apart.
 *
 * Laid out in real pixels from the measured width, not in a scaled viewBox:
 * a viewBox of 320 units renders its type at about 16px on a desktop card and
 * about 8px on a phone, which is either too loud or unreadable. Measuring once
 * keeps the labels in the 10-11px band the rest of the panel uses at both
 * widths.
 *
 * RTL mirrors the drawing, oldest day on the right, and mirrors the axis
 * padding with it, because the value labels move to the other side.
 */

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { formatNumber } from "@/lib/number-format";

export interface UsageDay {
  day: string;
  usd: number;
  tokens: number;
  ownTokens?: number;
}

interface Props {
  days: UsageDay[];
  capUsdPerDay: number | null;
}

const HEIGHT = 150;
/** Room for the value labels, which sit on the start side in LTR and the end
 *  side in RTL. */
const AXIS = 40;
const EDGE = 6;
const PAD_TOP = 12;
const PAD_BOTTOM = 24;
const AXIS_FONT = 10;
const LABEL_FONT = 11;

function money(value: number): string {
  if (value >= 1) return `$${value.toFixed(2)}`;
  if (value > 0) return `$${value.toFixed(3)}`;
  return "$0";
}

/** Bidi isolation. In an RTL paragraph "$0.500" renders as "500$", which reads
 *  as five hundred dollars: a number that states the wrong amount is worse than
 *  no number. */
function iso(value: string): string {
  return `\u2066${value}\u2069`;
}

export function AiUsageChart({ days, capUsdPerDay }: Props) {
  const { t, rtl } = useI18n();
  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = React.useState(0);

  React.useEffect(() => {
    const node = wrapRef.current;
    if (!node) return;
    setWidth(node.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    // Defer the state write to the next frame: setting it synchronously in
    // the observer callback re-renders the SVG at the new width inside the
    // same delivery pass, which is exactly what makes the browser report
    // "ResizeObserver loop completed with undelivered notifications".
    let frame = 0;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width ?? 0;
      if (next <= 0) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setWidth((prev) => (Math.round(prev) === Math.round(next) ? prev : next));
      });
    });
    observer.observe(node);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  const W = Math.max(240, Math.round(width || 320));
  const padLeft = rtl ? EDGE : AXIS;
  const padRight = rtl ? AXIS : EDGE;
  const plotWidth = W - padLeft - padRight;
  const plotHeight = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const plotTop = PAD_TOP;
  const baseline = plotTop + plotHeight;
  const axisCentre = rtl ? W - padRight / 2 : padLeft / 2;

  const peak = days.reduce((max, entry) => Math.max(max, entry.usd), 0);
  const cap = capUsdPerDay && capUsdPerDay > 0 ? capUsdPerDay : null;
  const empty = peak <= 0;
  // The cap is part of the scale when there is one: a bar that reaches the line
  // is the point of the chart. With nothing to plot the axis is dropped, so no
  // invented ceiling appears.
  const top = empty ? 0 : Math.max(peak, cap ?? 0);

  const step = days.length ? plotWidth / days.length : plotWidth;
  const barWidth = Math.max(3, Math.min(18, step * 0.62));
  const x = (index: number) => (rtl ? padLeft + plotWidth - step * (index + 1) : padLeft + step * index);
  const y = (value: number) => (top > 0 ? baseline - (value / top) * plotHeight : baseline);

  const total = days.reduce((sum, entry) => sum + entry.usd, 0);
  const today = days.length ? days[days.length - 1] : null;
  const capIsTop = cap !== null && !empty && Math.abs(cap - top) < 1e-9;
  const capLabelY = (() => {
    const lineY = y(cap ?? 0);
    return lineY - 5 < plotTop + LABEL_FONT ? lineY + LABEL_FONT + 3 : lineY - 5;
  })();

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("admin.ai.usage.title")}</h3>
        <p className="text-[11px] tabular-nums text-muted-foreground">
          {t("admin.ai.usage.total", { value: iso(money(total)) })}
          {today ? ` · ${t("admin.ai.usage.tokens", { value: iso(formatNumber(today.tokens)) })}` : ""}
          {today?.ownTokens ? ` · ${t("admin.ai.usage.ownTokens", { value: iso(formatNumber(today.ownTokens)) })}` : ""}
        </p>
      </div>
      <p className="text-xs text-muted-foreground">{t("admin.ai.usage.desc")}</p>

      <div ref={wrapRef} className="relative w-full">
        <svg
          width={W}
          height={HEIGHT}
          viewBox={`0 0 ${W} ${HEIGHT}`}
          className="h-auto max-w-full"
          role="img"
          aria-label={t("admin.ai.usage.aria", { value: iso(money(total)) })}
        >
          <line x1={padLeft} y1={baseline} x2={W - padRight} y2={baseline} className="stroke-border" strokeWidth={1} />

          {/* The value axis is only there when there are values to scale. */}
          {!empty ? (
            <>
              <text x={axisCentre} y={baseline + 4} textAnchor="middle" fontSize={AXIS_FONT} className="fill-muted-foreground">
                {iso("$0")}
              </text>
              {/* A cap that is the top of the scale is already labelled on the
                  line itself: printing it twice says nothing new. */}
              {!capIsTop ? (
                <text x={axisCentre} y={y(top) + 4} textAnchor="middle" fontSize={AXIS_FONT} className="fill-muted-foreground">
                  {iso(money(top))}
                </text>
              ) : null}
            </>
          ) : null}

          {cap !== null && !empty ? (
            <>
              <line
                x1={padLeft}
                y1={y(cap)}
                x2={W - padRight}
                y2={y(cap)}
                className="stroke-amber-500/70"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              {/* The halo keeps the dashed line from running through the glyphs. */}
              <text
                x={rtl ? W - padRight - 6 : padLeft + 6}
                y={capLabelY}
                textAnchor="middle"
                fontSize={LABEL_FONT}
                paintOrder="stroke"
                strokeWidth={3}
                className="stroke-card fill-amber-600 dark:fill-amber-400"
              >
                {t("admin.ai.usage.cap", { value: iso(money(cap)) })}
              </text>
            </>
          ) : null}

          {days.map((entry, index) => {
            const height = empty ? 0 : Math.max(entry.usd > 0 ? 1.5 : 0, plotHeight - (y(entry.usd) - plotTop));
            const barX = x(index) + (step - barWidth) / 2;
            return (
              <g key={entry.day}>
                {height > 0 ? (
                  <rect
                    x={barX}
                    y={baseline - height}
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
                    y={HEIGHT - 8}
                    textAnchor="middle"
                    fontSize={AXIS_FONT}
                    className="fill-muted-foreground"
                  >
                    {iso(entry.day.slice(5))}
                  </text>
                ) : null}
              </g>
            );
          })}

        </svg>
        {/* Nothing to plot: the sentence belongs where the bars would be, not
            as a footnote that reads like a rendering fault. Set as HTML over
            the plot rather than as SVG text, so it wraps at phone width instead
            of running out of the drawing. */}
        {empty ? (
          <div
            className="pointer-events-none absolute inset-y-0 flex items-center justify-center px-2 text-center text-[11px] leading-snug text-muted-foreground"
            style={{ left: rtl ? EDGE : AXIS, right: rtl ? AXIS : EDGE, bottom: PAD_BOTTOM }}
          >
            {t("admin.ai.usage.empty")}
          </div>
        ) : null}
      </div>
    </div>
  );
}
