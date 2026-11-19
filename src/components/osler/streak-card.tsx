"use client";

import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { TrendingUp, CalendarCheck, Hourglass, Target, CheckCircle2, Award } from "lucide-react";
import { streak, dailyGoal, type StreakData, type DailyActivity } from "@/lib/osler/storage";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { useChartTooltip } from "@/hooks/use-chart-tooltip";
import { haptic } from "@/lib/osler/native";
import { OslerCard, MetricBar } from "./ui-primitives";
import { Button } from "@/components/ui/button";
import { AnimatedFlame } from "./animated-icons";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";
import { ActivityRings, type ActivityRingData } from "./activity-rings";
import { DailyGoalDialog } from "./daily-goal-dialog";

/* ── Bar chart ────────────────────────────────────────────────────────── */

const CHART_DAYS = 14;
const BAR_GAP = 4;

const ActivityBarChart = React.memo(function ActivityBarChart({ activity, today }: { activity: DailyActivity[]; today: string }) {
  const { t, lang } = useI18n();

  const maxCount = Math.max(...activity.map((d) => d.count), 1);
  const chartW = 280;
  const barRegionH = 70;
  const labelRegionH = 20;
  const chartH = barRegionH + labelRegionH;
  const barW = Math.floor((chartW - BAR_GAP * (CHART_DAYS - 1)) / CHART_DAYS);

  const { wrapRef, svgRef, tipRef, hovered, left, show, hide } = useChartTooltip({
    chartW,
    chartH,
    barW,
    barGap: BAR_GAP,
  });

  return (
    <div className="relative select-none w-full" ref={wrapRef}>
      {/* Tooltip Popup */}
      <AnimatePresence>
        {hovered !== null && activity[hovered] && (
          <motion.div
            // Stable key: sliding across bars updates content + position in
            // place instead of remounting (no re-pop per bar, Apple §7).
            key="activity-tip"
            ref={tipRef}
            initial={{ opacity: 0, y: 4, scale: 0.95, x: "-50%" }}
            animate={{ opacity: 1, y: 0, scale: 1, x: "-50%" }}
            exit={{ opacity: 0, y: 4, scale: 0.95, x: "-50%" }}
            transition={MOTION_TRANSITION.fast}
            className="absolute -top-12 z-30 pointer-events-none origin-bottom"
            style={{
              left: `${left}px`,
            }}
          >
            <div className="relative bg-popover border border-border text-popover-foreground rounded-lg px-2.5 py-1.5 text-xs font-medium shadow-e4 whitespace-nowrap flex items-center gap-1.5">
              <span className="text-foreground font-semibold">
                {activity[hovered].date === today
                  ? `${t("dash.streak.today")} (${new Date(activity[hovered].date + "T00:00:00Z").toLocaleDateString(lang, { weekday: "short", timeZone: "UTC" })})`
                  : new Date(activity[hovered].date + "T00:00:00Z").toLocaleDateString(lang, {
                      weekday: "short",
                      month: "short",
                      day: "numeric",
                      timeZone: "UTC",
                    })}
              </span>
              <span className="text-muted-foreground">·</span>
              <span className="text-primary font-bold">
                {t("dash.streak.questions", { n: activity[hovered].count })}
              </span>
              {/* Tooltip arrow down */}
              <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-popover" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${chartW} ${chartH}`}
        className="w-full overflow-visible"
        style={{ height: chartH }}
        role="img"
        aria-label={t("dash.streak.chartLabel")}
      >
        <defs>
          <linearGradient id="bar-gradient-active" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.95" />
            <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.35" />
          </linearGradient>
          <linearGradient id="bar-gradient-today" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--warning)" stopOpacity="1" />
            <stop offset="100%" stopColor="var(--warning)" stopOpacity="0.5" />
          </linearGradient>
          <linearGradient id="bar-gradient-empty" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--muted-foreground)" stopOpacity="0.2" />
            <stop offset="100%" stopColor="var(--muted-foreground)" stopOpacity="0.06" />
          </linearGradient>
        </defs>

        {activity.map((d, i) => {
          const x = i * (barW + BAR_GAP);
          const isToday = d.date === today;
          const isEmpty = d.count === 0;
          const barH = isEmpty
            ? 4
            : Math.max(8, Math.round((d.count / maxCount) * (barRegionH - 8)));
          const y = barRegionH - barH;
          const fill = isToday
            ? "url(#bar-gradient-today)"
            : isEmpty
            ? "url(#bar-gradient-empty)"
            : "url(#bar-gradient-active)";
          const isHovered = hovered === i;
          const date = new Date(d.date + "T00:00:00Z");
          const dow = date.getUTCDay();
          const showLabel = dow === 1 || dow === 3 || dow === 5 || dow === 0 || isToday;

          return (
            <g key={d.date}>
              {/* Bar rect — grows from its base (transform-only, spring from
                  the live value so re-renders never jump). */}
              <motion.rect
                x={x}
                y={y}
                width={barW}
                height={barH}
                rx={Math.min(3, barW / 2)}
                fill={fill}
                initial={{ opacity: 0, scaleY: 0.25 }}
                animate={{ opacity: isHovered ? 1 : 0.85, scaleY: 1 }}
                transition={{ ...MOTION_SPRING.soft, delay: Math.min(i * 0.02, 0.2) }}
                style={{ transformBox: "fill-box", transformOrigin: "50% 100%" }}
              />

              {/* Day label inside SVG for 100% exact alignment under bar */}
              {showLabel && (
                <text
                  x={x + barW / 2}
                  y={barRegionH + 14}
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight={isToday ? "700" : "500"}
                  fill={isToday ? "var(--warning)" : "var(--muted-foreground)"}
                  opacity={isToday ? 1 : 0.7}
                >
                  {isToday ? "●" : date.toLocaleDateString(lang, { weekday: "narrow", timeZone: "UTC" })}
                </text>
              )}

              {/* Invisible hit target — full pitch (half-gaps included) so
                  there are no dead zones. Hover owns the tooltip on precise
                  pointers; taps own it on touch (tap again to hide). The
                  split matters: a tap emulates mouseenter first, so an
                  untargeted toggle would show-then-hide on every touch. */}
              <rect
                x={Math.max(0, x - BAR_GAP / 2)}
                y={0}
                width={Math.min(barW + BAR_GAP, chartW - Math.max(0, x - BAR_GAP / 2))}
                height={chartH}
                fill="transparent"
                onMouseEnter={() => {
                  if (window.matchMedia("(pointer: fine)").matches) show(i);
                }}
                onMouseLeave={hide}
                onClick={() => {
                  if (window.matchMedia("(pointer: fine)").matches) return;
                  if (hovered === i) hide();
                  else show(i);
                }}
                className="cursor-pointer"
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
});

/* ── Flame badge ──────────────────────────────────────────────────────── */

function FlameCounter({ count, active }: { count: number; active: boolean }) {
  // Static badge shell — only the flame icon itself moves (inside
  // <AnimatedFlame>). Scaling the box breathes the border + shadow and
  // compounds with the flame's sway, which reads as wobble.
  return (
    <div className="flex items-center gap-3">
      <div
        className={cn(
          "size-13 rounded-xl flex items-center justify-center shrink-0 border",
          active
            ? "bg-warning-soft border-warning/30 text-warning shadow-e1"
            : "bg-muted/40 border-border text-muted-foreground/40"
        )}
      >
        <AnimatedFlame active={active} className={cn("size-6", active && "fill-warning/20")} />
      </div>

      <div>
        <motion.div
          key={count}
          initial={{ scale: 0.7, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={MOTION_SPRING.snappy}
          className={cn(
            "text-4xl font-extrabold tabular-nums leading-none tracking-tight",
            active ? "text-foreground" : "text-muted-foreground/40"
          )}
        >
          {count}
        </motion.div>
      </div>
    </div>
  );
}

/** A glanceable seven-day strip. Each dot is a day; its height encodes
 *  activity, today carries a ring. Replaces a full chart on the main card —
 *  the 14-day detail stays one disclosure away. */
const WeeklyActivity = React.memo(function WeeklyActivity({
  activity,
  today,
}: {
  activity: DailyActivity[];
  today: string;
}) {
  const { t } = useI18n();
  const week = activity.slice(-7);
  const max = Math.max(1, ...week.map((d) => d.count));
  return (
    <div className="flex items-end justify-between gap-2" role="img" aria-label={t("dash.streak.weekly")}>
      {week.map((day) => {
        const isToday = day.date === today;
        const height = 8 + Math.round((day.count / max) * 20);
        return (
          <motion.div
            key={day.date}
            initial={{ scaleY: 0.4, opacity: 0 }}
            animate={{ scaleY: 1, opacity: 1 }}
            transition={MOTION_SPRING.soft}
            title={`${day.date}: ${t("dash.streak.questions", { n: day.count })}`}
            style={{ transformOrigin: "50% 100%" }}
            className="flex flex-1 flex-col items-center gap-1.5"
          >
            <div
              className={cn(
                "w-full max-w-8 rounded-full origin-bottom",
                day.count > 0 ? "bg-primary" : "bg-muted",
                isToday && "ring-2 ring-warning ring-offset-2 ring-offset-card",
              )}
              style={{ height }}
            />
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {day.date.slice(-2)}
            </span>
          </motion.div>
        );
      })}
    </div>
  );
});

/* ── StreakCard ────────────────────────────────────────────────────────── */

export const StreakCard = React.memo(function StreakCard() {
  const { t } = useI18n();
  const [data, setData] = React.useState<StreakData>(() => streak.compute());
  const [activity, setActivity] = React.useState<DailyActivity[]>(() =>
    streak.dailyActivity(CHART_DAYS)
  );
  const [goalSettings, setGoalSettings] = React.useState(() => dailyGoal.getSync());
  const [todayCounts, setTodayCounts] = React.useState(() => streak.todayCount());
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [showDetail, setShowDetail] = React.useState(false);

  React.useEffect(() => {
    const refresh = () => {
      setData(streak.compute());
      setActivity(streak.dailyActivity(CHART_DAYS));
      setTodayCounts(streak.todayCount());
    };
    const unsubStreak = streak.subscribe(refresh);
    const unsubGoal = dailyGoal.subscribe(() => setGoalSettings(dailyGoal.getSync()));
    return () => {
      unsubStreak();
      unsubGoal();
    };
  }, []);

  const today = new Date().toISOString().slice(0, 10);
  const target = Math.max(1, goalSettings.target);
  const percentAchieved = Math.round((todayCounts.total / target) * 100);
  const isAchieved = todayCounts.total >= target;
  const remaining = Math.max(0, target - todayCounts.total);
  const todayAccuracy = todayCounts.qbank > 0
    ? Math.round((todayCounts.correct / todayCounts.qbank) * 100)
    : null;
  const milestone = data.current < 7 ? 7 : data.current < 30 ? 30 : data.current < 100 ? 100 : Math.ceil((data.current + 1) / 50) * 50;
  const toMilestone = Math.max(0, milestone - data.current);

  const openGoal = React.useCallback(() => {
    haptic("light");
    setDialogOpen(true);
  }, []);

  const rings: [ActivityRingData, ActivityRingData, ActivityRingData] = React.useMemo(() => {
    return [
      {
        label: t("dash.goal.ringQuestions"),
        current: todayCounts.total,
        target,
        color: "var(--primary)",
        unit: "q",
      },
      {
        label: t("dash.goal.ringCorrect"),
        current: todayCounts.correct,
        target: Math.max(1, todayCounts.total),
        color: "var(--success)",
        unit: "c",
      },
      {
        label: t("dash.goal.ringStreak"),
        current: data.activeToday ? 1 : 0,
        target: 1,
        color: "var(--warning)",
        unit: "d",
      },
    ];
  }, [t, todayCounts, target, data.activeToday]);

  return (
    <OslerCard padding="roomy" className="overflow-hidden">
      {/* Top section: two columns (streak + daily goal). Flat layout on one
          material — no nested translucent panel stacked inside the card. */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center mb-6 pb-6 border-b border-border">
        {/* Left column: Flame + Streak Stats */}
        <div className="lg:col-span-5 flex items-start gap-4 flex-wrap text-start">
          <FlameCounter count={data.current} active={data.activeToday || data.current > 0} />
          <div className="flex flex-col justify-center gap-1 pt-0.5">
            <div className="osler-display text-lg font-bold text-foreground leading-tight flex items-center gap-1.5">
              <span>{t("dash.streak.title")}</span>
              {data.activeToday && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-success bg-success-soft px-2 py-0.5 rounded-full border border-success/30">
                  <CalendarCheck className="size-3" />
                  {t("dash.streak.today")}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <Award className="size-3 text-warning" />
                {t("dash.streak.best", { n: data.longest })}
              </span>
              {todayAccuracy !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t("dash.streak.todayAccuracy", { percent: todayAccuracy })}</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right column: daily goal summary + activity rings (one control) */}
        <div className="lg:col-span-7 flex items-center justify-between sm:justify-end gap-5 py-1">
          <div className="flex flex-col text-start justify-center gap-1">
            <div className="flex items-center gap-1.5">
              <Target className="size-4 text-primary" />
              <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                {t("dash.goal.title")}
              </span>
              {isAchieved && (
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-success bg-success-soft px-1.5 py-0.5 rounded-full border border-success/30">
                  <CheckCircle2 className="size-3" />
                  {t("dash.goal.achieved")}
                </span>
              )}
            </div>

            <div className="text-xl sm:text-2xl font-black tabular-nums tracking-tight text-foreground">
              {todayCounts.total}{" "}
              <span className="text-xs sm:text-sm font-semibold text-muted-foreground">
                / {target} {t("dash.goal.questionsLabel", { n: "" }).trim()}
              </span>
            </div>

            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="font-semibold text-primary-bright tabular-nums">
                {t("dash.goal.percentAchieved", { percent: percentAchieved })}
              </span>
              <span>·</span>
              <button
                type="button"
                onClick={openGoal}
                className="text-xs font-medium text-muted-foreground hover:text-foreground underline underline-offset-4 active:scale-[0.97] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-sm"
              >
                {t("dash.goal.changeGoal")}
              </button>
            </div>
          </div>

          <motion.button
            type="button"
            onClick={openGoal}
            aria-label={t("dash.goal.title")}
            whileHover={{ scale: 1.03 }}
            whileTap={{ scale: 0.97 }}
            transition={MOTION_SPRING.snappy}
            className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <ActivityRings
              rings={rings}
              size={96}
              strokeWidth={8}
              gap={3}
            />
          </motion.button>
        </div>
      </div>

      {/* Motivation + next milestone — a single compact strip, no extra card */}
      <div className="mb-4">
        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
          <span className="font-medium text-foreground">
            {isAchieved
              ? t("dash.goal.achieved")
              : t("dash.streak.motivation", { n: remaining })}
          </span>
          <span className="text-muted-foreground tabular-nums">
            {t("dash.streak.nextMilestone", { n: toMilestone, milestone })}
          </span>
        </div>
        <MetricBar
          label={t("dash.streak.title")}
          value={Math.min(data.current, milestone)}
          max={milestone}
          color="warning"
        />
      </div>

      {/* 48h restore-window indicator when the streak is at risk */}
      <AnimatePresence initial={false}>
        {!data.activeToday && data.current > 0 && data.restoreDeadlineMs != null && (
          <StreakRestoreBanner key="restore" deadline={data.restoreDeadlineMs} />
        )}
      </AnimatePresence>

      {/* Weekly rhythm first; the full chart is one tap away */}
      <div className="flex items-center justify-between mb-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("dash.streak.weekly")}
        </span>
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <TrendingUp className="size-3.5 text-primary" />
          <span className="tabular-nums font-semibold">{t("dash.streak.questions", { n: todayCounts.total })}</span>
          <span>{t("dash.streak.today").toLowerCase()}</span>
        </div>
      </div>

      <WeeklyActivity activity={activity} today={today} />

      <div className="mt-3 flex justify-end">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => { haptic("selection"); setShowDetail((s) => !s); }}
          aria-expanded={showDetail}
          aria-label={t("dash.streak.detail")}
          className="h-7 gap-1.5 px-2 text-[11px] text-muted-foreground"
        >
          <TrendingUp className={cn("size-3.5 transition-transform", showDetail && "rotate-180")} />
          {t("dash.streak.detail")}
        </Button>
      </div>
      <AnimatePresence initial={false}>
        {showDetail && (
          <motion.div
            key="detail"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={MOTION_TRANSITION.quick}
            className="overflow-hidden"
          >
            <ActivityBarChart activity={activity} today={today} />
          </motion.div>
        )}
      </AnimatePresence>

      <DailyGoalDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        currentTarget={goalSettings.target}
      />
    </OslerCard>
  );
});

/* ── 48h restore window ────────────────────────────────────────────────── */

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/**
 * Countdown banner for the 48h streak restore window. Shown while the user
 * has an alive streak but hasn't studied today — drains toward empty as the
 * window closes.
 */
export function StreakRestoreBanner({ deadline }: { deadline: number }) {
  const { t } = useI18n();
  const now = useNow();
  const remainingMs = Math.max(0, deadline - now);
  if (remainingMs <= 0) return null;

  const totalMin = Math.ceil(remainingMs / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const time = h > 0
    ? t("dash.streak.hoursMinutes", { h, m })
    : t("dash.streak.minutesOnly", { m });
  const fraction = Math.max(0.02, Math.min(1, remainingMs / (48 * 3_600_000)));

  return (
    <motion.div
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={MOTION_TRANSITION.normal}
      className="mb-4 rounded-xl border border-warning/30 bg-warning-soft px-3 py-2.5"
    >
      <div className="flex items-center gap-2 text-xs font-semibold text-warning">
        <Hourglass className="size-3.5 shrink-0" />
        <span>{t("dash.streak.riskTitle")}</span>
        <span className="ms-auto tabular-nums">{t("dash.streak.timeLeft", { time })}</span>
      </div>
      <div className="mt-2 h-1 rounded-full bg-warning/20 overflow-hidden">
        <motion.div
          className="h-full w-full rounded-full bg-warning origin-left rtl:origin-right"
          initial={false}
          animate={{ scaleX: fraction }}
          transition={MOTION_TRANSITION.normal}
        />
      </div>
      <p className="mt-1.5 text-[11px] text-warning/80">{t("dash.streak.keepGoing")}</p>
    </motion.div>
  );
}

