#!/usr/bin/env node
/**
 * Study-tracker domain logic: `npm run test:tracker-logic`.
 *
 * `src/lib/osler/tracker/logic.ts` is the pure half of the study tracker: local
 * dates, due buckets, checklist semantics, kanban lane grouping, and the
 * normalizer every cloud / P2P / backup merge runs through. It takes no I/O and
 * no React, so it can be exercised directly. None of it was covered before.
 *
 * The lane cases pin the bug fixed alongside this test: an item pointing at a
 * subject or field option that no longer exists (deleted on another device, or
 * on the other side of a merge) used to be pushed into the board's FIRST lane,
 * so the card rendered under the wrong subject and "unassigned" looked empty.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.tracker-logic.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/tracker/logic.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const L = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* ── fixtures ──────────────────────────────────────────────────────── */

const board = {
  id: "bd-1",
  type: "board",
  title: "Boards",
  subjects: [
    { id: "sub-a", label: "Medicine", color: "chart-1" },
    { id: "sub-b", label: "Surgery", color: "destructive" },
  ],
  fields: [
    {
      id: "fld-1",
      label: "Priority",
      options: [
        { id: "opt-hi", label: "High", color: "warning" },
        { id: "opt-lo", label: "Low", color: "info" },
      ],
    },
  ],
  prefs: { groupBy: "status", view: "kanban" },
  createdAt: 1,
  updatedAt: 2,
};

const mk = (over = {}) => ({
  id: "it-1",
  type: "item",
  boardId: "bd-1",
  title: "t",
  status: "not_started",
  subjectId: null,
  fieldValues: {},
  dueDate: null,
  todos: [],
  links: [],
  notes: "",
  createdAt: 10,
  updatedAt: 10,
  ...over,
});

const keys = (map) => [...map.keys()];
const ids = (arr) => arr.map((i) => i.id);

/* ── dates ─────────────────────────────────────────────────────────── */

eq(L.formatDate(new Date(2026, 0, 5)), "2026-01-05", "formatDate pads month and day");
eq(L.formatDate(new Date(2026, 11, 31)), "2026-12-31", "formatDate keeps a December day in December (no UTC shift)");

eq(L.dateNum("2026-11-14", "2026-01-05"), "14/11", "dateNum drops the year inside the current year");
eq(L.dateNum("2025-11-14", "2026-01-05"), "14/11/25", "dateNum keeps a two-digit year outside it");
eq(L.dateNum("2026-01-05", "2026-01-05"), "5/1", "dateNum does not zero-pad");

eq(L.addDays("2026-12-31", 1), "2027-01-01", "addDays crosses a year boundary");
eq(L.addDays("2026-03-01", -1), "2026-02-28", "addDays walks back into February");
eq(L.addDays("2024-02-28", 1), "2024-02-29", "addDays keeps a leap day");
eq(L.addDays("2026-12-10", 0), "2026-12-10", "addDays(0) is a no-op");

eq(L.formatDate(L.parseDueDate("nonsense")), L.todayLocal(), "parseDueDate falls back to today for garbage");
// Pinned as-is: the Date parser rolls an impossible day forward, so this is a
// lenient parse, not a validation point (normalizeRecord is where due dates are
// actually validated).
eq(L.formatDate(L.parseDueDate("2026-02-30")), "2026-03-02", "parseDueDate lets an impossible day roll into the next month");
eq(L.formatDate(L.parseDueDate("2026-02-14")), "2026-02-14", "parseDueDate keeps a real date");

/* ── month grid ────────────────────────────────────────────────────── */

for (const [year, month] of [[2026, 1], [2026, 10], [2026, 11], [2027, 0], [2024, 1]]) {
  for (const weekStart of [0, 1]) {
    const grid = L.monthGrid(year, month, weekStart);
    const label = `monthGrid(${year},${month},weekStart=${weekStart})`;
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const offset = (new Date(year, month, 1).getDay() - weekStart + 7) % 7;
    ok(grid.length % 7 === 0, `${label}: length ${grid.length} is a whole number of weeks`);
    eq(grid.length, Math.ceil((offset + daysInMonth) / 7) * 7, `${label}: exactly the weeks the month needs, no wasted trailing one`);
    ok(new Set(grid).size === grid.length, `${label}: no duplicated day`);
    eq(new Date(`${grid[0]}T00:00`).getDay(), weekStart, `${label}: the first cell is the week's first day`);
    eq(grid[0], L.formatDate(new Date(year, month, 1 - offset)), `${label}: the grid opens on the week holding the 1st`);
    const inMonth = grid.filter((d) => {
      const [y, m] = d.split("-").map(Number);
      return y === year && m === month + 1;
    });
    eq(inMonth.length, daysInMonth, `${label}: every day of the month appears once`);
    ok(grid.includes(L.formatDate(new Date(year, month, daysInMonth))), `${label}: the last day is in the grid`);
  }
}
eq(L.monthGrid(2026, 1, 0).length, 28, "February 2026 (28 days, starts Sunday) needs 4 rows");
eq(L.monthGrid(2026, 1, 1)[0], "2026-01-26", "February 2026 on a Monday grid leads with late January");
eq(L.monthGrid(2026, 10, 0)[0], "2026-11-01", "November 2026 starts on its own 1st");

