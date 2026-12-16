/**
 * Study tracker — pure domain logic: date buckets, progress, drag-drop status
 * semantics, lane grouping, and record normalization for untrusted merges.
 * No I/O, no React — unit-testable on its own.
 */

import { readLocal } from "@/lib/osler/local";
import {
  TRACKER_COLORS,
  type TrackerBoard,
  type TrackerBucket,
  type TrackerColor,
  type TrackerGroupBy,
  type TrackerItem,
  type TrackerRecord,
  type TrackerStatus,
  type TrackerTodo,
} from "./types";
import { TRACKER_STATUSES } from "./defaults";

/* ── Dates (local) ──────────────────────────────────────────────────── */

/** The BCP-47 tag of the *UI* language, read synchronously from the same
 *  localStorage key the i18n provider persists. `undefined` (browser
 *  default) renders English "Nov 6" next to an Arabic interface — display
 *  dates must follow html lang, not the machine locale. SSR-safe. */
export function uiLocale(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const lang = readLocal("osler-ui-lang");
    return lang ? LANG_BCP47[lang as keyof typeof LANG_BCP47] : undefined;
  } catch {
    return undefined;
  }
}

/** Kept as a literal: this module takes no `@/` dependency, so it cannot import
 *  `AR_DATE_LOCALE` from the i18n module. The two must agree — Latin digits in
 *  Arabic dates, as recorded in `docs/numerals.md`. */
const LANG_BCP47 = { ar: "ar-EG-u-nu-latn", en: "en-GB" } satisfies Record<string, string>;

/** Numeric display date, day before month. Compacts where space is tight:
 *  "14/11" when the due date falls in the current year, "14/11/26" otherwise.
 *  Language-neutral digits — immune to a native mm/dd/yyyy browser locale. */
export function dateNum(iso: string, today = todayLocal()): string {
  const d = parseDueDate(iso);
  const t = parseDueDate(today);
  const dd = String(d.getDate());
  const mm = String(d.getMonth() + 1);
  if (d.getFullYear() === t.getFullYear()) return `${dd}/${mm}`;
  return `${dd}/${mm}/${String(d.getFullYear()).slice(2)}`;
}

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

/** Locale-aware first weekday (0=Sun…6=Sat). `Intl.Locale.prototype.weekInfo`
 *  is Firefox-first and absent on older Safari, so probe defensively and fall
 *  back to Sunday — the default the mockup grid used. */
export function localeWeekStart(): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  try {
    const locale = (Intl as { Locale?: new (tag: string) => { weekInfo?: { firstDay?: number } } }).Locale;
    if (!locale) return 0;
    const tag = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en";
    const first = new locale(tag).weekInfo?.firstDay;
    if (typeof first === "number" && first >= 0 && first <= 6) return first as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  } catch {
    // fall through
  }
  return 0;
}

/** Calendar grid for a month view: the 6×7 weeks covering the whole month,
 *  each cell the local "YYYY-MM-DD". Week start defaults to the user's
 *  locale (e.g. Monday for most of Europe/ar locales) instead of the
 *  mockup's hard-coded Sunday, so the schedule students see matches the
 *  calendar they keep on paper. */
