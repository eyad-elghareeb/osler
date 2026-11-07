/**
 * Study tracker — per-record sync types. One record per board / item keeps
 * cloud pushes delta-style: the client sends only records changed since the
 * last push and the worker merges them per-record (last-writer-wins on
 * `updatedAt`), exactly like qbank progress.
 */

/** The three kanban lanes a board starts with. Drag semantics live in `logic.ts`. */
export type TrackerStatus = "not_started" | "in_progress" | "done";

/** Selectable accent colors — semantic design tokens, never hardcoded hexes. */
export const TRACKER_COLORS = [
  "primary",
  "info",
  "success",
  "warning",
  "destructive",
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
] as const;
export type TrackerColor = (typeof TRACKER_COLORS)[number];

/** A quick-jump target. `uid` carries the Osler content id; `url` is only
 *  for external links. Rendering turns (kind, uid) into a deep link route. */
export interface TrackerLink {
  kind: "qbank" | "video" | "flashcard" | "osce" | "library" | "external";
  /** Osler uid (pack uid / article id / video id / station uid). */
  uid?: string;
  /** External href; forbidden for Osler kinds. */
  url?: string;
  title: string;
}

/** One checklist row on a card. Optional link = the "solve the MCQs" fast-jump.
 *  `parentId` marks a subtask — one nesting level, Notion-style: a subtask
 *  points at a top-level row; subtasks of subtasks are clamped to the outer
 *  parent by `normalizeRecord`, and editors keep children contiguous after
 *  their parent so a row and its subtasks move as one block. */
export interface TrackerTodo {
  id: string;
  text: string;
  done: boolean;
  link?: TrackerLink;
  /** Owning top-level row id (present = this row is a subtask). */
  parentId?: string;
}

export interface TrackerSelectOption {
  id: string;
  label: string;
  color: TrackerColor;
}

/** A user-defined color-coded select field ("Notion select") beyond subject. */
export interface TrackerFieldDef {
  id: string;
  label: string;
  options: TrackerSelectOption[];
}

/** Kanban grouping key: built-in subject/date lanes, or any custom field. */
export type TrackerGroupBy = "status" | "subject" | "due" | `field:${string}`;

/** What drives a lane: which bucket type each item falls into. */
export type TrackerBucket = {
  key: string;
  /** UI resolves labels: "none"/"overdue"/"today"/"week"/"later" for due lanes. */
  kind: "status" | "subject" | "due" | "field" | "unassigned";
  /** Only for status/field buckets: the id (status value / field option id). */
  id?: string;
};

export interface TrackerItem {
  id: string;
  type: "item";
  /** Owner board id — moving across boards re-parents records. */
  boardId: string;
  title: string;
  status: TrackerStatus;
  /** null = no subject */
  subjectId: string | null;
  /** fieldId → optionId */
  fieldValues: Record<string, string>;
  /** Local date "YYYY-MM-DD", null = unscheduled. */
  dueDate: string | null;
  todos: TrackerTodo[];
  links: TrackerLink[];
  notes: string;
  /** Manual 0–100 progress for cards with no checklist (5% steps). */
  manualProgress?: number;
  /** Fractional position within its kanban lane (reordering). New cards
   *  append above the lane's tail; drops normalize siblings to 0.5-steps. */
  order?: number;
  /** Curriculum provenance: stable key of the admin lecture this card was
   *  imported from. Drives re-import detection. */
  sourceLectureId?: string;
  /** Display label for the badge (e.g. the course name) captured at import
   *  time so badges keep rendering even if the admin renames the course. */
  sourceLectureLabel?: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface TrackerBoardPrefs {
  groupBy: TrackerGroupBy;
  view: "kanban" | "calendar" | "table";
  /** Table view: column key → width px (resizable headers, write-through). */
  colWidths?: Record<string, number>;
}

export interface TrackerBoard {
  id: string;
  type: "board";
  /** Empty title renders the i18n default ("My studies"). */
  title: string;
  subjects: TrackerSelectOption[];
  fields: TrackerFieldDef[];
  prefs: TrackerBoardPrefs;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export type TrackerRecord = TrackerBoard | TrackerItem;

/** Record keys in IndexedDB / the sync doc: `bd:<boardId>` / `it:<itemId>`. */
export function trackerRecordKey(id: string): string {
  return id.startsWith("bd-") ? `bd:${id.slice(3)}` : `it:${id}`;
}

/** Back-compat: the key form without the bd-/it- prefix. */
export function trackerKeyToId(key: string): string {
  const sep = key.indexOf(":");
  if (sep <= 0) return key;
  const head = key.slice(0, sep);
  return head === "bd" ? `bd-${key.slice(3)}` : head === "it" ? `it-${key.slice(3)}` : key;
}