/* ── due buckets ───────────────────────────────────────────────────── */

const T = "2026-12-10";
eq(L.dueBucket(null, T), "none", "no due date is its own bucket");
eq(L.dueBucket("", T), "none", "an empty due date is its own bucket");
eq(L.dueBucket("2026-12-10", T), "today", "the due date itself is today");
eq(L.dueBucket("2026-12-09", T), "overdue", "yesterday is overdue");
eq(L.dueBucket("2026-12-11", T), "week", "tomorrow is this week");
eq(L.dueBucket("2026-12-17", T), "week", "+7 days is still this week");
eq(L.dueBucket("2026-12-18", T), "later", "+8 days is later");
eq(L.dueBucket("2027-06-01", T), "later", "a far date is later");
eq(L.DUE_BUCKET_ORDER, ["overdue", "today", "week", "later", "none"], "due lanes run most-urgent first");

/* ── checklist ─────────────────────────────────────────────────────── */

eq(L.todoProgress(mk()), null, "no checklist reports null, not 0/0");
eq(
  L.todoProgress(
    mk({
      todos: [
        { id: "t1", text: "a", done: true },
        { id: "t2", text: "b", done: false },
        { id: "t3", text: "c", done: true, parentId: "t1" },
      ],
    }),
  ),
  { done: 2, total: 3 },
  "todoProgress counts every row, subtasks included",
);

const blocks = L.todoBlocks([
  { id: "a", text: "a", done: false },
  { id: "b", text: "b", done: false, parentId: "a" },
  { id: "c", text: "c", done: false, parentId: "a" },
  { id: "d", text: "d", done: false },
]);
eq(ids(blocks.map((b) => b.todo)), ["a", "d"], "todoBlocks keeps top-level rows in order");
eq(ids(blocks[0].subtasks), ["b", "c"], "todoBlocks attaches subtasks to their parent");
eq(
  ids(L.todoBlocks([{ id: "x", text: "x", done: false, parentId: "gone" }]).map((b) => b.todo)),
  ["x"],
  "a dangling parentId surfaces the row instead of hiding it",
);

/* ── status drops ──────────────────────────────────────────────────── */

const drop = mk({
  status: "in_progress",
  todos: [
    { id: "t1", text: "a", done: false },
    { id: "t2", text: "b", done: true },
  ],
});
eq(L.applyStatusDrop(drop, "done", 99).todos.map((t) => t.done), [true, true], "dropping into Done ticks every row");
eq(L.applyStatusDrop(drop, "not_started", 99).todos.map((t) => t.done), [false, false], "dropping into Not started clears every row");
eq(L.applyStatusDrop(drop, "in_progress", 99).todos.map((t) => t.done), [false, true], "dropping into In progress leaves an existing tick alone");
const fresh = mk({
  todos: [
    { id: "t1", text: "a", done: false },
    { id: "t2", text: "b", done: false },
  ],
});
eq(L.applyStatusDrop(fresh, "in_progress", 99).todos.map((t) => t.done), [true, false], "In progress starts the first row when nothing is ticked");
const dropped = L.applyStatusDrop(fresh, "done", 99);
eq(dropped.status, "done", "the drop sets the status");
eq(dropped.updatedAt, 99, "the drop stamps updatedAt");
eq(fresh.status, "not_started", "the drop does not mutate the input item");
eq(L.applyStatusDrop(mk(), "in_progress", 99).todos, [], "In progress on a checklist-less item is harmless");

/* ── lanes ─────────────────────────────────────────────────────────── */

