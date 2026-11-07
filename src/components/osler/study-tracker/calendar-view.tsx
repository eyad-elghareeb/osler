"use client";

/**
 * Study tracker — calendar view. A compact month grid (6 weeks × 7 days)
 * with each scheduled card as a chip; drag a chip onto a day to
 * reschedule. Starts on Sunday per the mockup's locale-neutral grid; RTL
 * just mirrors with `dir` from the wrapper (grid stays LTR like a real
 * calendar). Unscheduled cards surface in a side rail to drag from.
 */

import * as React from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import {
  type TrackerBoard,
  type TrackerItem,
  type TrackerSelectOption,
  localeWeekStart,
  monthGrid,
  parseDueDate,
  todayLocal,
} from "@/lib/osler/tracker";
import { colorSoft, colorVar } from "./color-token";

interface CalendarViewProps {
  board: TrackerBoard;
  items: TrackerItem[];
  subjectById: Map<string, TrackerSelectOption>;
  onOpenItem: (id: string) => void;
  onSchedule: (itemId: string, dueDate: string | null) => void;
}

export function CalendarView({ board, items, subjectById, onOpenItem, onSchedule }: CalendarViewProps) {
  const { t } = useI18n();
  const now = React.useMemo(() => new Date(), []);
  const [month, setMonth] = React.useState({ y: now.getFullYear(), m: now.getMonth() });
  const today = todayLocal();
  /** First column matches the user's locale (Mon for most of Europe, Sun for
   *  the US, Sat for some locales) so the schedule reads like their paper
   *  calendar — the grid itself stays locale-mirrored via `dir`. */
  const weekStart = React.useMemo(() => localeWeekStart(), []);

  const weeks = React.useMemo(() => monthGrid(month.y, month.m, weekStart), [month.y, month.m, weekStart]);
  const scheduled = items.filter((i) => i.dueDate);
  const unscheduled = items.filter((i) => !i.dueDate && i.status !== "done");
  const byDate = React.useMemo(() => {
    const map = new Map<string, TrackerItem[]>();
    for (const item of scheduled) {
      const list = map.get(item.dueDate!) ?? [];
      list.push(item);
      map.set(item.dueDate!, list);
    }
    return map;
  }, [scheduled]);

  /* chip drag: held item + hovered ISO date highlight, no ghost chip —
     the source chip goes hollow and the drop happens where the pointer is. */
  const [drag, setDrag] = React.useState<string | null>(null);
  const [overDate, setOverDate] = React.useState<string | null>(null);
  /** Timestamp of the last successful reschedule; a click that follows a
      drop within 300ms is the browser's post-drag click, not an open. */
  const lastDrop = React.useRef(0);

  const openChecked = (itemId: string) => {
    if (Date.now() - lastDrop.current < 300) return;
    onOpenItem(itemId);
  };

  /* Drag/schedule loops read items through a ref so the effect below doesn't
     re-register (and the same-date guard doesn't go stale) mid-drag. */
  const itemsRef = React.useRef(items);
  itemsRef.current = items;

  const monthLabel = new Date(month.y, month.m, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });

  const shiftMonth = (delta: number) => {
    haptic("selection");
    let m = month.m + delta;
    let y = month.y;
    if (m < 0) { m = 11; y -= 1; }
    if (m > 11) { m = 0; y += 1; }
    setMonth({ y, m });
  };

  const goToday = () => {
    haptic("selection");
    setMonth({ y: now.getFullYear(), m: now.getMonth() });
  };

  React.useEffect(() => {
    if (!drag) return;
    const end = (e: PointerEvent) => {
      const el = (e.target as HTMLElement).closest?.("[data-date]");
      const date = (el as HTMLElement | null)?.dataset?.date ?? null;
      if (date && drag) {
        // Dropping on the same date is a no-op: no updatedAt bump, no sync.
        const current = itemsRef.current.find((i) => i.id === drag)?.dueDate ?? null;
        if (date !== current) {
          haptic("success");
          lastDrop.current = Date.now();
          onSchedule(drag, date);
        }
      }
      setDrag(null);
      setOverDate(null);
    };
    const move = (e: PointerEvent) => {
      const el = (e.target as HTMLElement).closest?.("[data-date]");
      setOverDate(((el as HTMLElement | null)?.dataset?.date) ?? null);
    };
    const cancel = () => {
      setDrag(null);
      setOverDate(null);
    };
    window.addEventListener("pointerup", end);
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("pointercancel", cancel);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointercancel", cancel);
    };
     
  }, [drag, onSchedule]);

  const dowLabels = Array.from({ length: 7 }, (_, i) =>
    new Date(2024, 0, 7 + weekStart + i).toLocaleDateString(undefined, { weekday: "narrow" }),
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
      <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-border bg-card p-3">
        <div className="mb-2 flex items-center justify-between gap-1">
          <button type="button" onClick={() => shiftMonth(-1)} className="size-8 rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" aria-label={t("studyTracker.calendar.prev")}><ChevronLeft className="size-4 rtl-flip-x" /></button>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold tabular-nums">{monthLabel}</h3>
            {(month.m !== now.getMonth() || month.y !== now.getFullYear()) && (
              <button
                type="button"
                onClick={goToday}
                className="rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-accent hover:text-foreground"
              >
                {t("studyTracker.calendar.today")}
              </button>
            )}
          </div>
          <button type="button" onClick={() => shiftMonth(1)} className="size-8 rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" aria-label={t("studyTracker.calendar.next")}><ChevronRight className="size-4 rtl-flip-x" /></button>
        </div>
        <div className="grid grid-cols-7 gap-px pb-1 text-center text-[11px] font-medium uppercase text-muted-foreground">
          {dowLabels.map((d, i) => <span key={i}>{d}</span>)}
        </div>
        <div className="grid flex-1 grid-cols-7 grid-rows-6 gap-px overflow-hidden rounded-lg bg-border">
          {weeks.map((iso, idx) => {
            const other = new Date(`${iso}T00:00`).getMonth() !== month.m;
            const dayItems = byDate.get(iso) ?? [];
            const isToday = iso === today;
            const isOver = overDate === iso && !!drag;
            return (
              <div
                key={idx}
                data-date={iso}
                className={cn(
                  "min-h-12 overflow-hidden p-1 sm:min-h-14",
                  other ? "bg-muted/30 text-muted-foreground/50" : "bg-card",
                  isOver && "bg-primary/10 ring-1 ring-inset ring-primary",
                )}
              >
                <span className={cn("mb-0.5 block text-start text-[11px] tabular-nums", isToday && "font-bold text-primary-bright")}>
                  {parseDueDate(iso).getDate()}
                </span>
                <div className="flex flex-col gap-0.5">
                  {dayItems.slice(0, 3).map((item) => (
                    <CalendarChip
                      key={item.id}
                      item={item}
                      board={board}
                      subjectById={subjectById}
                      dragged={drag === item.id}
                      onOpen={() => openChecked(item.id)}
                      onDragStart={() => setDrag(item.id)}
                    />
                  ))}
                  {dayItems.length > 3 && <span className="text-[11px] text-muted-foreground">+{dayItems.length - 3}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Unscheduled rail */}
      <aside className="flex w-full shrink-0 flex-col rounded-xl border border-border bg-muted/30 p-3 lg:w-64" aria-label={t("studyTracker.calendar.rail")}>
        <h4 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("studyTracker.calendar.rail")}
          {unscheduled.length > 0 && <span className="tabular-nums opacity-70">{unscheduled.length}</span>}
        </h4>
        <div className="flex flex-col gap-1.5 overflow-y-auto">
          {unscheduled.length === 0 && (
            <p className="py-4 text-center text-xs text-muted-foreground">{t("studyTracker.calendar.railEmpty")}</p>
          )}
          {unscheduled.map((item) => (
            <button
              key={item.id}
              type="button"
              onPointerDown={(e) => {
                if (e.pointerType === "mouse" && e.button !== 0) return;
                e.preventDefault();
                haptic("light");
                setDrag(item.id);
              }}
              onClick={() => openChecked(item.id)}
              className={cn(
                "truncate rounded-md border border-border bg-card px-2 py-1.5 text-start text-xs transition-shadow",
                drag === item.id ? "border-primary opacity-50" : "hover:border-primary/40 hover:shadow-e1",
              )}
            >
              {item.title}
            </button>
          ))}
        </div>
        <p className="mt-2 text-[11px] leading-snug text-muted-foreground">{t("studyTracker.calendar.hint")}</p>
      </aside>
    </div>
  );
}

function CalendarChip({
  item,
  board,
  subjectById,
  dragged,
  onOpen,
  onDragStart,
}: {
  item: TrackerItem;
  board: TrackerBoard;
  subjectById: Map<string, TrackerSelectOption>;
  dragged: boolean;
  onOpen: () => void;
  onDragStart: () => void;
}) {
  const subject = item.subjectId ? subjectById.get(item.subjectId) : null;
  const accent = subject?.color ?? "primary";
  const done = item.status === "done";
  void board;
  return (
    <button
      type="button"
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        e.preventDefault();
        onDragStart();
      }}
      onClick={() => {
        if (!dragged) onOpen();
      }}
      className={cn(
        "truncate rounded px-1 py-0.5 text-start text-[11px] font-medium text-foreground transition-opacity hover:opacity-80",
        dragged && "opacity-40",
        done && "line-through opacity-60",
      )}
      style={{ backgroundColor: colorSoft(accent) }}
      title={item.title}
    >
      <span
        className="me-1 inline-block size-1.5 rounded-full align-middle"
        style={{ backgroundColor: colorVar(accent) }}
        aria-hidden
      />
      {item.title}
    </button>
  );
}
