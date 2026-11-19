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
import { SparkTrend, defaultSparkDelta } from "@/components/osler/analytics-spark";

const percentDeltaFormatter = (first: number, last: number) =>
  `${defaultSparkDelta(first, last)}%`;
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { OslerCard, MetricBar } from "@/components/osler/ui-primitives";
import { FadeIn } from "@/components/osler/motion-primitives";
import { todayLocal } from "@/lib/osler/tracker/logic";
import type { LucideIcon } from "lucide-react";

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
      <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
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
  const { t } = useI18n();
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

  const hasAnything = weekMinutes.some((m) => m > 0) || accuracy.length > 0 || dueTasks > 0;
  if (!hasAnything) return null;

  const peak = Math.max(60, ...weekMinutes);

  return (
    <FadeIn y={8} delay={0.08} data-walkthrough="dash-insights">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 mb-6">
        {weekMinutes.some((m) => m > 0) && (
          <Widget icon={Clock} label={t("dash.insight.studyTime")}>
            <div className="text-xl font-bold tabular-nums text-foreground">{studyMinutes}<span className="ms-1 text-xs font-medium text-muted-foreground">{t("dash.insight.minutes")}</span></div>
            <MetricBar label={t("dash.insight.studyTime")} value={studyMinutes} max={peak * 7} color="primary" />
          </Widget>
        )}
        {accuracy.length > 0 && (
          <Widget icon={TrendingUp} label={t("dash.insight.accuracy")} onClick={() => navigate("profile")}>
            <div className="flex items-center gap-2">
              <span className="text-xl font-bold tabular-nums text-foreground">{accuracy[accuracy.length - 1]}%</span>
              {accuracy.length > 1 && (
                <SparkTrend
                  data={accuracy}
                  width={72}
                  height={28}
                  showDelta
                  deltaFormatter={percentDeltaFormatter}
                />
              )}
            </div>
          </Widget>
        )}
        {dueTasks > 0 && (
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
