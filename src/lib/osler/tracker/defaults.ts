/**
 * Study tracker — defaults + record factories. Everything user-editable starts
 * here so seeding can change without touching storage or sync.
 */

import type {
  TrackerBoard,
  TrackerColor,
  TrackerItem,
  TrackerSelectOption,
  TrackerStatus,
} from "./types";

/** Fresh sub-millisecond-unique id — `Date.now()` alone repeats when items are
 *  created in the same millisecond, so a per-session counter mixes in. Short
 *  and creation-sortable, mirroring the admin editors' `freshId` contract
 *  (that helper lives under components/, which lib must not import). */
let idSeq = 0;
function trackerId(prefix: string): string {
  idSeq = (idSeq + 1) % 1000;
  return `${prefix}-${String(Date.now()).slice(-6)}${String(idSeq).padStart(2, "0")}`;
}

/** Preset color-coded medical subjects (per the planning round). Exported
 *  for the admin curriculum editor's subject suggestions. */
export const DEFAULT_SUBJECTS: Array<{ label: string; color: TrackerColor }> = [
  { label: "Medicine", color: "chart-1" },
  { label: "Surgery", color: "destructive" },
  { label: "Pediatrics", color: "chart-2" },
  { label: "OB/GYN", color: "chart-3" },
  { label: "Psychiatry", color: "chart-4" },
  { label: "Community", color: "chart-5" },
  { label: "Geriatrics", color: "info" },
  { label: "Others", color: "primary" },
];

export function defaultSubjects(): TrackerSelectOption[] {
  return DEFAULT_SUBJECTS.map((s) => ({ id: trackerId("sub"), label: s.label, color: s.color }));
}

export function singletonSubject(label: string, color: TrackerColor): TrackerSelectOption {
  return { id: trackerId("sub"), label, color };
}

export function newBoard(title: string, now = Date.now()): TrackerBoard {
  return {
    id: trackerId("bd"),
    type: "board",
    title,
    subjects: defaultSubjects(),
    fields: [],
    prefs: { groupBy: "status", view: "kanban" },
    createdAt: now,
    updatedAt: now,
  };
}

export function newItem(
  boardId: string,
  overrides: Partial<Omit<TrackerItem, "id" | "type" | "boardId">> = {},
  now = Date.now(),
): TrackerItem {
  return {
    id: trackerId("it"),
    type: "item",
    boardId,
    title: "",
    status: "not_started",
    subjectId: null,
    fieldValues: {},
    dueDate: null,
    todos: [],
    links: [],
    notes: "",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export const TRACKER_STATUSES: TrackerStatus[] = ["not_started", "in_progress", "done"];

/** Colors used by the built-in status lanes (dot accents on the lane header). */
export const STATUS_COLOR: Record<TrackerStatus, TrackerColor> = {
  not_started: "primary",
  in_progress: "warning",
  done: "success",
};
