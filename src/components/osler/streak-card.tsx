"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { TrendingUp, CalendarCheck, Hourglass, Target, CheckCircle2, Award } from "lucide-react";
import { streak, dailyGoal, type StreakData, type DailyActivity } from "@/lib/osler/storage";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { OslerCard, MetricBar, SegmentedControl } from "./ui-primitives";
import { TrendArea } from "@/components/osler/analytics-spark";
import { AnimatedFlame } from "./animated-icons";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";
import { ActivityRings, type ActivityRingData } from "./activity-rings";
import { DailyGoalDialog } from "./daily-goal-dialog";


/** The curve covers 14 days so both toggle states share one fetch. */
const CHART_DAYS = 14;

function FlameCounter({ count, active }: { count: number; active: boolean }) {
  // Static badge shell — only the flame icon itself moves (inside
  // <AnimatedFlame>). Scaling the box breathes the border + shadow and
  // compounds with the flame's sway, which reads as wobble.
  return (
    <div className="flex items-center gap-3">
      <div
        className={cn(
          "size-11 @[20rem]:size-13 rounded-xl flex items-center justify-center shrink-0 border",
          active
            ? "bg-warning-soft border-warning/30 text-warning shadow-e1"
            : "bg-muted/40 border-border text-muted-foreground/40"
        )}
      >
        <AnimatedFlame active={active} className={cn("size-6", active && "fill-warning/20")} />
      </div>

      <div>
        <Motion.div
          key={count}
          initial={{ scale: 0.7, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={MOTION_SPRING.snappy}
          className={cn(
            "text-3xl @[20rem]:text-4xl font-extrabold tabular-nums leading-none tracking-tight",
            active ? "text-foreground" : "text-muted-foreground/40"
          )}
        >
          {count}
        </Motion.div>
      </div>
    </div>
  );
}

/** One curve for the activity rhythm, with a 7d / 14d toggle. Replaces the
 *  old weekly mini-bars + hidden 14-day chart — two idioms for one series. */
const ActivityCurve = React.memo(function ActivityCurve({
  activity,
  today,
}: {
  activity: DailyActivity[];
  today: string;
}) {
  const { t } = useI18n();
  const [days, setDays] = React.useState<"7" | "14">("7");
  const shown = React.useMemo(() => activity.slice(-Number(days)), [activity, days]);
  const data = shown.map((d) => d.count);
  const hasData = data.some((n) => n > 0);
  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {days === "7" ? t("dash.streak.days7") : t("dash.streak.days14")}
        </span>
        <SegmentedControl<"7" | "14">
          label={t("dash.streak.activityRange")}
          value={days}
          options={[
            { value: "7", label: t("dash.streak.days7") },
            { value: "14", label: t("dash.streak.days14") },
          ]}
          onChange={(next) => { haptic("selection"); setDays(next); }}
        />
      </div>
      {hasData ? (
        <TrendArea
          data={data}
          width={280}
          height={72}
          tone="neutral"
          ariaLabel={t(days === "7" ? "dash.streak.chartLabel7" : "dash.streak.chartLabel14")}
        />
      ) : (
        <p className="py-4 text-center text-xs text-muted-foreground">{t("dash.streak.noActivity")}</p>
      )}
      <div className="mt-1 flex justify-between text-2xs text-muted-foreground tabular-nums">
        <span>{shown[0]?.date.slice(-2)}</span>
        <span className="text-warning">{t("dash.streak.today")} · {today.slice(-2)}</span>
      </div>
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
  // The dialog grows out of the control that opened it (apple-design §7). The
  // ref is passed explicitly rather than looked up in the DOM, which breaks as
  // soon as two surfaces are open at once.
  const goalTriggerRef = React.useRef<HTMLButtonElement>(null);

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
    <OslerCard padding="roomy" className="overflow-hidden @max-[20rem]:p-4">
      {/* Top section: two columns (streak + daily goal). Flat layout on one
          material — no nested translucent panel stacked inside the card. */}
      <div className="grid grid-cols-1 @[42rem]:grid-cols-12 gap-4 @[42rem]:gap-6 items-center mb-6 pb-6 border-b border-border">
        {/* Left column: Flame + Streak Stats */}
        <div className="@[42rem]:col-span-5 flex items-start gap-4 flex-wrap text-start">
          <FlameCounter count={data.current} active={data.activeToday || data.current > 0} />
          <div className="flex flex-col justify-center gap-1 pt-0.5">
            <div className="osler-display-bold text-lg font-bold text-foreground leading-tight flex items-center gap-1.5">
              <span>{t("dash.streak.title")}</span>
              {data.activeToday && (
                <span className="inline-flex items-center gap-1 text-2xs font-semibold text-success bg-success-soft px-2 py-0.5 rounded-full border border-success/30">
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
        <div className="@[42rem]:col-span-7 flex items-center justify-between @[42rem]:justify-end gap-3 @[24rem]:gap-5 py-1">
          <div className="flex flex-col text-start justify-center gap-1">
            <div className="flex items-center gap-1.5">
              <Target className="size-4 text-primary" />
              <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                {t("dash.goal.title")}
              </span>
              {isAchieved && (
                <span className="inline-flex items-center gap-1 text-2xs font-bold text-success bg-success-soft px-1.5 py-0.5 rounded-full border border-success/30">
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

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span className="font-semibold text-primary-bright tabular-nums">
                {t("dash.goal.percentAchieved", { percent: percentAchieved })}
              </span>
              <span>·</span>
              {/* 44px finger target; the negative margins keep the text row
                  (and the card) exactly where the 16px text button sat. */}
              <button
                ref={goalTriggerRef}
                type="button"
                onClick={openGoal}
                className="-mx-2 -my-3.5 inline-flex min-h-11 items-center px-2 text-xs font-medium text-muted-foreground hover:text-foreground underline underline-offset-4 active:scale-[0.97] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-sm"
              >
                {t("dash.goal.changeGoal")}
              </button>
            </div>
          </div>

          <Motion.button
            type="button"
            onClick={openGoal}
            aria-label={t("dash.goal.title")}
            whileHover={{ scale: 1.03 }}
            whileTap={{ scale: 0.97 }}
            transition={MOTION_SPRING.snappy}
            className="shrink-0 rounded-full @max-[14rem]:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <ActivityRings
              rings={rings}
              size={96}
              strokeWidth={8}
              gap={3}
            />
          </Motion.button>
        </div>
      </div>

      {/* Motivation + next milestone — a single compact strip, no extra card */}
      <div className="mb-4 @max-[18rem]:hidden">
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

      {/* One curve for the rhythm — 7d / 14d in place. No second chart. */}
      <div className="mb-3 flex items-center justify-between gap-2 @max-[18rem]:hidden">
        <div className="flex items-center gap-1 text-2xs text-muted-foreground">
          <TrendingUp className="size-3.5 text-primary" />
          <span className="tabular-nums font-semibold">{t("dash.streak.questions", { n: todayCounts.total })}</span>
          <span>{t("dash.streak.today").toLowerCase()}</span>
        </div>
      </div>

      <div className="@max-[18rem]:hidden"><ActivityCurve activity={activity} today={today} /></div>

      <DailyGoalDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        currentTarget={goalSettings.target}
        anchorRef={goalTriggerRef}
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
    <Motion.div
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
        <Motion.div
          className="h-full w-full rounded-full bg-warning origin-left rtl:origin-right"
          initial={false}
          animate={{ scaleX: fraction }}
          transition={MOTION_TRANSITION.normal}
        />
      </div>
      <p className="mt-1.5 text-2xs text-warning/80">{t("dash.streak.keepGoing")}</p>
    </Motion.div>
  );
}

