/**
 * Study tracker — application store over the persisted records. Plain
 * mutators here; the `useTracker()` hook wires them into React.
 *
 * Every mutation: updated record → `tracker.put` (storage.ts singleton) —
 * local-first write-through that also marks the record dirty for the sync
 * loop's diff push. Multi-record operations batch through `putMany`.
 */

import { storage, tracker } from "@/lib/osler/storage";
import { useEffect, useState } from "react";
import { applyStatusDrop } from "./logic";
import { newBoard, newItem, singletonSubject } from "./defaults";
import type {
  TrackerBoard,
  TrackerColor,
  TrackerFieldDef,
  TrackerGroupBy,
  TrackerItem,
  TrackerLink,
  TrackerRecord,
  TrackerSelectOption,
  TrackerStatus,
  TrackerTodo,
} from "./types";

/* ── Record map helpers ─────────────────────────────────────────────── */

export interface TrackerState {
  boards: TrackerBoard[];
  /** Alive items flat — callers group/sort per view. */
  items: TrackerItem[];
  hydrated: boolean;
}

function readRecords(): Map<string, TrackerRecord> {
  const out = new Map<string, TrackerRecord>();
  for (const [id, r] of Object.entries(tracker.records())) out.set(id, r);
  return out;
}

export function liveBoards(records: Map<string, TrackerRecord>): TrackerBoard[] {
  const out: TrackerBoard[] = [];
  for (const r of records.values()) {
    if (r.type === "board" && r.deletedAt == null) out.push(r);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export function liveItems(records: Map<string, TrackerRecord>): TrackerItem[] {
  const out: TrackerItem[] = [];
  for (const r of records.values()) {
    if (r.type === "item" && r.deletedAt == null) out.push(r);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/* ── Mutators ───────────────────────────────────────────────────────── */

const now = () => Date.now();

/** Create the seed board on first visit (empty tracker, no data loss). */
export async function ensureSeedBoard(): Promise<TrackerBoard | null> {
  if (liveBoards(readRecords()).length > 0) return null;
  const board = newBoard("");
  await tracker.put(board);
  return board;
}

export async function createBoard(title: string): Promise<TrackerBoard> {
  const board = newBoard(title);
  await tracker.put(board);
  return board;
}

type BoardPatch = Partial<Pick<TrackerBoard, "title" | "prefs" | "subjects" | "fields">>;

export async function updateBoard(id: string, patch: BoardPatch): Promise<void> {
  const b = tracker.record(id);
  if (!b || b.type !== "board") return;
  const next: TrackerBoard = {
    ...b,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.prefs ? { prefs: patch.prefs } : {}),
    ...(patch.subjects ? { subjects: patch.subjects } : {}),
    ...(patch.fields ? { fields: patch.fields } : {}),
    updatedAt: now(),
  };
  await tracker.put(next);
}

/** Tombstone the board + every item it owns in one event. */
export async function deleteBoard(id: string): Promise<void> {
  const records = readRecords();
  const dead: TrackerRecord[] = [];
  const b = records.get(id);
  if (b && b.type === "board" && b.deletedAt == null) {
    dead.push({ ...b, deletedAt: now(), updatedAt: now() });
  }
  for (const r of records.values()) {
    if (r.type === "item" && r.boardId === id && r.deletedAt == null) {
      dead.push({ ...r, deletedAt: now(), updatedAt: now() });
    }
  }
  if (dead.length) await tracker.putMany(dead);
}

export async function createItem(boardId: string, init: Partial<Omit<TrackerItem, "id" | "type" | "boardId">> = {}): Promise<TrackerItem> {
  const item = newItem(boardId, init);
  await tracker.put(item);
  return item;
}

export async function updateItem(id: string, patch: Partial<Omit<TrackerItem, "id" | "type" | "boardId" | "createdAt" | "updatedAt">>): Promise<void> {
  const it = tracker.record(id);
  if (!it || it.type !== "item") return;
  const next = { ...it, ...patch, updatedAt: now() } as TrackerItem;
  await tracker.put(next);
}

export async function deleteItem(id: string): Promise<void> {
  const it = tracker.record(id);
  if (!it || it.type !== "item" || it.deletedAt != null) return;
  await tracker.put({ ...it, deletedAt: now(), updatedAt: now() });
}

export async function moveItem(id: string, boardId: string): Promise<void> {
  const it = tracker.record(id);
  if (!it || it.type !== "item") return;
  await tracker.put({ ...it, boardId, updatedAt: now() });
}

/** Kanban drag-drop: the mockup-style lane semantics (→Done ticks all etc.). */
export async function dropItemToStatus(id: string, to: TrackerStatus): Promise<void> {
  const it = tracker.record(id);
  if (!it || it.type !== "item") return;
  await tracker.put(applyStatusDrop(it, to));
}

/** Editor status change — sets only the status, leaves the checklist alone. */
export const setItemStatus = (id: string, to: TrackerStatus): Promise<void> => updateItem(id, { status: to });

/** Manual progress for checklist-less cards (0–100, 5% steps). */
export async function setItemManualProgress(id: string, value: number): Promise<void> {
  await updateItem(id, { manualProgress: Math.max(0, Math.min(100, Math.round(value / 5) * 5)) });
}

/* ── Subjects / fields (board metadata; cleans dangling references) ── */

export async function addSubject(boardId: string, label: string, color: TrackerColor): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  const cleaned = label.trim();
  if (!cleaned) return;
  await updateBoard(boardId, { subjects: [...b.subjects, singletonSubject(cleaned, color)] });
}

export async function updateSubject(boardId: string, subjectId: string, patch: Partial<Pick<TrackerSelectOption, "label" | "color">>): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  // References follow by id — items keep their subjectId, the label/color
  // change is picked up at render.
  await updateBoard(boardId, {
    subjects: b.subjects.map((s) => (s.id === subjectId ? { ...s, ...(patch.label !== undefined ? { label: patch.label.slice(0, 60) } : {}), ...(patch.color ? { color: patch.color } : {}) } : s)),
  });
}

/** Deleting a subject (or a field option) retargets referencing items. */
async function retargetItems(
  filter: (it: TrackerItem) => TrackerItem,
  records: Map<string, TrackerRecord>,
  boardBatch: TrackerRecord[],
): Promise<void> {
  const batch: TrackerRecord[] = [];
  for (const r of records.values()) {
    if (r.type !== "item" || r.deletedAt != null) continue;
    const next = filter(r);
    if (next !== r) batch.push({ ...next, updatedAt: now() });
  }
  await tracker.putMany([...boardBatch, ...batch]);
}

export async function deleteSubject(boardId: string, subjectId: string): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  await retargetItems(
    (it) => it.subjectId === subjectId ? { ...it, subjectId: null } : it,
    readRecords(),
    [{ ...b, subjects: b.subjects.filter((s) => s.id !== subjectId), updatedAt: now() }],
  );
}