eq(keys(L.groupItems(board, [], "status")), ["status:not_started", "status:in_progress", "status:done"], "status lanes render even when empty");
eq(keys(L.groupItems(board, [], "subject")), ["subject:sub-a", "subject:sub-b", "subject:unassigned"], "subject lanes trail unassigned");
eq(keys(L.groupItems(board, [], "due")), ["due:overdue", "due:today", "due:week", "due:later", "due:none"], "due lanes follow the bucket order");
eq(keys(L.groupItems(board, [], "field:fld-1")), ["field:fld-1:opt-hi", "field:fld-1:opt-lo", "field:fld-1:unassigned"], "field lanes trail unassigned");
eq(keys(L.groupItems(board, [], "field:fld-gone")), ["status:not_started"], "a deleted field falls back to one lane");

const byStatus = L.groupItems(board, [mk({ id: "a", status: "done" }), mk({ id: "b" })], "status");
eq(ids(byStatus.get("status:done")), ["a"], "an item lands in its status lane");
eq(ids(byStatus.get("status:not_started")), ["b"], "and the other one in its own");

const bySubject = L.groupItems(
  board,
  [
    mk({ id: "med", subjectId: "sub-a" }),
    mk({ id: "surg", subjectId: "sub-b" }),
    mk({ id: "none", subjectId: null }),
    mk({ id: "stale", subjectId: "sub-deleted" }),
  ],
  "subject",
);
eq(ids(bySubject.get("subject:sub-a")), ["med"], "an assigned subject files under its own lane");
eq(ids(bySubject.get("subject:sub-b")), ["surg"], "the second subject keeps its own lane");
eq(ids(bySubject.get("subject:unassigned")), ["none", "stale"], "a deleted subject files under unassigned, not the first lane");

const byField = L.groupItems(
  board,
  [
    mk({ id: "hi", fieldValues: { "fld-1": "opt-hi" } }),
    mk({ id: "stale", fieldValues: { "fld-1": "opt-deleted" } }),
    mk({ id: "blank" }),
  ],
  "field:fld-1",
);
eq(ids(byField.get("field:fld-1:opt-hi")), ["hi"], "a chosen option files under its own lane");
eq(ids(byField.get("field:fld-1:unassigned")), ["stale", "blank"], "a deleted option files under unassigned");

eq(L.laneKeyFor(board, mk({ subjectId: "sub-b" }), "subject"), "subject:sub-b", "laneKeyFor keeps a live subject");
eq(L.laneKeyFor(board, mk({ subjectId: "sub-deleted" }), "subject"), "subject:unassigned", "laneKeyFor sends a deleted subject to unassigned");
eq(L.laneKeyFor(board, mk({ fieldValues: { "fld-1": "opt-deleted" } }), "field:fld-1"), "field:fld-1:unassigned", "laneKeyFor sends a deleted option to unassigned");
eq(L.laneKeyFor(board, mk({ status: "done" }), "status"), "status:done", "laneKeyFor is plain laneOf for status lanes");

/* ── lane sorting ──────────────────────────────────────────────────── */

eq(
  ids(L.sortLaneItems([mk({ id: "c", order: 2 }), mk({ id: "a", order: 1 }), mk({ id: "b", order: 1 })])),
  ["a", "b", "c"],
  "manual order wins, ties fall back to creation order",
);
eq(
  ids(L.sortLaneItems([mk({ id: "c", order: 2 }), mk({ id: "a" }), mk({ id: "b", order: 1 })])),
  ["b", "c", "a"],
  "an unordered row sits after the ordered ones instead of jumping to the top",
);
eq(
  ids(L.sortLaneItems([mk({ id: "late", dueDate: "2026-12-20" }), mk({ id: "none" }), mk({ id: "soon", dueDate: "2026-12-11" })])),
  ["soon", "late", "none"],
  "untouched lanes read date-first, undated last",
);

/* ── lane assignment ───────────────────────────────────────────────── */

eq(L.assignLane(mk({ subjectId: "sub-a" }), "subject", "subject:unassigned", 5).subjectId, null, "dropping on unassigned clears the subject");
eq(L.assignLane(mk(), "subject", "subject:sub-b", 5).subjectId, "sub-b", "dropping on a subject assigns it");
eq(L.assignLane(mk(), "subject", "subject:sub-b", 5).updatedAt, 5, "lane assignment stamps updatedAt");
eq(
  L.assignLane(mk({ fieldValues: { "fld-1": "opt-hi", other: "x" } }), "field:fld-1", "field:fld-1:unassigned", 5).fieldValues,
  { other: "x" },
  "clearing one field option keeps the other fields",
);
eq(L.assignLane(mk(), "field:fld-1", "field:fld-1:opt-lo", 5).fieldValues, { "fld-1": "opt-lo" }, "dropping on an option sets it");

