"use client";

/**
 * Study tracker — today strip. The mockup's stats row (X of Y done, overall
 * progress bar, n/m to-dos) plus the due-today / overdue counters the
 * calendar lanes generalize. Pure summary — no edits.
 *
 * One cohesive surface (Apple's proximity rule): three read-only stat columns
 * under a shared card border, with the progress bar as the card's footer — it
 * measures the very numbers above it, so they live in the same frame instead
 * of floating tiles. Colour lives only on the icons; the values stay in
 * foreground type so the numbers remain legible in every theme.
 */

import { AlertTriangle, CalendarArrowUp, CalendarClock, ListTodo, TrendingUp } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import type { TrackerItem } from "@/lib/osler/tracker";
import { dueBucket, formatDate, parseDueDate, todayLocal } from "@/lib/osler/tracker";
import { cn } from "@/lib/utils";
import { MetricBar } from "@/components/osler/ui-primitives";

type StatColor = "primary" | "success" | "warning" | "destructive" | "info";

const STAT_ICON_COLOR: Record<StatColor, string> = {
  primary: "text-primary-bright",
  success: "text-success",
  warning: "text-warning",
  destructive: "text-destructive",
  info: "text-info",
};

function StatCell({
  icon: Icon,
  label,
  value,
  color,
  className,
}: {
  icon: typeof TrendingUp;
  label: string;
  value: string;
  color: StatColor;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <Icon className={cn("size-4 shrink-0", STAT_ICON_COLOR[color])} aria-hidden />
      <div className="leading-none">
        <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{label}</div>
        <div className="mt-1 text-lg font-bold tabular-nums text-foreground">{value}</div>
      </div>
    </div>
  );
}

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
  const unscheduled = items.filter((i) => !i.dueDate && i.status !== "done").length;
  const nextDue = items.map((i) => i.dueDate).filter((d): d is string => !!d && d > today).sort()[0] ?? null;

  return (
    <section
      aria-label={t("studyTracker.stats.progress")}
      className="rounded-xl border border-border bg-card p-3"
    >
      {/* Compact daily-goal band: every figure on one line when it fits,
          facts and progress folding under on a phone. */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
        <StatCell
          icon={TrendingUp}
          label={t("studyTracker.stats.tasksDone")}
          value={`${doneItems}/${items.length}`}
          color={items.length > 0 && doneItems === items.length ? "success" : "primary"}
        />
        <StatCell
          icon={CalendarClock}
          label={t("studyTracker.stats.dueToday")}
          value={String(dueToday)}
          color={dueToday > 0 ? "warning" : "info"}
        />
        <StatCell
          icon={AlertTriangle}
          label={t("studyTracker.stats.overdue")}
          value={String(overdue)}
          color={overdue > 0 ? "destructive" : "info"}
        />

        {/* Bar and counter sit together so the number always reads next to
            the fill it describes; planning facts ride the same line from lg. */}
        <div className="order-last w-full border-t border-border pt-2.5 sm:order-none sm:ms-auto sm:w-auto sm:border-0 sm:pt-0">
          <div className="flex items-center gap-3">
            <MetricBar
              value={pct}
              label={t("studyTracker.stats.progress")}
              color={pct >= 100 && items.length > 0 ? "success" : "primary"}
              className="w-28 sm:w-36"
            />
            <span className="shrink-0 text-xs font-semibold tabular-nums text-muted-foreground">
              {doneTodos}/{todos} {t("studyTracker.stats.todos")}
            </span>
            {(unscheduled > 0 || nextDue) && (
              <span className="hidden items-center gap-x-4 lg:flex">
                {unscheduled > 0 && (
                  <Fact icon={ListTodo} label={t("studyTracker.strip.unscheduled")} value={String(unscheduled)} />
                )}
                {nextDue && (
                  <Fact icon={CalendarArrowUp} label={t("studyTracker.strip.next")} value={formatDate(parseDueDate(nextDue))} />
                )}
              </span>
            )}
          </div>
          {(unscheduled > 0 || nextDue) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 sm:hidden">
              {unscheduled > 0 && (
                <Fact icon={ListTodo} label={t("studyTracker.strip.unscheduled")} value={String(unscheduled)} />
              )}
              {nextDue && <Fact icon={CalendarArrowUp} label={t("studyTracker.strip.next")} value={formatDate(parseDueDate(nextDue))} />}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/** A tiny labelled figure on the progress footer. */
function Fact({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof ListTodo;
  label: string;
  value: string;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <Icon className="size-3 shrink-0" aria-hidden />
      {label} <span className="font-semibold tabular-nums text-foreground">{value}</span>
    </span>
  );
}
