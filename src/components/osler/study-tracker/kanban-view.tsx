"use client";

/**
 * Study tracker — kanban view. Lanes from the board's group-by (status /
 * subject / due bucket / any custom field), cards draggable across lanes
 * with pointer capture (works on touch, unlike HTML5 drag).
 *
 * Drop semantics per the mockup: dragging to a status lane doesn't just set
 * the status — →Done ticks every to-do, →Not started unticks them all,
 * →In progress starts the first one. `applyStatusDrop` owns that logic.
 */

import * as React from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Plus } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING } from "@/lib/osler/motion";
import {
  type DueBucket,
  type TrackerBoard,
  type TrackerGroupBy,
  type TrackerItem,
  type TrackerLane,
  type TrackerSelectOption,
  type TrackerStatus,
  addDays,
  groupItems,
  groupLanes,
  laneOf,
  sortLaneItems,
  todayLocal,
} from "@/lib/osler/tracker";
import { KanbanCard } from "./kanban-card";
import { colorVar } from "./color-token";

/** What a lane means when something is dropped in it (or created in it). */
export interface LaneDrop {
  status?: TrackerStatus;
  subjectId?: string | null;
  optionId?: string;
  fieldId?: string;
  /** Due-date assignment: an exact date, or null to clear. */
  dueDate?: string | null;
}

interface PointerDragState {
  itemId: string;
  /** Grab offset so the ghost appears exactly where the card was. */
  grabX: number;
  grabY: number;
}

/** Armed on pointerdown; a real drag activates only after the finger moves
 *  DRAG_ARM_PX so plain taps never flash the ghost, and touch gestures that
 *  the browser claims for scrolling pointercancel back to a no-op. */
interface PointerPressState {
  itemId: string;
  startX: number;
  startY: number;
  grabX: number;
  grabY: number;
}

const DRAG_ARM_PX = 6;

interface KanbanViewProps {
  board: TrackerBoard;
  items: TrackerItem[];
  groupBy: TrackerGroupBy;
  subjectById: Map<string, TrackerSelectOption>;
  onOpenItem: (id: string) => void;
  onCreateInLane: (drop: LaneDrop) => void;
  onDrop: (itemId: string, laneKey: string) => void;
}