export async function addField(boardId: string, label: string, options: TrackerSelectOption[]): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  const cleaned = label.trim();
  if (!cleaned) return;
  const field: TrackerFieldDef = { id: trackerFieldId(), label: cleaned.slice(0, 60), options };
  // New fields start inactive on the board; grouping by them picks them up.
  await updateBoard(boardId, { fields: [...b.fields, field] });
}

export async function updateFieldLabel(boardId: string, fieldId: string, label: string): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  await updateBoard(boardId, { fields: b.fields.map((f) => (f.id === fieldId ? { ...f, label: label.slice(0, 60) } : f)) });
}

export async function deleteField(boardId: string, fieldId: string): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  await retargetItems(
    (it) => (fieldId in it.fieldValues ? { ...it, fieldValues: removedValue(it.fieldValues, fieldId) } : it),
    readRecords(),
    [{ ...b, fields: b.fields.filter((f) => f.id !== fieldId), updatedAt: now() }],
  );
}

function removedValue(fieldValues: Record<string, string>, fieldId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fieldValues)) {
    if (k !== fieldId) out[k] = v;
  }
  return out;
}

export async function addFieldOption(boardId: string, fieldId: string, label: string, color: TrackerColor): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  const cleaned = label.trim();
  if (!cleaned) return;
  const option: TrackerSelectOption = { id: randomId(), label: cleaned.slice(0, 60), color };
  await updateBoard(boardId, {
    fields: b.fields.map((f) => (f.id === fieldId ? { ...f, options: [...f.options, option] } : f)),
  });
}