const today = L.todayLocal();
eq(L.assignLane(mk(), "due", "due:overdue", 5).dueDate, L.addDays(today, -1), "the overdue lane is yesterday");
eq(L.assignLane(mk(), "due", "due:today", 5).dueDate, today, "the today lane is today");
eq(L.assignLane(mk(), "due", "due:week", 5).dueDate, L.addDays(today, 2), "the week lane is +2 days");
eq(L.assignLane(mk(), "due", "due:none", 5).dueDate, null, "the none lane unschedules");
eq(L.dueBucketToDate("month", "2026-12-10"), "2026-12-24", "the month lane is +14 days");
eq(L.dueBucketToDate("later", "2026-12-10"), "2027-01-09", "the later lane is +30 days");
eq(L.dueBucketToDate("nonsense", "2026-12-10"), null, "an unknown bucket unschedules");

/* ── normalizer (untrusted merges) ─────────────────────────────────── */

eq(L.normalizeRecord(null), null, "normalizeRecord rejects null");
eq(L.normalizeRecord("nope"), null, "normalizeRecord rejects a string");
eq(L.normalizeRecord([]), null, "normalizeRecord rejects an array");
eq(L.normalizeRecord({ id: "it-1" }), null, "a record without updatedAt is not internalized");
eq(L.normalizeRecord({ id: "it-1", updatedAt: 1 }).id, "it-1", "a timestamped item survives");
eq(L.normalizeRecord({ id: "zz-1", updatedAt: 1 }), null, "an id without the bd-/it- prefix is rejected");

const nb = L.normalizeRecord({
  id: "bd-9",
  updatedAt: 7,
  title: "x".repeat(300),
  subjects: [
    { id: "s1", label: "ok", color: "chart-1" },
    { id: "s2", label: "bad colour", color: "neon" },
    { id: 3, label: "bad id", color: "chart-1" },
  ],
  fields: [
    { id: "f1", label: "Pri", options: [{ id: "o1", label: "High", color: "warning" }, { id: "o2", label: "bad", color: "neon" }] },
    { id: "f2", label: "no options" },
  ],
  prefs: { groupBy: "field:f1", view: "table", colWidths: { title: 240, bad: 10 } },
  createdAt: 3,
});
eq(nb.type, "board", "a bd- record is a board");
eq(nb.title.length, 200, "board titles are clamped");
eq(nb.subjects.map((s) => s.id), ["s1"], "subjects with an unknown colour are dropped");
eq(nb.fields.map((f) => f.id), ["f1"], "a field without options is dropped");
eq(nb.fields[0].options.map((o) => o.id), ["o1"], "options with an unknown colour are dropped");
eq(nb.prefs, { groupBy: "field:f1", view: "table", title: 240 }, "prefs keep a valid grouping, view and column widths");
eq(nb.createdAt, 3, "board createdAt survives");
eq(
  L.normalizeRecord({ id: "bd-9", updatedAt: 7, prefs: { groupBy: "nope", view: "nope" } }).prefs,
  { groupBy: "status", view: "kanban" },
  "unknown prefs fall back to the defaults",
);
eq(L.normalizeRecord({ id: "bd-9", updatedAt: 7, deletedAt: 4 }).deletedAt, 4, "a tombstone keeps its deletedAt");