export function KanbanView({ board, items, groupBy, subjectById, onOpenItem, onCreateInLane, onDrop }: KanbanViewProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const lanes = groupLanes(board, items, groupBy);
  const byLane = groupItems(board, items, groupBy);

  /* ── Pointer drag (mouse + touch via Pointer Events) ─────────────── */

  const laneRefs = React.useRef<Map<string, HTMLElement>>(new Map());
  const [dragging, setDragging] = React.useState<PointerDragState | null>(null);
  const [press, setPress] = React.useState<PointerPressState | null>(null);
  const [dragPos, setDragPos] = React.useState<{ x: number; y: number } | null>(null);
  const [overLane, setOverLane] = React.useState<string | null>(null);
  const dragItem = dragging ? items.find((i) => i.id === dragging.itemId) : null;
  /** Timestamp of the last drag end; a click that follows within 300ms is the
   *  browser's post-drag click on the source card, not an open. */
  const lastDragEnd = React.useRef(0);

  const resolveLane = (clientX: number, clientY: number): string | null => {
    for (const [key, el] of laneRefs.current) {
      const r = el.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return key;
    }
    return null;
  };

  /** Phase 1 — arm the gesture on pointerdown; nothing visual happens yet. */
  const beginDrag = (e: React.PointerEvent, item: TrackerItem) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setPress({ itemId: item.id, startX: e.clientX, startY: e.clientY, grabX: rect.left - e.clientX, grabY: rect.top - e.clientY });
  };

  /* Phase 1.5 — while pressed but not yet dragging, the first movement past
     DRAG_ARM_PX activates the ghost (with the grab haptic). A pointercancel
     (browser took over for scrolling) or pointerup without movement was just
     a tap — the card's own onClick handles it, we only disarm. */
  React.useEffect(() => {
    if (!press || dragging) return;
    const activate = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - press.startX, e.clientY - press.startY) < DRAG_ARM_PX) return;
      haptic("light");
      setDragging({ itemId: press.itemId, grabX: press.grabX, grabY: press.grabY });
      setDragPos({ x: e.clientX, y: e.clientY });
      setPress(null);
    };
    const disarm = () => setPress(null);
    window.addEventListener("pointermove", activate, { passive: true });
    window.addEventListener("pointerup", disarm);
    window.addEventListener("pointercancel", disarm);
    return () => {
      window.removeEventListener("pointermove", activate);
      window.removeEventListener("pointerup", disarm);
      window.removeEventListener("pointercancel", disarm);
    };
  }, [press, dragging]);

  /* Phase 2 — drag listeners live on the window while the ghost is active so
     it can leave the card's own lane; cleanup restores on pointercancel. */
  React.useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => {
      setDragPos({ x: e.clientX, y: e.clientY });
      setOverLane(resolveLane(e.clientX, e.clientY));
    };
    const end = (e: PointerEvent) => {
      lastDragEnd.current = Date.now();
      const lane = resolveLane(e.clientX, e.clientY);
      if (lane && dragItem && lane !== laneOf(dragItem, groupBy)) {
        haptic("success");
        onDrop(dragging.itemId, lane);
      }
      setDragging(null);
      setDragPos(null);
      setOverLane(null);
    };
    const cancel = () => {
      setDragging(null);
      setDragPos(null);
      setOverLane(null);
    };
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", cancel);
    };
    // resolveLane reads only refs — no deps needed beyond the drag state.
     
  }, [dragging, dragItem, groupBy, items, onDrop]);

  return (
    <div className="relative min-h-0 flex-1">
      <div className="flex min-h-full gap-3 overflow-x-auto pb-4">
        {lanes.map((lane) => {
          const laneItems = sortLaneItems(byLane.get(lane.key) ?? []);
          const isOver = !!dragging && overLane === lane.key;
          return (
            <section
              key={lane.key}
              data-lane={lane.key}
              ref={(el) => {
                if (el) laneRefs.current.set(lane.key, el);
                else laneRefs.current.delete(lane.key);
              }}
              className={cn(
                "w-[86vw] shrink-0 rounded-xl border p-2.5 transition-colors duration-150 sm:w-[19rem]",
                isOver ? "border-primary bg-primary/5 ring-1 ring-inset ring-primary/40" : "border-border bg-muted/30",
              )}
            >
              <LaneHeader lane={lane} count={laneItems.length} board={board} subjectById={subjectById} />
              <div className="mt-2.5 flex min-h-16 flex-col gap-2.5">
                <AnimatePresence initial={false}>
                  {laneItems.map((item) => (
                    <motion.div
                      key={item.id}
                      layout={reduce ? undefined : "position"}
                      initial={reduce ? undefined : { opacity: 0, scale: 0.96 }}
                      animate={reduce ? undefined : { opacity: 1, scale: 1 }}
                      exit={reduce ? undefined : { opacity: 0, scale: 0.96 }}
                      transition={reduce ? { duration: 0 } : MOTION_SPRING.snappy}
                    >
                      <KanbanCard
                        item={item}
                        subjectById={subjectById}
                        ghosted={dragging?.itemId === item.id}
                        onOpen={() => {
                          if (Date.now() - lastDragEnd.current < 300) return;
                          onOpenItem(item.id);
                        }}
                        onPointerDown={(e) => beginDrag(e, item)}
                      />
                    </motion.div>
                  ))}
                </AnimatePresence>
                <button
                  type="button"
                  onClick={() => {
                    haptic("light");
                    onCreateInLane(laneDropFor(groupBy, lane, todayLocal()));
                  }}
                  className="flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-transparent py-1.5 text-xs text-muted-foreground/80 transition-colors hover:border-primary/40 hover:bg-accent/50 hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                  {t("studyTracker.lane.addTask")}
                </button>
              </div>
            </section>
          );
        })}
      </div>

      <AnimatePresence>
        {dragging && dragItem && dragPos && (
          <DragGhost
            item={dragItem}
            subjectById={subjectById}
            x={dragPos.x}
            y={dragPos.y}
            grabX={dragging.grabX}
            grabY={dragging.grabY}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

/** Creates-in-lane prefill: assign whatever the lane grouping expresses. */
export function laneDropFor(groupBy: TrackerGroupBy, lane: TrackerLane, today: string): LaneDrop {
  switch (lane.kind) {
    case "status":
      return { status: lane.id as TrackerStatus };
    case "subject":
      return { subjectId: lane.key.endsWith(":unassigned") ? null : lane.id ?? null };
    case "due":
      return { dueDate: beamDueDate(lane.id, today) };
    case "field": {
      const fieldId = groupBy.startsWith("field:") ? groupBy.slice(6) : lane.fieldId ?? null;
      return { fieldId: fieldId ?? undefined, optionId: lane.key.endsWith(":unassigned") ? undefined : lane.id };
    }
    default:
      return {};
  }
}

/** Dropping into a date-bucket lane schedules the card reasonably:
 *  overdue/today → today, week → +7 days, later/none → unscheduled. */
function beamDueDate(bucket: string | undefined, today: string): string | null {
  switch (bucket) {
    case "overdue":
    case "today":
      return today;
    case "week":
      return addDays(today, 7);
    default:
      return null;
  }
}

function DragGhost({
  item,
  subjectById,
  x,
  y,
  grabX,
  grabY,
}: {
  item: TrackerItem;
  subjectById: Map<string, TrackerSelectOption>;
  x: number;
  y: number;
  grabX: number;
  grabY: number;
}) {
  const reduce = useReducedMotion();
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed z-50"
      style={reduce ? { left: x + grabX, top: y + grabY } : undefined}
    >
      <div style={reduce ? undefined : { transform: `translate3d(${x + grabX}px, ${y + grabY}px, 0) rotate(-1.5deg) scale(1.03)` }}>
        <KanbanCard
          item={item}
          subjectById={subjectById}
          ghosted={false}
          dragging
          onOpen={() => {}}
          onPointerDown={() => {}}
        />
      </div>
    </div>
  );
}

function LaneHeader({
  lane,
  count,
  board,
  subjectById,
}: {
  lane: TrackerLane;
  count: number;
  board: TrackerBoard;
  subjectById: Map<string, TrackerSelectOption>;
}) {
  const { t } = useI18n();
  let label: string;
  let dot: string;
  switch (lane.kind) {
    case "status": {
      label = t(`studyTracker.status.${lane.id as TrackerStatus}`);
      dot = lane.id === "done" ? "var(--success)" : lane.id === "in_progress" ? "var(--warning)" : "var(--muted-foreground)";
      break;
    }
    case "subject": {
      const s = lane.id ? subjectById.get(lane.id) : null;
      label = s?.label ?? t("studyTracker.lane.unassigned");
      dot = s ? colorVar(s.color) : "var(--muted-foreground)";
      break;
    }
    case "due": {
      label = t(`studyTracker.due.${lane.id as DueBucket}`);
      dot = lane.id === "overdue" ? "var(--destructive)" : lane.id === "today" ? "var(--warning)" : lane.id === "week" ? "var(--info)" : "var(--muted-foreground)";
      break;
    }
    case "field": {
      const opt = board.fields.flatMap((f) => f.options).find((o) => o.id === lane.id);
      label = opt?.label ?? t("studyTracker.lane.unassigned");
      dot = opt ? colorVar(opt.color) : "var(--muted-foreground)";
      break;
    }
    default:
      label = t("studyTracker.lane.unassigned");
      dot = "var(--muted-foreground)";
  }
  return (
    <h3 className="flex items-center gap-2 px-1 pt-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: dot }} />
      <span className="truncate">{label}</span>
      <span className="ms-auto tabular-nums opacity-70">{count}</span>
    </h3>
  );
}
