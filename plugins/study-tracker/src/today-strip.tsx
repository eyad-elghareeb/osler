"use client";

/**
 * Study tracker — today strip. Same visual language as the QBank tracker
 * tab: a row of compact StatTiles, closed out by a daily-goal-style card
 * carrying the Apple Fitness progress rings for tasks / to-dos / schedule
 * catch-up. Pure summary — no edits.
 */

import { AlertTriangle, CalendarArrowUp, CalendarClock, ListTodo, ListChecks } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import type { TrackerItem } from "@plugins/study-tracker/src/lib";
import { dueBucket, formatDate, parseDueDate, todayLocal } from "@plugins/study-tracker/src/lib";
import { StatTile } from "@/components/osler/ui-primitives";
import { ActivityRings, type ActivityRingData } from "@/components/osler/activity-rings";
import { cn } from "@/lib/utils";

export function TodayStrip({
  items,
  doneItems,
}: {
  items: TrackerItem[];
  doneItems: number;
}) {
  const { t } = useI18n();
  const today = todayLocal();

  const dueTodayItems = items.filter((i) => i.dueDate === today);
  const dueToday = dueTodayItems.length;
  const dueTodayDone = dueTodayItems.filter((i) => i.status === "done").length;
  const overdue = items.filter((i) => i.dueDate != null && dueBucket(i.dueDate, today) === "overdue").length;
  const todos = items.reduce((sum, i) => sum + i.todos.length, 0);
  const doneTodos = items.reduce((sum, i) => sum + i.todos.filter((x) => x.done).length, 0);
  const unscheduled = items.filter((i) => !i.dueDate && i.status !== "done").length;
  const nextDue = items.map((i) => i.dueDate).filter((d): d is string => !!d && d > today).sort()[0] ?? null;
  const allDone = items.length > 0 && doneItems === items.length;

  const rings: [ActivityRingData, ActivityRingData, ActivityRingData] = [
    {
      label: t("studyTracker.stats.tasksDone"),
      current: doneItems,
      target: items.length,
      color: "var(--primary)",
      displayValue: `${doneItems}/${items.length}`,
    },
    {
      label: t("studyTracker.stats.todos"),
      current: doneTodos,
      target: todos,
      color: "var(--success)",
      displayValue: `${doneTodos}/${todos}`,
    },
    {
      label: t("studyTracker.strip.catchUp"),
      current: dueTodayDone,
      target: dueToday,
      color: "var(--warning)",
      displayValue: `${dueTodayDone}/${dueToday}`,
    },
  ];

  return (
    <section aria-label={t("studyTracker.stats.progress")} className="grid grid-cols-2 gap-3 md:grid-cols-5">
      <StatTile
        label={t("studyTracker.stats.tasksDone")}
        value={`${doneItems}/${items.length}`}
        icon={ListChecks}
        color={allDone ? "success" : "primary"}
      />
      <StatTile
        label={t("studyTracker.stats.dueToday")}
        value={dueToday}
        icon={CalendarClock}
        color={dueToday > 0 ? "warning" : "info"}
      />
      <StatTile
        label={t("studyTracker.stats.overdue")}
        value={overdue}
        icon={AlertTriangle}
        color={overdue > 0 ? "destructive" : "info"}
        className="col-span-2 md:col-span-1"
      />

      {/* Daily-goal-style ring card: the three progress arcs the tracker
          tracks, with the planning facts riding beside them. */}
      <div
        className={cn(
          "col-span-2 flex items-center justify-between gap-4",
          "rounded-xl border border-border bg-card p-4",
        )}
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <ListTodo className="size-4 text-primary" aria-hidden />
            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              {t("studyTracker.stats.progress")}
            </span>
          </div>
          <div className="text-xl font-black tabular-nums tracking-tight text-foreground">
            {doneTodos}{" "}
            <span className="text-xs font-semibold text-muted-foreground">/ {todos} {t("studyTracker.stats.todos")}</span>
          </div>
          {(unscheduled > 0 || nextDue) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {unscheduled > 0 && (
                <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                  <ListTodo className="size-3 shrink-0" aria-hidden />
                  {t("studyTracker.strip.unscheduled")} <span className="font-semibold tabular-nums text-foreground">{unscheduled}</span>
                </span>
              )}
              {nextDue && (
                <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                  <CalendarArrowUp className="size-3 shrink-0" aria-hidden />
                  {t("studyTracker.strip.next")} <span className="font-semibold tabular-nums text-foreground">{formatDate(parseDueDate(nextDue))}</span>
                </span>
              )}
            </div>
          )}
        </div>
        <ActivityRings rings={rings} size={84} strokeWidth={8} gap={3} className="shrink-0" />
      </div>
    </section>
  );
}
