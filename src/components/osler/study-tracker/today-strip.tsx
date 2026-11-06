"use client";

/**
 * Study tracker — today strip. The mockup's stats row (X of Y done, overall
 * progress bar, n/m to-dos) plus the due-today / overdue counters the
 * calendar lanes generalize. Pure summary — no edits.
 */

import { AlertTriangle, CalendarClock, TrendingUp } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import type { TrackerItem } from "@/lib/osler/tracker";
import { dueBucket, todayLocal } from "@/lib/osler/tracker";
import { StatTile } from "@/components/osler/ui-primitives";

export function TodayStrip({
  items,
  doneItems,
}: {
  items: TrackerItem[];
  doneItems: number;
}) {
  const { t } = useI18n();
  const today = todayLocal();

  const dueToday = items.filter((i) => i.dueDate === today).length;
  const overdue = items.filter((i) => i.dueDate != null && dueBucket(i.dueDate, today) === "overdue").length;
  const todos = items.reduce((sum, i) => sum + i.todos.length, 0);
  const doneTodos = items.reduce((sum, i) => sum + i.todos.filter((x) => x.done).length, 0);
  const pct = todos > 0 ? Math.round((doneTodos / todos) * 100) : doneItems > 0 ? 100 : 0;

  return (
    <div className="flex flex-wrap items-stretch gap-3">
      <StatTile
        compact
        label={t("studyTracker.stats.tasksDone")}
        value={`${doneItems}/${items.length}`}
        icon={TrendingUp}
        color={doneItems === items.length && items.length > 0 ? "success" : "primary"}
      />
      <StatTile
        compact
        label={t("studyTracker.stats.dueToday")}
        value={dueToday}
        icon={CalendarClock}
        color={dueToday > 0 ? "warning" : "info"}
      />
      <StatTile
        compact
        label={t("studyTracker.stats.overdue")}
        value={overdue}
        icon={AlertTriangle}
        color={overdue > 0 ? "destructive" : "info"}
      />
      <div className="flex min-w-52 flex-1 flex-col justify-center gap-1.5 rounded-xl border border-border bg-card p-3.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            {t("studyTracker.stats.progress")}
          </span>
          <span className="text-xs font-semibold tabular-nums text-muted-foreground">
            {doneTodos}/{todos} {t("studyTracker.stats.todos")}
          </span>
        </div>
        <div
          className="h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="h-full rounded-full bg-success transition-[width] duration-200" style={{ width: `${pct}%` }} />
        </div>
      </div>
    </div>
  );
}