const ni = L.normalizeRecord({
  id: "it-9",
  updatedAt: 7,
  title: "y".repeat(400),
  status: "archived",
  subjectId: 12,
  dueDate: "10/12/2026",
  notes: "z".repeat(12000),
  todos: [
    { id: "t1", text: "top" },
    { id: "t2", text: "child", parentId: "t1", done: 1 },
    { id: "t3", text: "grandchild", parentId: "t2" },
    { id: "t4", text: "dangling", parentId: "gone" },
    { id: "t5" },
    { text: "no id" },
  ],
  links: [
    { kind: "external", url: "https://example.org/x", title: "ok" },
    { kind: "external", url: "javascript:alert(1)", title: "xss" },
    { kind: "qbank", uid: "u1", title: "internal" },
  ],
  fieldValues: { "fld-1": 3, "fld-2": { nested: true }, "fld-3": null },
  order: 4,
  manualProgress: 148.6,
  sourceLectureId: "   ",
  sourceLectureLabel: "Lecture 4",
  createdAt: 2,
});
eq(ni.title.length, 300, "item titles are clamped");
eq(ni.status, "not_started", "an unknown status falls back to not_started");
eq(ni.subjectId, null, "a non-string subjectId is dropped");
eq(ni.dueDate, null, "a non-ISO due date is dropped");
eq(ni.notes.length, 10000, "notes are clamped");
eq(ni.todos.map((t) => t.id), ["t1", "t2", "t3", "t4"], "rows without an id or text are dropped");
eq(ni.todos[1].parentId, "t1", "a subtask keeps its parent");
eq(ni.todos[1].done, true, "a truthy done flag is coerced");
eq(ni.todos[2].parentId, "t1", "a subtask of a subtask folds up to the outer parent");
eq(ni.todos[3].parentId, undefined, "a dangling parent reference is dropped");
eq(ni.links.map((l) => l.kind), ["external", "qbank"], "a javascript: link is dropped, a content link survives");
eq(ni.fieldValues, { "fld-1": "3" }, "field values are flattened to strings, objects and nulls dropped");
eq(ni.order, 4, "manual lane order survives a merge");
eq(ni.manualProgress, 100, "manual progress is clamped to 0-100");
eq(ni.sourceLectureId, undefined, "a blank lecture id is dropped");
eq(ni.sourceLectureLabel, "Lecture 4", "a lecture label survives");
eq(ni.createdAt, 2, "item createdAt survives");

const cyc = L.normalizeRecord({
  id: "it-cyc",
  updatedAt: 7,
  todos: [
    { id: "a", text: "a", parentId: "b" },
    { id: "b", text: "b", parentId: "a" },
  ],
});
const cycParent = (id) => (cyc.todos.find((t) => t.id === id) || {}).parentId;
ok(!(cycParent("a") === "b" && cycParent("b") === "a"), "a parent cycle from a bad merge is cut");

/* ── links, colours, liveness ──────────────────────────────────────── */

ok(L.validLink({ kind: "external", url: "https://example.org", title: "t" }), "an https link is valid");
ok(L.validLink({ kind: "external", url: "http://example.org", title: "t" }), "an http link is valid");
ok(!L.validLink({ kind: "external", url: "javascript:alert(1)", title: "t" }), "a javascript: link is rejected");
ok(!L.validLink({ kind: "external", url: "data:text/html,<b>", title: "t" }), "a data: link is rejected");
ok(!L.validLink({ kind: "external", url: `https://example.org/${"a".repeat(2048)}`, title: "t" }), "an over-long url is rejected");
ok(L.validLink({ kind: "qbank", uid: "u1", title: "t" }), "a content link is valid");
ok(!L.validLink({ kind: "qbank", title: "t" }), "a content link without a uid is rejected");
ok(!L.validLink({ kind: "external", title: "t" }), "an external link without a url is rejected");
ok(!L.validLink({ title: "t" }), "a link without a kind is rejected");
ok(!L.validLink(null), "a null link is rejected");

ok(L.validStatus("done") && L.validStatus("in_progress") && L.validStatus("not_started"), "the three statuses are valid");
ok(!L.validStatus("archived") && !L.validStatus(1), "anything else is not");
ok(L.validColor("chart-1") && L.validColor("destructive"), "registry colours are valid");
ok(!L.validColor("neon") && !L.validColor(3), "unknown colours are not");

eq(L.isLive(undefined), false, "a missing record is not live");
eq(L.isLive({ id: "it-1", deletedAt: null }), true, "a record without a tombstone is live");
eq(L.isLive({ id: "it-1", deletedAt: 1 }), false, "a tombstoned record is not live");

eq(L.colWidthsOf({ a: 240, b: 39, c: 601, d: "x", "bad key!": 100 }), { a: 240 }, "column widths keep only in-range numbers under safe keys");
eq(L.colWidthsOf({ a: 240.4 }), { a: 240 }, "column widths are rounded");
eq(L.colWidthsOf({}), null, "no widths at all reports null, not an empty object");
eq(L.colWidthsOf(null), null, "a missing width map reports null");
const manyWidths = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`c${i}`, 100]));
eq(Object.keys(L.colWidthsOf(manyWidths)).length, 30, "column widths are capped at 30 entries");

/* ── result ────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\ntracker-logic: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("tracker-logic: all assertions passed");
