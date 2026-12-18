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
import { applyStatusDrop, assignLane, laneKeyFor, sortLaneItems, todoBlocks, type TodoBlock } from "./logic";
import { newBoard, newItem, singletonSubject } from "./defaults";
import type { CurriculumLecture, CurriculumLink } from "@/lib/osler/config";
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
  /** Hydration could not read the store, so an empty board list is "we could
   *  not look" rather than "you have no boards". */
  readFailed: boolean;
  /** Re-read after a failed hydration (the retry button). */
  retryRead: () => void;
  /** Cards re-homed out of a deleted board this session (0 = nothing moved). */
  rehomed: number;
  clearRehomed: () => void;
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

/**
 * Cards whose board is gone.
 *
 * Boards and cards sync as separate records, so a board deleted on one device
 * can land while another device is still adding cards to it: the board's
 * tombstone wins, the newer card does not, and the card ends up live with a
 * `boardId` nothing renders. The tracker page filters cards by the board it is
 * showing, so those cards were invisible on every board while still syncing
 * forever.
 */
export function orphanedItems(records: Map<string, TrackerRecord>): TrackerItem[] {
  const liveBoardIds = new Set(liveBoards(records).map((b) => b.id));
  return liveItems(records).filter((item) => !liveBoardIds.has(item.boardId));
}

/**
 * Re-home orphaned cards into a live board, creating the seed board if the
 * device has none. Returns how many moved, so the UI can say so rather than
 * quietly moving a student's work.
 */
export async function repairOrphanedItems(): Promise<number> {
  const records = readRecords();
  const orphans = orphanedItems(records);
  if (!orphans.length) return 0;
  let target: TrackerBoard | null = liveBoards(records)[0] ?? null;
  if (!target) target = await ensureSeedBoard();
  if (!target) return 0;
  const targetId = target.id;
  const moved = orphans.map((item) => ({ ...item, boardId: targetId, updatedAt: now() }));
  await tracker.putMany(moved);
  return moved.length;
}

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

/** Kanban drag-drop into a status lane: the mockup-style semantics
 *  (→ Done ticks the checklist, → Not started resets it). */
export async function dropItemToStatus(id: string, to: TrackerStatus): Promise<void> {
  const it = tracker.record(id);
  if (!it || it.type !== "item") return;
  await tracker.put(applyStatusDrop(it, to));
}

/** Kanban drag into any lane: assign the lane identity, stamp fractional
 *  order when the caller supplies one, persist one record. */
export async function moveItemToLane(
  id: string,
  groupBy: TrackerGroupBy,
  laneKey: string,
  order?: number,
): Promise<void> {
  const it = tracker.record(id);
  if (!it || it.type !== "item") return;
  let next: TrackerItem;
  if (groupBy === "status" && laneKey.startsWith("status:")) {
    next = applyStatusDrop(it, laneKey.slice(7) as TrackerStatus);
  } else {
    next = assignLane(it, groupBy, laneKey);
  }
  if (typeof order === "number") next = { ...next, order };
  await tracker.put(next);
}

/** Reorder within one kanban lane: normalize the lane to whole-step orders
 *  with the dragged item at `index` among the remaining rows. */
export async function reorderLaneItem(
  boardId: string,
  groupBy: TrackerGroupBy,
  laneKey: string,
  itemId: string,
  index: number,
): Promise<void> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return;
  const board = tracker.record(boardId);
  if (!board || board.type !== "board") return;
  // Same lane resolution the kanban renders with, so a card whose subject or
  // option was deleted on another device is part of the lane it appears in.
  const items = liveItems(readRecords()).filter((r) => r.boardId === boardId && laneKeyFor(board, r, groupBy) === laneKey);
  const sorted = sortLaneItems([...items]);
  const at = sorted.findIndex((r) => r.id === itemId);
  if (at === -1) return;
  const [dragged] = sorted.splice(at, 1);
  sorted.splice(Math.max(0, Math.min(index, sorted.length)), 0, dragged);
  const stamp = now();
  await tracker.putMany(sorted.map((item, i) => ({ ...item, order: i + 1, updatedAt: stamp })));
}

/** Editor status change — sets only the status, leaves the checklist alone. */
export const setItemStatus = (id: string, to: TrackerStatus): Promise<void> => updateItem(id, { status: to });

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

/* ── Advanced to-dos: subtasks, reorder, convert ────────────────────── */

/** Rebuild the flat row list from blocks (parent followed by its subtasks). */
function flattenBlocks(blocks: TodoBlock[]): TrackerTodo[] {
  const out: TrackerTodo[] = [];
  for (const b of blocks) out.push(b.todo, ...b.subtasks);
  return out;
}

/** Insert a subtask at the end of its parent's block, keeping children
 *  contiguous so a row and its subtasks move as one unit. */
