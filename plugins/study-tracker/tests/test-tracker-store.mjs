#!/usr/bin/env node
/**
 * Study tracker store mutators: `npm run test:tracker-store`.
 *
 * `plugins/study-tracker/src/lib/store.ts` is the write path for every tracker edit:
 * cards, boards, subjects, fields and the nested to-do tree. It sits on a
 * write-through store, so a wrong mutation is persisted and synced before
 * anyone sees it. The failures that matter are the silent ones: a delete that
 * only hides the board and leaves its cards behind, a subject or field option
 * delete that leaves cards pointing at a value that no longer exists, a
 * to-do move that loses a parent's subtasks, a convert that drops the row
 * without spawning the card.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import { runNpx } from "../../../scripts/lib/npx.mjs";

// The store talks to the storage singleton; this stub stands in for it and
// keeps the records in a global the test can reset and inspect.
fs.writeFileSync("out/.tracker-storage-stub.js", `
const map = () => globalThis.__trackerRecords;
export const tracker = {
  records: () => Object.fromEntries(map()),
  record: (id) => (map().has(id) ? map().get(id) : null),
  put: async (record) => { map().set(record.id, record); globalThis.__trackerPuts.push(record.id); },
  putMany: async (records) => {
    globalThis.__trackerBatches.push(records.length);
    for (const record of records) { map().set(record.id, record); globalThis.__trackerPuts.push(record.id); }
  },
};
export const storage = {};
`);

runNpx(
  ["esbuild", "plugins/study-tracker/src/lib/store.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@/lib/osler/storage=./out/.tracker-storage-stub.js", "--alias:@=./src", "--outfile=out/.tracker-store.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const store = requireBundle("../../../out/.tracker-store.cjs");
const {
  liveBoards, liveItems, ensureSeedBoard, createBoard, updateBoard, deleteBoard,
  createItem, updateItem, deleteItem, moveItem, dropItemToStatus, moveItemToLane, reorderLaneItem,
  addSubject, deleteSubject, addField, deleteField, deleteFieldOption, setItemFieldValue,
  toggleTodo, removeTodo, editTodo, addSubtask, moveTodo, setTodoParent, convertTodoToItem,
  lectureKey, importedLectureIds,
} = store;

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const fresh = () => {
  globalThis.__trackerRecords = new Map();
  globalThis.__trackerPuts = [];
  globalThis.__trackerBatches = [];
};
const rec = (id) => globalThis.__trackerRecords.get(id);
const puts = () => globalThis.__trackerPuts.length;
const all = () => [...globalThis.__trackerRecords.values()];

// --- seeding and boards ----------------------------------------------------
fresh();
const seed = await ensureSeedBoard();
ok(seed && seed.type === "board", "the first visit seeds a board");
eq(liveBoards(new Map(Object.entries(Object.fromEntries(globalThis.__trackerRecords)))).length, 1, "and only one board exists");
eq(await ensureSeedBoard(), null, "a second visit does not seed another board");
eq(globalThis.__trackerPuts.length, 1, "and writes nothing");

fresh();
const board = await createBoard("Final prep");
eq(board.type, "board", "createBoard makes a board record");
eq(rec(board.id).title, "Final prep", "which is persisted with its title");
eq(rec(board.id).subjects.length > 0, true, "a new board starts with the default subjects");
eq(rec(board.id).prefs.groupBy, "status", "and groups by status by default");
eq(liveBoards(new Map(Object.entries(Object.fromEntries(globalThis.__trackerRecords)))).map((b) => b.id), [board.id], "the live list holds it");

await updateBoard(board.id, { title: "Renamed" });
eq(rec(board.id).title, "Renamed", "a board title can be changed");
ok(rec(board.id).updatedAt >= board.updatedAt, "and the record is stamped");
const before = puts();
await updateBoard("nope", { title: "x" });
eq(puts(), before, "updating a board that does not exist writes nothing");

// --- deleting a board takes its cards with it ------------------------------
fresh();
const b1 = await createBoard("One");
const b2 = await createBoard("Two");
const i1 = await createItem(b1.id, { title: "Card A" });
const i2 = await createItem(b1.id, { title: "Card B" });
const i3 = await createItem(b2.id, { title: "Card C" });
await deleteItem(i2.id);
globalThis.__trackerBatches.length = 0;
await deleteBoard(b1.id);
eq(rec(b1.id).deletedAt !== undefined && rec(b1.id).deletedAt !== null, true, "the board is tombstoned, not dropped");
eq(rec(i1.id).deletedAt !== undefined && rec(i1.id).deletedAt !== null, true, "and its live cards are tombstoned with it");
eq(rec(i3.id).deletedAt ?? null, null, "cards on another board are untouched");
eq(globalThis.__trackerBatches, [2], "the whole delete is one batch: the board plus its one live card");
const afterDelete = puts();
await deleteBoard(b1.id);
eq(puts(), afterDelete, "deleting an already-deleted board writes nothing");

// --- cards -----------------------------------------------------------------
fresh();
const b = await createBoard("Cards");
const card = await createItem(b.id, { title: "Card" });
eq(rec(card.id).status, "not_started", "a new card starts not started");
eq(rec(card.id).boardId, b.id, "and belongs to its board");

const stamped = rec(card.id).updatedAt;
await new Promise((resolve) => setTimeout(resolve, 2));
await updateItem(card.id, { title: "Edited", notes: "note" });
eq([rec(card.id).title, rec(card.id).notes], ["Edited", "note"], "an edit applies its patch");
ok(rec(card.id).updatedAt > stamped, "and re-stamps the record");
const beforeMissing = puts();
await updateItem("nope", { title: "x" });
eq(puts(), beforeMissing, "editing a missing card writes nothing");

await deleteItem(card.id);
ok(rec(card.id).deletedAt != null, "deleting a card tombstones it rather than removing it");
eq(liveItems(new Map(Object.entries(Object.fromEntries(globalThis.__trackerRecords)))).length, 0, "and it leaves the live list");
const beforeTwice = puts();
await deleteItem(card.id);
eq(puts(), beforeTwice, "deleting it twice writes nothing");

const mover = await createItem(b.id, { title: "Mover" });
const other = await createBoard("Other");
await moveItem(mover.id, other.id);
eq(rec(mover.id).boardId, other.id, "a card can move to another board");

// --- kanban drops ----------------------------------------------------------
fresh();
const kb = await createBoard("Kanban");
const todos = [
  { id: "t1", text: "one", done: false },
  { id: "t2", text: "two", done: false },
];
const kanbanCard = await createItem(kb.id, { title: "K", todos });
await dropItemToStatus(kanbanCard.id, "done");
eq(rec(kanbanCard.id).status, "done", "dropping into Done sets the status");
eq(rec(kanbanCard.id).todos.map((t) => t.done), [true, true], "and ticks the whole checklist");
await dropItemToStatus(kanbanCard.id, "not_started");
eq(rec(kanbanCard.id).todos.map((t) => t.done), [false, false], "dropping back to Not started unticks it");
await dropItemToStatus(kanbanCard.id, "in_progress");
eq(rec(kanbanCard.id).todos.map((t) => t.done), [true, false], "and In progress starts the first row");

await moveItemToLane(kanbanCard.id, "status", "status:done", 7);
eq([rec(kanbanCard.id).status, rec(kanbanCard.id).order], ["done", 7], "dropping into a status lane carries the status and the order");

// --- reordering inside a lane ---------------------------------------------
fresh();
const rb = await createBoard("Reorder");
const r1 = await createItem(rb.id, { title: "R1" });
const r2 = await createItem(rb.id, { title: "R2" });
const r3 = await createItem(rb.id, { title: "R3" });
await reorderLaneItem(rb.id, "status", "status:not_started", r3.id, 0);
eq([r1, r2, r3].map((r) => rec(r.id).order), [2, 3, 1], "the dragged card lands at the requested index and the lane is renumbered from 1");
eq(globalThis.__trackerBatches.at(-1), 3, "the reorder is one batch of the whole lane");
const beforeReorder = puts();
await reorderLaneItem(rb.id, "status", "status:done", r3.id, 0);
eq(puts(), beforeReorder, "a card that is not in the target lane is left alone");

// --- subjects --------------------------------------------------------------
fresh();
const sb = await createBoard("Subjects");
const subjectCard = await createItem(sb.id, { title: "S", subjectId: rec(sb.id).subjects[0].id });
const subjectId = rec(sb.id).subjects[0].id;
await addSubject(sb.id, "   ", "chart-1");
eq(rec(sb.id).subjects.length, 8, "a blank subject label is ignored");
await addSubject(sb.id, "  Anatomy  ", "chart-2");
eq(rec(sb.id).subjects.at(-1).label, "Anatomy", "a new subject is trimmed and added");
eq(rec(sb.id).subjects.at(-1).id.startsWith("sub-"), true, "with a generated id");

await deleteSubject(sb.id, subjectId);
eq(rec(sb.id).subjects.some((s) => s.id === subjectId), false, "the subject is removed from the board");
eq(rec(subjectCard.id).subjectId, null, "and cards pointing at it are retargeted to no subject");

// --- fields and options ----------------------------------------------------
fresh();
const fb = await createBoard("Fields");
await addField(fb.id, "   ", []);
eq(rec(fb.id).fields.length, 0, "a blank field label is ignored");
await addField(fb.id, " Priority ", [{ id: "opt-1", label: "High", color: "destructive" }]);
const field = rec(fb.id).fields[0];
eq(field.label, "Priority", "a new field is trimmed and added");
eq(field.options.map((o) => o.id), ["opt-1"], "with its options");

const fieldCard = await createItem(fb.id, { title: "F", fieldValues: { [field.id]: "opt-1", "other-field": "keep" } });
await deleteFieldOption(fb.id, field.id, "opt-1");
eq(rec(fb.id).fields[0].options.length, 0, "the option is removed from the field");
eq(rec(fieldCard.id).fieldValues, { "other-field": "keep" }, "and only the cards using it lose their value, in the same batch");
ok(globalThis.__trackerBatches.at(-1) >= 2, "the board update and the card fix are one batch");

const fieldCard2 = await createItem(fb.id, { title: "G" });
await setItemFieldValue(fieldCard2.id, field.id, "opt-9");
eq(rec(fieldCard2.id).fieldValues[field.id], "opt-9", "a field value can be set");
await setItemFieldValue(fieldCard2.id, field.id, null);
eq(field.id in rec(fieldCard2.id).fieldValues, false, "and cleared by passing null");

await deleteField(fb.id, field.id);
eq(rec(fb.id).fields.length, 0, "a whole field can be deleted");

// --- the to-do tree --------------------------------------------------------
fresh();
const tb = await createBoard("Todos");
const treeCard = await createItem(tb.id, {
  title: "Tree",
  todos: [
    { id: "a", text: "A", done: false },
    { id: "b", text: "B", done: true },
  ],
});
await toggleTodo(treeCard.id, "a");
eq(rec(treeCard.id).todos.map((t) => t.done), [true, true], "a to-do can be ticked");
await toggleTodo(treeCard.id, "b");
eq(rec(treeCard.id).todos.map((t) => t.done), [true, false], "and unticked");
await editTodo(treeCard.id, "b", { text: "B2" });
eq(rec(treeCard.id).todos[1].text, "B2", "a to-do's text can be edited");

await addSubtask(treeCard.id, "a", "  child  ");
const withSub = rec(treeCard.id).todos;
eq(withSub.length, 3, "a subtask is added");
eq([withSub[1].text, withSub[1].parentId], ["child", "a"], "trimmed, and parented to its row");
await addSubtask(treeCard.id, "a", "   ");
eq(rec(treeCard.id).todos.length, 3, "a blank subtask is ignored");
await addSubtask(treeCard.id, "missing", "x");
eq(rec(treeCard.id).todos.length, 3, "and so is one whose parent is gone");

// A top-level row moves as a block, subtasks included.
await moveTodo(treeCard.id, "a", 1);
eq(rec(treeCard.id).todos.map((t) => t.id), ["b", "a", withSub[1].id], "moving a row down takes its subtask with it");
await moveTodo(treeCard.id, "a", -1);
eq(rec(treeCard.id).todos.map((t) => t.id), ["a", withSub[1].id, "b"], "and moving it back up keeps them together");
const beforeMove = puts();
await moveTodo(treeCard.id, "a", -1);
eq(puts(), beforeMove, "a row at the top cannot move further up");

// Indent and outdent.
const indentCard = await createItem(tb.id, {
  title: "Indent",
  todos: [
    { id: "p", text: "P", done: false },
    { id: "q", text: "Q", done: false },
    { id: "r", text: "R", done: false },
  ],
});
await setTodoParent(indentCard.id, "q", true);
eq(rec(indentCard.id).todos.find((t) => t.id === "q").parentId, "p", "indenting nests a row under the one above it");
await setTodoParent(indentCard.id, "p", true);
eq(rec(indentCard.id).todos.find((t) => t.id === "p").parentId, undefined, "the first row cannot be indented");
await setTodoParent(indentCard.id, "q", true);
eq(rec(indentCard.id).todos.filter((t) => t.id === "q").length, 1, "an already-indented row is not indented twice");
await setTodoParent(indentCard.id, "q", false);
eq(rec(indentCard.id).todos.find((t) => t.id === "q").parentId, undefined, "outdenting clears the parent");
eq(rec(indentCard.id).todos.map((t) => t.id), ["p", "q", "r"], "and lands right after its former parent's block");

// A row that has subtasks cannot be indented under another row.
const carryCard = await createItem(tb.id, {
  title: "Carry",
  todos: [
    { id: "x", text: "X", done: false },
    { id: "y", text: "Y", done: false },
    { id: "z", text: "Z", done: false, parentId: "y" },
  ],
});
await setTodoParent(carryCard.id, "y", true);
eq(rec(carryCard.id).todos.find((t) => t.id === "y").parentId, undefined, "a row that already has subtasks is refused an indent");

// --- converting a to-do into a card ---------------------------------------
fresh();
const cb = await createBoard("Convert");
const convertCard = await createItem(cb.id, {
  title: "Source",
  todos: [
    { id: "row", text: "  Make a card  ", done: false, link: { kind: "external", url: "https://example.com", title: "Link" } },
    { id: "sub", text: "subtask", done: true, parentId: "row" },
    { id: "keep", text: "keep me", done: false },
  ],
});
globalThis.__trackerBatches.length = 0;
const spawned = await convertTodoToItem(convertCard.id, "row");
eq(spawned.title, "Make a card", "the row's text becomes the new card's title, trimmed");
eq(spawned.links.map((l) => l.url), ["https://example.com"], "its link carries over");
eq(spawned.todos.map((t) => t.text), ["subtask"], "and its subtasks become the new card's rows");
if (spawned.todos[0]) eq(spawned.todos[0].parentId, undefined, "which are top level on the new card");
eq(rec(convertCard.id).todos.map((t) => t.id), ["keep"], "the source row and its subtasks are removed");
eq(globalThis.__trackerBatches, [2], "the removal and the spawn are one batch");
eq(rec(spawned.id).boardId, cb.id, "the new card lands on the same board");
eq(await convertTodoToItem(convertCard.id, "missing"), null, "converting a row that is gone returns nothing");

// --- curriculum helpers ----------------------------------------------------
eq(lectureKey("lec-1"), "curriculum::lecture::lec-1", "the curriculum key namespaces the lecture id");
eq([...importedLectureIds([{ sourceLectureId: "a" }, { sourceLectureId: null }, { sourceLectureId: "b" }])], ["a", "b"], "imported lectures are the live cards that name one");

if (failures.length) {
  console.error(`test:tracker-store - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:tracker-store - ok");
