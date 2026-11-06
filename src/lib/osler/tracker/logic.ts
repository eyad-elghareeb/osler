/**
 * Study tracker — pure domain logic: date buckets, progress, drag-drop status
 * semantics, lane grouping, and record normalization for untrusted merges.
 * No I/O, no React — unit-testable on its own.
 */

import {
  TRACKER_COLORS,
  type TrackerBoard,
  type TrackerBucket,
  type TrackerColor,
  type TrackerGroupBy,
  type TrackerItem,
  type TrackerRecord,
  type TrackerStatus,
} from "./types";
import { TRACKER_STATUSES } from "./defaults";

/* ── Dates (local) ──────────────────────────────────────────────────── */

/** Local "YYYY-MM-DD". Never `toISOString()` — it would shift the day across
 *  timezones and mislabel every due date east of UTC. */
export function formatDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function todayLocal(): string {
  return formatDate(new Date());
}

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00`);
  d.setDate(d.getDate() + days);
  return formatDate(d);
}

/** Parse "YYYY-MM-DD" defensively — malformed values fall back to today. */
export function parseDueDate(iso: string | null | undefined): Date {
  if (iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const d = new Date(`${iso}T00:00`);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

/** Calendar grid for a month view: the 6×7 weeks covering the whole month,
 *  each cell the local "YYYY-MM-DD". Also returns that month's first/last. */
export function monthGrid(year: number, month: number): string[] {
  const first = new Date(year, month, 1);
  const start = new Date(first);
  start.setDate(first.getDate() - first.getDay()); // back to Sunday
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return formatDate(d);
  });
}

export type DueBucket = "none" | "overdue" | "today" | "week" | "later";

export function dueBucket(dueDate: string | null, today = todayLocal()): DueBucket {
  if (!dueDate) return "none";
  if (dueDate === today) return "today";
  if (dueDate > addDays(today, 7)) return "later";
  if (dueDate < today) return "overdue";
  return "week";
}

export const DUE_BUCKET_ORDER: DueBucket[] = ["overdue", "today", "week", "later", "none"];

/* ── Progress + status semantics ───────────────────────────────────── */

/** Checked to-do count; empty checklists report null so the UI can offer a
 *  manual progress state instead of a misleading 0/0. */
export function todoProgress(item: TrackerItem): { done: number; total: number } | null {
  if (!item.todos.length) return null;
  return { done: item.todos.filter((t) => t.done).length, total: item.todos.length };
}

/**
 * Mockup drag-drop semantics, agreed in the planning round:
 * → Done ticks every to-do; → Not started unticks them all;
 * → In progress starts the first to-do when nothing is ticked yet.
 */
export function applyStatusDrop(item: TrackerItem, to: TrackerStatus, now = Date.now()): TrackerItem {
  const todos = item.todos.map((t) => ({ ...t, done: to === "done" ? true : to === "not_started" ? false : t.done }));
  if (to === "in_progress" && todos.length && !todos.some((t) => t.done)) todos[0].done = true;
  return { ...item, status: to, todos, updatedAt: now };
}

/* ── Grouping (kanban lanes / table sections) ──────────────────────── */

export interface TrackerLane {
  key: string;
  kind: TrackerBucket["kind"];
  /** status value / due bucket / field option id. */
  id?: string;
  /** Only for `field` lanes: the field the options belong to. */
  fieldId?: string;
}

/** The lanes for one grouping, in stable order. Live items only — dead ones
 *  never render. Unassigned buckets trail their typed groups. */
export function groupLanes(board: TrackerBoard, items: TrackerItem[], groupBy: TrackerGroupBy): TrackerLane[] {
  if (groupBy === "status") return TRACKER_STATUSES.map((s) => ({ key: `status:${s}`, kind: "status" as const, id: s }));
  if (groupBy === "subject")
    return [
      ...board.subjects.map((s) => ({ key: `subject:${s.id}`, kind: "subject" as const, id: s.id })),
      { key: "subject:unassigned", kind: "unassigned" },
    ];
  if (groupBy === "due")
    return DUE_BUCKET_ORDER.map((b) => ({ key: `due:${b}`, kind: "due" as const, id: b }));
  const fieldId = groupBy.startsWith("field:") ? groupBy.slice(6) : null;
  const field = fieldId ? board.fields.find((f) => f.id === fieldId) : null;
  if (field)
    return [
      ...field.options.map((o) => ({ key: `field:${field.id}:${o.id}`, kind: "field" as const, fieldId: field.id, id: o.id })),
      { key: `field:${field.id}:unassigned`, kind: "unassigned" },
    ];
  return [{ key: "status:not_started", kind: "status", id: "not_started" }];
}

/** Which lane an item belongs to. Unknown subject/field values (e.g. a field
 *  deleted after the item referenced it) fall into "unassigned". */
export function laneOf(item: TrackerItem, groupBy: TrackerGroupBy, now = todayLocal()): string {
  if (groupBy === "status") return `status:${item.status}`;
  if (groupBy === "subject") return item.subjectId ? `subject:${item.subjectId}` : "subject:unassigned";
  if (groupBy === "due") return `due:${dueBucket(item.dueDate, now)}`;
  const fieldId = groupBy.startsWith("field:") ? groupBy.slice(6) : null;
  if (fieldId) {
    const v = item.fieldValues[fieldId];
    return v ? `field:${fieldId}:${v}` : `field:${fieldId}:unassigned`;
  }
  return `status:${item.status}`;
}

/** Group items under their lanes (insertion order preserved within lanes). */
export function groupItems(
  board: TrackerBoard,
  items: TrackerItem[],
  groupBy: TrackerGroupBy,
  today = todayLocal(),
): Map<string, TrackerItem[]> {
  const lanes = groupLanes(board, items, groupBy);
  const out = new Map<string, TrackerItem[]>(lanes.map((l) => [l.key, []]));
  for (const item of items) {
    const key = laneOf(item, groupBy, today);
    (out.get(key) ?? out.get(lanes[0].key))!.push(item);
  }
  return out;
}

/** Sort items within a lane: by due date when scheduled, else board order. */
export function sortLaneItems(items: TrackerItem[]): TrackerItem[] {
  const dated = items.filter((i) => i.dueDate).sort((a, b) => a.dueDate!.localeCompare(b.dueDate!));
  const undated = items.filter((i) => !i.dueDate);
  return [...dated, ...undated];
}

/* ── Record validation (untrusted merges: cloud, P2P, backups) ─────── */

export function isLive(r: TrackerRecord | undefined): boolean {
  return !!r && r.deletedAt == null;
}

export function validStatus(v: unknown): v is TrackerStatus {
  return v === "not_started" || v === "in_progress" || v === "done";
}

export function validColor(v: unknown): v is TrackerColor {
  return typeof v === "string" && (TRACKER_COLORS as readonly string[]).includes(v);
}

/** Accept malformed records without ever internalizing them: bad status /
 *  color / fieldValues / todos are coerced to safe shapes, and the record id
 *  keeps its bd-/it- discipline so sync keys can't collide across types. */
export function normalizeRecord(input: unknown): TrackerRecord | null {
  if (!input || typeof input !== "object") return null;
  const r = input as TrackerRecord;
  const type =
    typeof r.id === "string" && r.id.startsWith("bd-") ? "board" : r.id?.startsWith("it-") ? "item" : null;
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
  if (!updatedAt) return null;
  if (type === "board") {
    const b = r as TrackerBoard;
    return {
      id: b.id,
      type: "board",
      title: typeof b.title === "string" ? b.title.slice(0, 200) : "",
      subjects: Array.isArray(b.subjects)
        ? b.subjects
            .filter((s) => s && typeof s.id === "string" && typeof s.label === "string" && validColor(s.color))
            .map((s) => ({ id: s.id, label: s.label.slice(0, 60), color: s.color }))
            .slice(0, 60)
        : [],
      fields: Array.isArray(b.fields)
        ? b.fields
            .filter((f) => f && typeof f.id === "string" && typeof f.label === "string" && Array.isArray(f.options))
            .map((f) => ({
              id: f.id,
              label: f.label.slice(0, 60),
              options: f.options
                .filter((o) => o && typeof o.id === "string" && typeof o.label === "string" && validColor(o.color))
                .map((o) => ({ id: o.id, label: o.label.slice(0, 60), color: o.color }))
                .slice(0, 60),
            }))
            .slice(0, 20)
        : [],
      prefs: {
        groupBy: validGroupBy(b.prefs?.groupBy) ? b.prefs.groupBy : "status",
        view: b.prefs?.view === "calendar" || b.prefs?.view === "table" ? b.prefs.view : "kanban",
      },
      createdAt: typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : updatedAt,
      updatedAt,
      ...(b.deletedAt != null ? { deletedAt: b.deletedAt } : {}),
    };
  }
  if (type === "item") {
    const it = r as TrackerItem;
    const todos = Array.isArray(it.todos)
      ? it.todos
          .filter((t) => t && typeof t.id === "string" && typeof t.text === "string")
          .map((t) => ({
            id: t.id,
            text: t.text.slice(0, 500),
            done: !!t.done,
            ...(validLink(t.link) ? { link: t.link } : {}),
          }))
          .slice(0, 100)
      : [];
    const links = Array.isArray(it.links) ? it.links.filter(validLink).slice(0, 30) : [];
    const fieldValues: Record<string, string> = {};
    if (it.fieldValues && typeof it.fieldValues === "object" && !Array.isArray(it.fieldValues)) {
      for (const [k, v] of Object.entries(it.fieldValues)) {
        if (v != null && typeof v !== "object") fieldValues[k.slice(0, 60)] = String(v).slice(0, 120);
      }
    }
    return {
      id: it.id,
      type: "item",
      boardId: typeof it.boardId === "string" ? it.boardId : "",
      title: typeof it.title === "string" ? it.title.slice(0, 300) : "",
      status: validStatus(it.status) ? it.status : "not_started",
      subjectId: typeof it.subjectId === "string" ? it.subjectId : null,
      fieldValues,
      dueDate: typeof it.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(it.dueDate) ? it.dueDate : null,
      todos,
      links,
      notes: typeof it.notes === "string" ? it.notes.slice(0, 10000) : "",
      ...(typeof it.manualProgress === "number" && Number.isFinite(it.manualProgress)
        ? { manualProgress: Math.max(0, Math.min(100, Math.round(it.manualProgress))) }
        : {}),
      createdAt: typeof it.createdAt === "number" && Number.isFinite(it.createdAt) ? it.createdAt : updatedAt,
      updatedAt,
      ...(it.deletedAt != null ? { deletedAt: it.deletedAt } : {}),
    };
  }
  return null;
}

function validGroupBy(v: unknown): v is TrackerGroupBy {
  return v === "status" || v === "subject" || v === "due" || (typeof v === "string" && /^field:[A-Za-z0-9-]+$/.test(v));
}

export function validLink(l: unknown): boolean {
  if (!l || typeof l !== "object") return false;
  const link = l as Record<string, unknown>;
  if (typeof link.title !== "string") return false;
  return link.kind === "external" ? typeof link.url === "string" : typeof link.kind === "string" && typeof link.uid === "string";
}