export async function addSubtask(itemId: string, parentId: string, text: string): Promise<void> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return;
  const clean = text.trim();
  if (!clean) return;
  const blocks = todoBlocks(it.todos);
  const at = blocks.findIndex((b) => b.todo.id === parentId);
  if (at === -1) return;
  const subtask: TrackerTodo = { id: todoId(), text: clean.slice(0, 500), done: false, parentId };
  blocks[at].subtasks.push(subtask);
  await updateItem(itemId, { todos: flattenBlocks(blocks) });
}

/** Move a row within its list. Top-level rows move with their whole block
 *  (subtasks follow); subtasks slide between their siblings only. */
export async function moveTodo(itemId: string, todoId: string, dir: -1 | 1): Promise<void> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return;
  const blocks = todoBlocks(it.todos);
  const row = it.todos.find((t) => t.id === todoId);
  if (!row) return;
  if (!row.parentId) {
    const at = blocks.findIndex((b) => b.todo.id === todoId);
    const to = at + dir;
    if (at === -1 || to < 0 || to >= blocks.length) return;
    const [block] = blocks.splice(at, 1);
    blocks.splice(to, 0, block);
  } else {
    const parent = blocks.find((b) => b.todo.id === row.parentId);
    if (!parent) return;
    const at = parent.subtasks.findIndex((s) => s.id === todoId);
    const to = at + dir;
    if (at === -1 || to < 0 || to >= parent.subtasks.length) return;
    const [sub] = parent.subtasks.splice(at, 1);
    parent.subtasks.splice(to, 0, sub);
  }
  await updateItem(itemId, { todos: flattenBlocks(blocks) });
}

/** Indent a row under the top-level row above it, or outdent it back to
 *  top level (its subtasks keep following it). Indenting a row that already
 *  has subtasks is refused — the model holds exactly one nesting level. */
export async function setTodoParent(itemId: string, todoId: string, indent: boolean): Promise<void> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return;
  const row = it.todos.find((t) => t.id === todoId);
  if (!row) return;
  const blocks = todoBlocks(it.todos);
  if (indent) {
    if (row.parentId) return;
    const at = blocks.findIndex((b) => b.todo.id === todoId);
    if (at <= 0) return;
    const block = blocks[at];
    if (block.subtasks.length) return;
    blocks.splice(at, 1);
    blocks[at - 1].subtasks.push({ ...row, parentId: blocks[at - 1].todo.id });
  } else {
    if (!row.parentId) return;
    const parent = blocks.find((b) => b.todo.id === row.parentId);
    if (!parent) return;
    const at = parent.subtasks.findIndex((s) => s.id === todoId);
    if (at === -1) return;
    const [sub] = parent.subtasks.splice(at, 1);
    const top: TrackerTodo = { ...sub };
    delete top.parentId;
    // The row lands right after its former parent's block, so it reads as
    // the next top-level row in the editor.
    blocks.splice(blocks.findIndex((b) => b.todo.id === parent.todo.id) + 1, 0, { todo: top, subtasks: [] });
  }
  await updateItem(itemId, { todos: flattenBlocks(blocks) });
}

/** Turn a to-do into its own card on the same board: the row's text becomes
 *  the title, its link carries over, its subtasks become the new card's
 *  top-level rows. The source row (and its subtasks) are removed. */
export async function convertTodoToItem(itemId: string, todoId: string): Promise<TrackerItem | null> {
  const it = tracker.record(itemId);
  if (!it || it.type !== "item") return null;
  const row = it.todos.find((t) => t.id === todoId);
  if (!row || !row.text.trim()) return null;
  const blocks = todoBlocks(it.todos);
  // A subtask converts alone; a top-level row takes its subtasks along.
  const carry = row.parentId ? [] : (blocks.find((b) => b.todo.id === todoId)?.subtasks ?? []);
  const spawned = newItem(it.boardId, {
    title: row.text.trim().slice(0, 300),
    ...(row.link ? { links: [row.link] } : {}),
    ...(carry.length ? { todos: carry.map(({ id, text, done, link }) => ({ id, text, done, ...(link ? { link } : {}) })) } : {}),
  });
  const removeIds = new Set([row.id, ...carry.map((s) => s.id)]);
  const next: TrackerItem = { ...it, todos: it.todos.filter((t) => !removeIds.has(t.id)), updatedAt: now() };
  await tracker.putMany([next, spawned]);
  return spawned;
}

/* ── Curriculum import (admin-defined lectures → cards) ───────────── */

/** Stable dedupe key for an admin lecture: its curriculum-scoped id. */
export function lectureKey(lectureId: string): string {
  return `curriculum::lecture::${lectureId}`;
}

/** Curriculum keys already imported as live cards (any board). */
export function importedLectureIds(items: TrackerItem[]): Set<string> {
  return new Set(items.map((it) => it.sourceLectureId).filter((v): v is string => !!v));
}

