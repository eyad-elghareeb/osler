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
  /** Source card width — the ghost keeps it instead of stretching. */
  grabW: number;
  /** Activation-point coordinates: the ghost's render-time anchor; every
   *  later move drives it imperatively through ghostRef (no re-render). */
  x: number;
  y: number;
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
  pointerType: React.PointerEvent["pointerType"];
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
  grabW: number;
  pointerType: React.PointerEvent["pointerType"];
}

const DRAG_ARM_PX = 6;

/** Hover zone at the lanes-strip edges during a drag: auto-scroll reveals
 *  offscreen lanes without letting go of the card. */
const EDGE_SCROLL_PX = 44;

interface KanbanViewProps {
  board: TrackerBoard;
  items: TrackerItem[];
  groupBy: TrackerGroupBy;
  subjectById: Map<string, TrackerSelectOption>;
  onOpenItem: (id: string) => void;
  onCreateInLane: (drop: LaneDrop) => void;
  /** laneKey: target lane ("" lanes prefixed by kind); index: insertion slot
   *  among the target lane's rows (null = append at the tail). */
  onDrop: (itemId: string, laneKey: string, index: number | null) => void;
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
  const [overLane, setOverLane] = React.useState<string | null>(null);
  const [hoverCard, setHoverCard] = React.useState<string | null>(null);
  const stripRef = React.useRef<HTMLDivElement | null>(null);
  const ghostRef = React.useRef<HTMLDivElement | null>(null);
  const overLaneRef = React.useRef<string | null>(null);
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
    setPress({ itemId: item.id, startX: e.clientX, startY: e.clientY, grabX: rect.left - e.clientX, grabY: rect.top - e.clientY, grabW: rect.width, pointerType: e.pointerType });
  };

  /* Phase 1.5 — while pressed but not yet dragging, the first movement past
     DRAG_ARM_PX activates the ghost (with the grab haptic). Touch stays
     scroll-native: a vertically-dominant touch move is handed back to the
     browser (pointercancel disarms) instead of hijacking the page scroll. */
  React.useEffect(() => {
    if (!press || dragging) return;
    const activate = (e: PointerEvent) => {
      const dx = e.clientX - press.startX;
      const dy = e.clientY - press.startY;
      if (press.pointerType !== "mouse" && Math.abs(dy) > Math.abs(dx)) return;
      if (Math.hypot(dx, dy) < DRAG_ARM_PX) return;
      haptic("light");
      setDragging({ itemId: press.itemId, grabX: press.grabX, grabY: press.grabY, grabW: press.grabW, x: e.clientX, y: e.clientY });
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
     it can leave the card's own lane; cleanup restores on pointercancel.
     The ghost's position is driven imperatively through its ref (React
     renders once per drag, not per pointer move) and lane/hover state only
     ever flushes when the value actually changes — dragging stays fluid
     even across a full board with layout animations in every lane. */
  React.useEffect(() => {
    if (!dragging) return;
    let edgeZone = 0;
    let lastLane: string | null = overLaneRef.current;
    const edgeScroll = window.setInterval(() => {
      if (edgeZone && stripRef.current) stripRef.current.scrollLeft -= edgeZone * 10;
    }, 16);
    const zoneAt = (clientX: number) => {
      const r = stripRef.current?.getBoundingClientRect();
      if (!r) return 0;
      if (clientX < r.left + EDGE_SCROLL_PX) return 1;
      if (clientX > r.right - EDGE_SCROLL_PX) return -1;
      return 0;
    };
    const move = (e: PointerEvent) => {
      ghostRef.current?.style.setProperty(
        "transform",
        `translate3d(${e.clientX + dragging.grabX}px, ${e.clientY + dragging.grabY}px, 0)${reduce ? "" : " rotate(-1.5deg) scale(1.03)"}`,
      );
      const lane = resolveLane(e.clientX, e.clientY);
      if (lane !== lastLane) {
        lastLane = lane;
        overLaneRef.current = lane;
        setOverLane(lane);
      }
      const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-item-id]") as HTMLElement | null;
      const cardId = hit?.dataset.itemId === dragging.itemId ? null : (hit?.dataset.itemId ?? null);
      if (cardId !== hoverCardRef.current) {
        hoverCardRef.current = cardId;
        setHoverCard(cardId);
      }
      edgeZone = zoneAt(e.clientX);
    };
    const end = (e: PointerEvent) => {
      lastDragEnd.current = Date.now();
      const lane = resolveLane(e.clientX, e.clientY);
      if (lane && dragItem) {
        const sameLane = lane === laneOf(dragItem, groupBy);
        const index = dropIndex(lane, hoverCardRef.current);
        const changed = !sameLane || (index != null && index !== laneIndexOf(dragItem, lane));
        if (changed) {
          haptic(sameLane ? "light" : "success");
          onDrop(dragging.itemId, lane, index);
        }
      }
      setDragging(null);
      overLaneRef.current = null;
      hoverCardRef.current = null;
      setOverLane(null);
      setHoverCard(null);
    };
    const cancel = () => {
      setDragging(null);
      overLaneRef.current = null;
      hoverCardRef.current = null;
      setOverLane(null);
      setHoverCard(null);
    };
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", cancel);
    return () => {
      window.clearInterval(edgeScroll);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", cancel);
    };
    // resolveLane/dropIndex read only refs — hover/edge updates flow through
    // refs so the long-lived listeners don't resubscribe on every move.
  }, [dragging, dragItem, groupBy, items, onDrop, reduce]);

  /** Latest hovered card id readable inside the long-lived drag effect
   *  without re-subscribing on every hover change. */
  const hoverCardRef = React.useRef<string | null>(null);

  /** Insertion slot for the drop: before the hovered card, tail when none. */
  const dropIndex = (laneKey: string, hoverCardId: string | null): number | null => {
    if (!hoverCardId) return null;
    const lane = byLane.get(laneKey);
    if (!lane) return null;
    return Math.max(0, sortLaneItems(lane).findIndex((i) => i.id === hoverCardId));
  };

  /** The dragged card's current slot inside its lane (for no-op detection). */
  const laneIndexOf = (item: TrackerItem, laneKey: string): number =>
    sortLaneItems(byLane.get(laneKey) ?? []).findIndex((i) => i.id === item.id);

  return (
    <div className="relative">
      {/* Lane sizing lives on the grid, not the lanes: 80vw phones, then
          auto-fit columns that grow with the viewport (centered via
          `safe center`, which falls back to start-edge when overflowing). */}
      <div ref={stripRef} data-lanes-strip className="overflow-x-auto pb-4">
        <div
          className="grid auto-cols-[80vw] grid-flow-col justify-center gap-3 sm:auto-cols-[minmax(18rem,1fr)] lg:auto-cols-[minmax(20rem,1fr)] 2xl:auto-cols-[minmax(20rem,28rem)]"
          style={{ justifyContent: "safe center" }}
        >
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
                "min-w-0 rounded-xl p-2.5 transition-colors duration-150",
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
      </div>

      {/* The drag ghost: rendered once per drag; every subsequent pointer
          move drives its transform through ghostRef, so the card glues to
          the cursor with zero React renders on the hot path. */}
      {dragging && dragItem && (
        <div
          aria-hidden
          ref={ghostRef}
          className="pointer-events-none fixed inset-0 z-50 overflow-visible"
          style={{
            transform: `translate3d(${dragging.x + dragging.grabX}px, ${dragging.y + dragging.grabY}px, 0)${reduce ? "" : " rotate(-1.5deg) scale(1.03)"}`,
            width: `${dragging.grabW}px`,
            willChange: "transform",
          }}
        >
          <KanbanCard
            item={dragItem}
            subjectById={subjectById}
            ghosted={false}
            dragging
            onOpen={() => {}}
            onPointerDown={() => {}}
          />
        </div>
      )}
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