export function monthGrid(year: number, month: number, weekStart = localeWeekStart()): string[] {
  const first = new Date(year, month, 1);
  const start = new Date(first);
  // Shift back to the week's first day: (dow - weekStart + 7) % 7 days.
  start.setDate(first.getDate() - ((first.getDay() - weekStart + 7) % 7));
  // Exactly the weeks the month needs — a month that starts cleanly gets
  // 5 rows, never a wasted all-next-month closing week.
  const last = new Date(year, month + 1, 0);
  const offset = (first.getDay() - weekStart + 7) % 7;
  const rows = Math.ceil((offset + last.getDate()) / 7);
  return Array.from({ length: rows * 7 }, (_, i) => {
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
 *  manual progress state instead of a misleading 0/0. Subtasks count like
 *  any other row — the bar measures every checkable step. */
export function todoProgress(item: TrackerItem): { done: number; total: number } | null {
  if (!item.todos.length) return null;
  return { done: item.todos.filter((t) => t.done).length, total: item.todos.length };
}

/** One top-level row plus the subtasks that follow it (ordered blocks).
 *  Orphan `parentId` references (parent deleted on another device) surface
 *  as their own top-level block instead of vanishing. */
export interface TodoBlock {
  todo: TrackerTodo;
  subtasks: TrackerTodo[];
}

export function todoBlocks(todos: TrackerTodo[]): TodoBlock[] {
  const byId = new Set(todos.map((t) => t.id));
  const blocks: TodoBlock[] = [];
  const indexById = new Map<string, number>();
  for (const t of todos) {
    if (t.parentId && byId.has(t.parentId)) {
      const bi = indexById.get(t.parentId);
      if (bi != null) {
        blocks[bi].subtasks.push(t);
        continue;
      }
    }
    indexById.set(t.id, blocks.length);
    blocks.push({ todo: t, subtasks: [] });
  }
  return blocks;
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

/** The lane an item actually renders in: `laneOf`, resolved against the lanes
 *  the board really has. A subject or field option deleted on another device
 *  leaves items pointing at an id no lane carries; those belong in
 *  "unassigned", not in whichever lane happens to come first. */
export function laneKeyFor(board: TrackerBoard, item: TrackerItem, groupBy: TrackerGroupBy, today = todayLocal()): string {
  return resolveLaneKey(groupLanes(board, [], groupBy), laneOf(item, groupBy, today));
}

function resolveLaneKey(lanes: TrackerLane[], key: string): string {
  if (lanes.some((l) => l.key === key)) return key;
  return lanes.find((l) => l.kind === "unassigned")?.key ?? lanes[0].key;
}

/** Group items under their lanes (insertion order preserved within lanes).
 *  Every item lands in a lane the board actually has: a stale subject or field
 *  option files under "unassigned" (see `laneKeyFor`) instead of the first lane. */
export function groupItems(
  board: TrackerBoard,
  items: TrackerItem[],
  groupBy: TrackerGroupBy,
  today = todayLocal(),
): Map<string, TrackerItem[]> {
  const lanes = groupLanes(board, items, groupBy);
  const out = new Map<string, TrackerItem[]>(lanes.map((l) => [l.key, []]));
  for (const item of items) {
    const key = resolveLaneKey(lanes, laneOf(item, groupBy, today));
    out.get(key)!.push(item);
  }
  return out;
}

/** Sort items within a lane. Lanes the user has reordered keep their
 *  fractional `order` (stable, ties fall back to creation order); untouched
 *  lanes keep the original date-first reading order. */
export function sortLaneItems(items: TrackerItem[]): TrackerItem[] {
  if (items.some((i) => typeof i.order === "number")) {
    return [...items].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.createdAt - b.createdAt);
  }
  const dated = items.filter((i) => i.dueDate).sort((a, b) => a.dueDate!.localeCompare(b.dueDate!));
  const undated = items.filter((i) => !i.dueDate);
  return [...dated, ...undated];
}

/** Representative date for dropping an item into a due-bucket lane:
 *  overdue → yesterday, week → +2d, month → +14d, later → +30d, none → unscheduled. */
export function dueBucketToDate(bucket: string, today = todayLocal()): string | null {
  switch (bucket) {
    case "overdue": return addDays(today, -1);
    case "today": return today;
    case "week": return addDays(today, 2);
    case "month": return addDays(today, 14);
    case "later": return addDays(today, 30);
    default: return null;
  }
}

/** Assign a dragged item its new lane identity (non-status lanes): subject,
 *  field option, or a due-bucket representative date. Status lanes go
 *  through `applyStatusDrop` to keep the mockup semantics. */
export function assignLane(item: TrackerItem, groupBy: TrackerGroupBy, laneKey: string, now = Date.now()): TrackerItem {
  const next: TrackerItem = { ...item, updatedAt: now };
  const seg = laneKey.split(":");
  if (groupBy === "subject" && seg[0] === "subject") {
    next.subjectId = seg[1] === "unassigned" ? null : (seg[1] ?? null);
  } else if (groupBy === "due" && seg[0] === "due") {
    next.dueDate = dueBucketToDate(seg[1] ?? "none");
  } else if (seg[0] === "field") {
    const fieldId = seg[1] ?? "";
    if (seg[seg.length - 1] === "unassigned") {
      const { [fieldId]: _drop, ...rest } = next.fieldValues;
      next.fieldValues = rest;
    } else {
      next.fieldValues = { ...next.fieldValues, [fieldId]: seg[seg.length - 1] ?? "" };
    }
  }
  return next;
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
        ...(colWidthsOf(b.prefs?.colWidths) ?? {}),
      },
      createdAt: typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : updatedAt,
      updatedAt,
      ...(b.deletedAt != null ? { deletedAt: b.deletedAt } : {}),
    };
  }
  if (type === "item") {
    const it = r as TrackerItem;
    // First pass — validate rows and clamp `parentId` to rows that actually
    // exist as top-level entries (a subtask of a subtask folds up to the
    // outer parent; a dangling parent reference drops the field).
    const todos = (Array.isArray(it.todos) ? it.todos : [])
      .filter((t) => t && typeof t.id === "string" && typeof t.text === "string")
      .map((t) => ({
        id: t.id,
        text: t.text.slice(0, 500),
        done: !!t.done,
        ...(validLink(t.link) ? { link: t.link } : {}),
        ...(typeof t.parentId === "string" && t.parentId ? { parentId: t.parentId.slice(0, 40) } : {}),
      }))
      .slice(0, 100);
    // Second pass — resolve `parentId` to a top-level row: subtasks of
    // subtasks fold up to the outer parent, dangling references drop, and
    // cycles (possible from bad merges) are cut with a visited set.
    const byId = new Map(todos.map((t) => [t.id, t]));
    for (const t of todos) {
      if (!t.parentId) continue;
      const seen = new Set<string>([t.id, t.parentId]);
      let target = t.parentId;
      for (;;) {
        const row = byId.get(target);
        if (!row) {
          delete t.parentId;
          break;
        }
        if (!row.parentId) break; // reached a top-level row — keep it
        if (seen.has(row.parentId)) {
          delete t.parentId;
          break;
        }
        seen.add(row.parentId);
        target = row.parentId;
        t.parentId = target;
      }
    }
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
      // Manual kanban lane order must survive every untrusted merge — without
      // this, any cloud pull/import snaps cards back to date/creation order.
      ...(typeof it.order === "number" && Number.isFinite(it.order)
        ? { order: it.order } : {}),
      ...(typeof it.manualProgress === "number" && Number.isFinite(it.manualProgress)
        ? { manualProgress: Math.max(0, Math.min(100, Math.round(it.manualProgress))) }
        : {}),
      ...(typeof it.sourceLectureId === "string" && it.sourceLectureId.trim()
        ? { sourceLectureId: it.sourceLectureId.slice(0, 200) }
        : {}),
      ...(typeof it.sourceLectureLabel === "string" && it.sourceLectureLabel.trim()
        ? { sourceLectureLabel: it.sourceLectureLabel.slice(0, 200) }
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

/** Bounded carried-through share of per-column widths for the table view —
 *  sizes are the user's own UI choice, not content, so the normalizer must
 *  not strip them (stripping wiped column widths on every sync). */
export function colWidthsOf(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object") return null;
  const src = v as Record<string, unknown>;
  const out: Record<string, number> = {};
  let n = 0;
  for (const [key, value] of Object.entries(src)) {
    if (n >= 30) break;
    if (!/^[A-Za-z0-9-]{1,40}$/.test(key) || typeof value !== "number" || !Number.isFinite(value) || value < 40 || value > 600) continue;
    out[key] = Math.round(value);
    n++;
  }
  return n > 0 ? out : null;
}

export function validLink(l: unknown): boolean {
  if (!l || typeof l !== "object") return false;
  const link = l as Record<string, unknown>;
  if (typeof link.title !== "string") return false;
  if (link.kind === "external") {
    // External URLs must be a bounded absolute http(s) link — never a scheme
    // passthrough (javascript:/data: hrefs execute on click).
    return typeof link.url === "string" && link.url.length <= 2048 && /^https?:\/\/\S+$/.test(link.url);
  }
  return typeof link.kind === "string" && typeof link.uid === "string";
}
