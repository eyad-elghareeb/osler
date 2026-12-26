#!/usr/bin/env node
/**
 * Site-wide question numbers: `npm run test:qid`.
 *
 * `src/lib/osler/qid.ts` is the single place that decides what a question
 * number is, who gets one, and what happens to it when a question is removed.
 * The backfill script and the content editor both go through it, so the rules
 * are pinned here:
 *
 *   - a stored number is bare digits, and "007", "Q-7", "-7", "7.5" are not it
 *   - a typed search box input: a bare number means "look in both spaces",
 *     Q- and T- narrow it, and nothing else parses
 *   - allocation takes the highest number already spoken for, retired ones
 *     included, so a number is never reissued
 *   - reconcile assigns a number to a new item, retires a removed one, and
 *     reports a repeated one without touching anything else in the pack
 */
import { createRequire } from "node:module";
import esbuild from "esbuild";

const CLAIM = "runs: the number rules through the real qid module, bundled with esbuild the way the editor and the backfill use it";

const OUT = "out/.qid.cjs";
await esbuild.build({
  stdin: {
    contents: 'export * from "./src/lib/osler/qid";\n',
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
});

const {
  normalizeQid,
  qidNumber,
  parseRefInput,
  allocateQid,
  collectPackItems,
  duplicateQids,
  reconcilePackIdentity,
  retireMergedQid,
  usedQids,
  QID_MAX,
} = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
let checks = 0;
function check(name, fn) {
  checks += 1;
  try {
    fn();
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what ?? "value"} — expected ${b}, got ${a}`);
}

/* ── the stored form ─────────────────────────────────────────────────── */

check("accepts bare digits", () => {
  eq(normalizeQid("1042"), "1042");
  eq(normalizeQid(" 1042 "), "1042");
  eq(normalizeQid("1"), "1");
  eq(normalizeQid(1042), "1042");
});

check("refuses padding, prefixes, signs and decimals", () => {
  for (const bad of ["007", "Q-1042", "T-1042", "-7", "7.5", "0", "", "  ", "١٠٤٢", "1e3", "99999999", null, undefined, {}, []]) {
    eq(normalizeQid(bad), null, `normalizeQid(${JSON.stringify(bad)})`);
  }
});

check("qidNumber reads through the normaliser", () => {
  eq(qidNumber("1042"), 1042);
  eq(qidNumber("007"), null);
  eq(qidNumber(12), 12);
});

/* ── what a search box input means ───────────────────────────────────── */

check("a bare number is ambiguous on purpose", () => {
  eq(parseRefInput("1042"), { kind: "any", number: 1042 });
  eq(parseRefInput(" 1042 "), { kind: "any", number: 1042 });
});

check("a prefix narrows without being required", () => {
  eq(parseRefInput("Q-1042"), { kind: "question", number: 1042 });
  eq(parseRefInput("q1042"), { kind: "question", number: 1042 });
  eq(parseRefInput("T-1042"), { kind: "ticket", number: 1042 });
  eq(parseRefInput("t 1042"), { kind: "ticket", number: 1042 });
});

check("a number written with its word parses, and the word says which space", () => {
  eq(parseRefInput("سؤال 1042"), { kind: "question", number: 1042 });
  eq(parseRefInput("Question 1042"), { kind: "question", number: 1042 });
  eq(parseRefInput("تذكرة 1042"), { kind: "ticket", number: 1042 });
  eq(parseRefInput("Ticket 1042"), { kind: "ticket", number: 1042 });
  eq(parseRefInput("سؤال: 1042"), { kind: "question", number: 1042 });
  // The word cannot rescue something that is not a number.
  eq(parseRefInput("سؤال ألف"), null);
  eq(parseRefInput("Question 1042a"), null);
});

check("Arabic-Indic digits name the same number", () => {
  eq(parseRefInput("١٠٤٢"), { kind: "any", number: 1042 });
  eq(parseRefInput("سؤال ١٠٤٢"), { kind: "question", number: 1042 });
  eq(parseRefInput("تذكرة ۱۰۴۲"), { kind: "ticket", number: 1042 });
  // Folding is not coercion: a padded Arabic number is still not a number.
  eq(parseRefInput("٠٠٧"), null);
});

check("anything that is not a number does not parse", () => {
  for (const bad of ["", "Q-", "1042a", "Q-1042x", "0", "page 1042", "AR-Q-001", "007"]) {
    eq(parseRefInput(bad), null, `parseRefInput(${JSON.stringify(bad)})`);
  }
});

/* ── allocation ──────────────────────────────────────────────────────── */

check("allocation takes the highest number plus one", () => {
  eq(allocateQid([]), "1");
  eq(allocateQid(["1", "2", "3"]), "4");
  eq(allocateQid(["7", "1042", "12"]), "1043");
  eq(allocateQid([null, "", "007", 5]), "6");
});

check("allocation never passes the ceiling", () => {
  eq(allocateQid([String(QID_MAX)]), String(QID_MAX));
});

/* ── the pack ────────────────────────────────────────────────────────── */

const pack = () => ({
  meta: { uid: "demo", title: "Demo" },
  type: "quiz",
  questions: [
    { id: "q-1", qid: "1042", question: "One?", options: ["a", "b"], correct: 0, explanation: "" },
    { id: "q-2", qid: "1043", question: "Two?", options: ["a", "b"], correct: 0, explanation: "" },
  ],
  passages: [{ id: "p-1", content: "Passage", questions: [{ id: "q-3", qid: "1044", question: "Three?", options: ["a"], correct: 0, explanation: "" }] }],
  emqs: [{ id: "e-1", theme: "Theme", options: ["x"], stems: [{ id: "s-1", qid: "1045", question: "Stem?", correct: 0, explanation: "" }] }],
  prompts: [{ id: "w-1", qid: "1046", prompt: "Write", rubric: [] }],
});

check("collects every addressable item, containers excluded", () => {
  const refs = collectPackItems(pack());
  eq(refs.map((r) => [r.collection, r.id, r.qid]), [
    ["questions", "q-1", "1042"],
    ["questions", "q-2", "1043"],
    ["prompts", "w-1", "1046"],
    ["passages", "q-3", "1044"],
    ["emqs", "s-1", "1045"],
  ]);
});

check("an item with no id is not addressable", () => {
  const refs = collectPackItems({ questions: [{ question: "no id" }, { id: "q-1" }] });
  eq(refs.map((r) => r.id), ["q-1"]);
});

check("repeated numbers are reported once", () => {
  const p = pack();
  p.questions[1].qid = "1042";
  p.questions.push({ id: "q-9", qid: "1042" });
  eq(duplicateQids(p), ["1042"]);
});

/* ── reconcile: the editor's single identity pass ────────────────────── */

check("a new item gets the next number and nothing else changes", () => {
  const prev = pack();
  const next = pack();
  next.questions.push({ id: "q-4", question: "Four?", options: ["a"], correct: 0, explanation: "" });
  let n = 1046;
  const res = reconcilePackIdentity(prev, next, { allocate: () => String((n += 1)), now: "2026-12-22T00:00:00.000Z" });
  eq(res.assigned, ["1047"]);
  eq(res.next.questions[2].qid, "1047");
  eq(res.next.questions[2].id, "q-4");
  eq(res.next.questions[2].question, "Four?");
  eq(res.retired, []);
  eq(res.next.retiredQids, undefined);
});

check("removing an item retires its number, keeping a trace", () => {
  const prev = pack();
  const next = pack();
  next.questions = next.questions.filter((q) => q.id !== "q-2");
  const res = reconcilePackIdentity(prev, next, { allocate: () => "9999", now: "2026-12-22T00:00:00.000Z" });
  eq(res.assigned, []);
  eq(res.retired, [{ qid: "1043", id: "q-2", reason: "removed", at: "2026-12-22T00:00:00.000Z" }]);
  eq(res.next.retiredQids.map((r) => r.qid), ["1043"]);
});

check("re-saving the same removal does not stack a second record", () => {
  const prev = pack();
  const next = pack();
  next.questions = next.questions.filter((q) => q.id !== "q-2");
  const first = reconcilePackIdentity(prev, next, { allocate: () => "9999", now: "2026-12-22T00:00:00.000Z" });
  const second = reconcilePackIdentity(first.next, first.next, { allocate: () => "9999", now: "2026-12-22T00:00:01.000Z" });
  eq(second.retired, []);
  eq(second.next.retiredQids.length, 1);
});

check("moving a question between collections keeps its number", () => {
  const prev = pack();
  const next = pack();
  const moved = next.questions.pop(); // q-2
  next.prompts.push({ id: moved.id, qid: moved.qid, prompt: "Moved", rubric: [] });
  const res = reconcilePackIdentity(prev, next, { allocate: () => "9999", now: "2026-12-22T00:00:00.000Z" });
  eq(res.assigned, []);
  eq(res.retired, []);
  eq(res.next.prompts.find((p) => p.id === "q-2").qid, "1043");
});

check("an invalid stored number is replaced, and the old value is not a number", () => {
  const prev = { questions: [{ id: "q-1", qid: "Q-1042" }] };
  const next = { questions: [{ id: "q-1", qid: "Q-1042" }] };
  const res = reconcilePackIdentity(prev, next, { allocate: () => "2000", now: "2026-12-22T00:00:00.000Z" });
  eq(res.assigned, ["2000"]);
  eq(res.next.questions[0].qid, "2000");
});

check("a merge retires the loser and points at the survivor", () => {
  const p = pack();
  const record = retireMergedQid(p, { qid: "1043", id: "q-2" }, "1042", "2026-12-22T00:00:00.000Z");
  eq(record, { qid: "1043", id: "q-2", reason: "merged", at: "2026-12-22T00:00:00.000Z", into: "1042" });
  eq(retireMergedQid(p, { qid: "1043", id: "q-2" }, "1042", "2026-12-22T00:00:01.000Z"), null);
});

check("used numbers include retirements, so allocation skips them", () => {
  const p = pack();
  p.retiredQids = [{ qid: "1047", id: "q-gone", reason: "removed", at: "2026-12-22T00:00:00.000Z" }];
  eq(usedQids(p, ["1048"]).sort(), ["1042", "1043", "1044", "1045", "1046", "1047", "1048"]);
  eq(allocateQid(usedQids(p)), "1048");
  eq(allocateQid(usedQids(p, ["1048"])), "1049");
});

/* ── result ──────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\n✗ question numbers — ${failures.length} of ${checks} checks failed`);
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`✓ question numbers — ${checks} checks passed`);
console.log(`  ${CLAIM}`);