/** Rename/recolor an option in place — references follow (same id). */
export async function updateFieldOption(boardId: string, fieldId: string, optionId: string, patch: Partial<Pick<TrackerSelectOption, "label" | "color">>): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  await updateBoard(boardId, {
    fields: b.fields.map((f) => (f.id === fieldId ? {
      ...f,
      options: f.options.map((o) => (o.id === optionId ? { ...o, ...(patch.label !== undefined ? { label: patch.label.slice(0, 60) } : {}), ...(patch.color ? { color: patch.color } : {}) } : o)),
    } : f)),
  });
}

export async function deleteFieldOption(boardId: string, fieldId: string, optionId: string): Promise<void> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return;
  await retargetItems(
    (it) => it.fieldValues[fieldId] === optionId ? { ...it, fieldValues: removedValue(it.fieldValues, fieldId) } : it,
    readRecords(),
    [{
      ...b,
      fields: b.fields.map((f) => (f.id === fieldId ? {
        ...f,
        options: f.options.filter((o) => o.id !== optionId),
      } : f)),
      updatedAt: now(),
    }],
  );
}

export async function setItemFieldValue(id: string, fieldId: string, optionId: string | null): Promise<void> {
  const it = tracker.record(id);
  if (!it || it.type !== "item") return;
  const fieldValues = optionId ? { ...it.fieldValues, [fieldId]: optionId } : removedValue(it.fieldValues, fieldId);
  await updateItem(id, { fieldValues });
}

/* ── To-dos + links ─────────────────────────────────────────────────── */

export async function setItemTodos(id: string, todos: TrackerTodo[]): Promise<void> {
  await updateItem(id, { todos });
}

export async function toggleTodo(itemId: string, todoId: string): Promise<void> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return;
  await updateItem(itemId, { todos: it.todos.map((t) => (t.id === todoId ? { ...t, done: !t.done } : t)) });
}

export async function removeTodo(itemId: string, todoId: string): Promise<void> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return;
  await updateItem(itemId, { todos: it.todos.filter((t) => t.id !== todoId) });
}

export async function editTodo(itemId: string, todoId: string, patch: Partial<Pick<TrackerTodo, "text" | "link" | "done">>): Promise<void> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return;
  await updateItem(itemId, { todos: it.todos.map((t) => (t.id === todoId ? { ...t, ...patch } : t)) });
}

export async function setItemLinks(id: string, links: TrackerLink[]): Promise<void> {
  await updateItem(id, { links });
}

/* ── React hook ─────────────────────────────────────────────────────── */

/** Alive boards + items, live-updated from the storage cache. */
export function useTracker(): TrackerState {
  const [records, setRecords] = useState<Map<string, TrackerRecord>>(() => readRecords());
  const [hydrated, setHydrated] = useState(storage.isHydrated());

  useEffect(() => {
    const offHydrated = storage.onHydrated(() => {
      setRecords(readRecords());
      setHydrated(true);
      // Seed once after hydration so the first visit never renders dead air.
      void ensureSeedBoard();
    });
    const offChange = tracker.subscribe(() => {
      setRecords(readRecords());
      setHydrated(true);
    });
    if (storage.isHydrated()) {
      setRecords(readRecords());
      setHydrated(true);
      void ensureSeedBoard();
    }
    return () => {
      offHydrated();
      offChange();
    };
  }, []);

  return {
    boards: liveBoards(records),
    items: liveItems(records),
    hydrated,
  };
}

/* ── Group-by options for the segmented control (status/subject/due/fields) ── */

export function boardGroupOptions(board: TrackerBoard): TrackerGroupBy[] {
  return ["status", "subject", "due", ...board.fields.map((f) => `field:${f.id}` as TrackerGroupBy)];
}

/* ── ids (tracker-scoped, sub-ms-unique) ────────────────────────────── */

let seq = 0;
function trackerFieldId(): string {
  seq = (seq + 1) % 1000;
  return `field-${String(Date.now()).slice(-6)}${String(seq).padStart(2, "0")}`;
}

function randomId(): string {
  seq = (seq + 1) % 1000;
  return `opt-${String(Date.now()).slice(-6)}${String(seq).padStart(2, "0")}`;
}