export function curriculumLinkToTracker(l: CurriculumLink): TrackerLink {
  return {
    kind: l.kind,
    ...(l.kind === "external" ? { url: l.url } : { uid: l.uid }),
    title: l.title ?? "",
  };
}

/** Build (but don't persist) the card an admin lecture imports to: name →
 *  title, subject matched by label, date carried, links + todos pre-seeded,
 *  provenance stamped for the badge and re-import detection. The folder
 *  path reads as the label, e.g. "3rd year / Cardiology / Block 1". */
function lectureToItem(
  boardId: string,
  board: TrackerBoard,
  entry: { lecture: CurriculumLecture; path: string[] },
): TrackerItem {
  const subjectLabel = entry.lecture.subject?.trim().toLowerCase() ?? "";
  const subjectId = subjectLabel
    ? (board.subjects.find((s) => s.label.trim().toLowerCase() === subjectLabel)?.id ?? null)
    : null;
  return newItem(boardId, {
    title: entry.lecture.name,
    ...(subjectId ? { subjectId } : {}),
    ...(entry.lecture.date ? { dueDate: entry.lecture.date } : {}),
    ...(entry.lecture.links?.length ? { links: entry.lecture.links.map(curriculumLinkToTracker) } : {}),
    ...(entry.lecture.todos?.length
      ? {
          todos: entry.lecture.todos.map((td) => ({
            id: todoId(),
            text: td.text,
            done: false,
            ...(td.link ? { link: curriculumLinkToTracker(td.link) } : {}),
          })),
        }
      : {}),
    sourceLectureId: lectureKey(entry.lecture.id),
    sourceLectureLabel: entry.path.join(" / "),
  });
}

/** Import one admin lecture as a card. Returns null when the board is gone
 *  or the lecture is already imported — the UI keeps re-imports honest. */
export async function importLecture(
  boardId: string,
  entry: { lecture: CurriculumLecture; path: string[] },
): Promise<TrackerItem | null> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return null;
  if (importedLectureIds(liveItems(readRecords())).has(lectureKey(entry.lecture.id))) return null;
  const item = lectureToItem(boardId, b, entry);
  await tracker.put(item);
  return item;
}

/** Import every not-yet-imported lecture of a flattened selection in one
 *  batch. Returns the number of cards created. */
export async function importLectureEntries(
  boardId: string,
  entries: Array<{ lecture: CurriculumLecture; path: string[] }>,
): Promise<number> {
  const b = tracker.record(boardId);
  if (!b || b.type !== "board") return 0;
  const existing = importedLectureIds(liveItems(readRecords()));
  const fresh = entries.filter((e) => !existing.has(lectureKey(e.lecture.id)));
  if (!fresh.length) return 0;
  await tracker.putMany(fresh.map((e) => lectureToItem(boardId, b, e)));
  return fresh.length;
}

/* ── React hook ─────────────────────────────────────────────────────── */

/** Alive boards + items, live-updated from the storage cache. */
export function useTracker(): TrackerState {
  const [records, setRecords] = useState<Map<string, TrackerRecord>>(() => readRecords());
  const [hydrated, setHydrated] = useState(storage.isHydrated());
  const [readFailed, setReadFailed] = useState(() => storage.isHydrated() && storage.hydrationFailed());
  /** Cards this session moved out of a board that no longer exists. */
  const [rehomed, setRehomed] = useState(0);

  useEffect(() => {
    const offHydrated = storage.onHydrated(() => {
      setRecords(readRecords());
      setHydrated(true);
      setReadFailed(storage.hydrationFailed());
      // Seed once after hydration so the first visit never renders dead air.
      void ensureSeedBoard();
      // A board deleted on another device can strand the cards this device
      // added to it; re-home them rather than leave them invisible.
      void repairOrphanedItems().then((n) => { if (n > 0) setRehomed(n); });
    });
    const offChange = tracker.subscribe(() => {
      setRecords(readRecords());
      setHydrated(true);
      void repairOrphanedItems().then((n) => { if (n > 0) setRehomed(n); });
    });
    if (storage.isHydrated()) {
      setRecords(readRecords());
      setHydrated(true);
      setReadFailed(storage.hydrationFailed());
      void ensureSeedBoard();
    }
    return () => {
      offHydrated();
      offChange();
    };
  }, []);

  const retryRead = () => {
    void storage.ensureCacheHydrated().then(() => {
      setRecords(readRecords());
      setHydrated(true);
      setReadFailed(storage.hydrationFailed());
    });
  };

  return {
    boards: liveBoards(records),
    items: liveItems(records),
    hydrated,
    readFailed,
    retryRead,
    rehomed,
    clearRehomed: () => setRehomed(0),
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

let todoSeq = 0;
/** Fresh to-do row id — same sub-ms counter trick as record ids. */
function todoId(): string {
  todoSeq = (todoSeq + 1) % 1000;
  return `td-${String(Date.now()).slice(-6)}${String(todoSeq).padStart(2, "0")}`;
}
