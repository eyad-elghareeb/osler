"use client";

/**
 * Three tiny, glanceable widgets built entirely from in-memory study data:
 * weekly study time, a real accuracy trend and outstanding tracker tasks.
 * Each widget is self-limiting and hides itself when there is nothing to say.
 */

import * as React from "react";
import { Clock, TrendingUp, ListTodo } from "lucide-react";
import { storage, tracker, sessions } from "@/lib/osler/storage";
import { summarizeMetrics } from "@/lib/osler/metrics";
import { SparkTrend, TrendArea, defaultSparkDelta } from "@/components/osler/analytics-spark";
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { OslerCard } from "@/components/osler/ui-primitives";
import { FadeIn } from "@/components/osler/motion-primitives";
import { todayLocal } from "@plugins/study-tracker/src/lib/logic";
import { cn } from "@/lib/utils";
import type { LucideIcon } from "lucide-react";
import { formatPercent } from "@/lib/number-format";

interface DashboardInsightsProps {
  progressRev: number;
}

function Widget({
  icon: Icon,
  label,
  children,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  children: React.ReactNode;
  onClick?: () => void;
}) {
  return (
    <OslerCard padding="compact" className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
        <Icon className="size-3.5 text-primary" />
        <span className="truncate">{label}</span>
      </div>
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className="min-w-0 rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {children}
        </button>
      ) : children}
    </OslerCard>
  );
}

export function DashboardInsights({ progressRev }: DashboardInsightsProps) {
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();

  const { studyMinutes, weekMinutes } = React.useMemo(() => {
    void progressRev;
    const byDay = summarizeMetrics(storage.allRecords()).byDay.slice(-7);
    return {
      studyMinutes: Math.round(byDay.reduce((sum, day) => sum + day.minutes, 0)),
      weekMinutes: byDay.map((day) => day.minutes),
    };
  }, [progressRev]);

  const accuracy = React.useMemo(() => {
    void progressRev;
    // sessions.list() is newest-first; SparkTrend and the "current" value
    // need oldest-first.
    return sessions.list()
      .filter((s) => s.completedAt && s.answeredCount > 0)
      .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))
      .slice(-10)
      .map((s) => Math.round((s.correctCount / s.answeredCount) * 100));
  }, [progressRev]);

  const dueTasks = React.useMemo(() => {
    void progressRev;
    const today = todayLocal();
    return tracker.liveRecords("it-").filter(
      (r): r is Extract<typeof r, { dueDate: string | null }> =>
        "dueDate" in r && r.status !== "done" && r.dueDate != null && r.dueDate <= today,
    ).length;
  }, [progressRev]);

  const showStudy = weekMinutes.some((m) => m > 0);
  const showAccuracy = accuracy.length > 0;
  const showTasks = dueTasks > 0;
  const visibleCount = Number(showStudy) + Number(showAccuracy) + Number(showTasks);
  if (visibleCount === 0) return null;
  // A fixed 3-column grid left an empty gap whenever only two widgets had
  // data (the common case before a student has tracked tasks or study time).
  // Columns key off the section's own width (@container in dashboard.tsx):
  // an S insights card stacks its widgets instead of crushing three across.
  const gridCols = visibleCount === 1 ? "" : visibleCount === 2 ? "@[20rem]:grid-cols-2" : "@[20rem]:grid-cols-2 @[36rem]:grid-cols-3";

  // Accuracy deltas are percentage POINTS, not relative percent. The old
  // formatter appended "%" to a point difference (80→85 read "+5%").
  const pointDeltaFormatter = (first: number, last: number) =>
    t("dash.insight.deltaPoints", { n: defaultSparkDelta(first, last) });

  return (
    <FadeIn y={8} delay={0.08} data-walkthrough="dash-insights">
      <div className={cn("grid grid-cols-1 gap-3 mb-6", gridCols)}>
        {showStudy && (
          <Widget icon={Clock} label={t("dash.insight.studyTime")}>
            <div className="text-xl font-bold tabular-nums text-foreground">{studyMinutes}<span className="ms-1 text-xs font-medium text-muted-foreground">{t("dash.insight.minutes")}</span></div>
            <TrendArea
              data={weekMinutes}
              width={160}
              height={34}
              tone="neutral"
              ariaLabel={t("dash.insight.studyCurve")}
              highlightLast={false}
              className="mt-1"
            />
          </Widget>
        )}
        {showAccuracy && (
          <Widget icon={TrendingUp} label={t("dash.insight.accuracy")} onClick={() => navigate("profile")}>
            <div className="flex items-center gap-2">
              <span className="text-xl font-bold tabular-nums text-foreground">{formatPercent(lang, accuracy[accuracy.length - 1])}</span>
              {accuracy.length > 1 && (
                <SparkTrend
                  data={accuracy}
                  width={104}
                  height={34}
                  showDelta
                  deltaFormatter={pointDeltaFormatter}
                />
              )}
            </div>
          </Widget>
        )}
        {showTasks && (
          <Widget icon={ListTodo} label={t("dash.insight.tasks")} onClick={() => navigate("study-tracker")}>
            <div className="text-xl font-bold tabular-nums text-foreground">
              {t("dash.insight.tasksCount", { n: dueTasks })}
            </div>
          </Widget>
        )}
      </div>
    </FadeIn>
  );
}
