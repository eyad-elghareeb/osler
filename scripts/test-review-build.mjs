#!/usr/bin/env node
/**
 * The review join: `npm run test:review-build`.
 *
 * `buildReviewCandidates` is the one place the pool, the progress records and
 * the ordering meet, and it is the kind of seam that fails silently: the list
 * renders, it is just missing the questions or the wrong ones. So the join is
 * pinned on the things that have gone wrong in this codebase before —
 * field names from the pool rather than from raw JSON, the shared wrong/flagged
 * predicates, the resolution setting, a record with zero attempts, a dismissed
 * question, and the two tie-break indexes.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const OUT = "out/.review-build.cjs";
fs.mkdirSync("out", { recursive: true });
let mod = null;
let poolMod = null;
try {
  await esbuild.build({
    entryPoints: ["src/lib/osler/review-build.ts", "src/lib/osler/qbank-pool.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out/.review-build",
    logLevel: "silent",
  });
  mod = require(path.resolve("out/.review-build/review-build.js"));
  poolMod = require(path.resolve("out/.review-build/qbank-pool.js"));
} catch (e) {
  console.log("  FAIL review-build module missing or unbuildable:", String(e.message).split("\n")[0]);
}
if (!mod || !poolMod) process.exit(1);

const { buildReviewCandidates, recordIndex, treeHasWeightedFile } = mod;
const { contentToQuestions } = poolMod;

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) console.log(`  ok   ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`);
  }
};
const eq = (actual, expected, label) => check(label, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

/* ── a real pack, through the pool, into candidates ─────────────────── */

const fixture = JSON.parse(fs.readFileSync("public/osler-content/qbank/cardiology/acute-coronary/questions.json", "utf8"));
const questions = contentToQuestions(fixture, "quiz-ac", "Acute Coronary");
const packs = [{ uid: "quiz-ac", title: "Acute Coronary", reviewWeight: 60, questions }];
const candidates = buildReviewCandidates(packs, new Map());
check("a real pack produces candidates", candidates.length > 0, `got ${candidates.length}`);
check("every candidate keeps its pack uid", candidates.every((c) => c.uid === "quiz-ac"));
check("every candidate inherits its file's weight", candidates.every((c) => c.fileWeight === 60));
eq(candidates.map((c) => c.questionIndex), candidates.map((_, i) => i), "question index follows pool order");
check("with no records, nothing is wrong or flagged", candidates.every((c) => !c.wrong && !c.flagged));
check("with no records, everything is unseen", candidates.every((c) => c.lastTouched === null && c.attempts === 0));

/* ── the wrong/flagged predicates come from the shared ones ─────────── */

const qid = candidates[0].id;
const record = (over = {}) => ({ uid: "quiz-ac", qid, attempts: 1, correctCount: 0, correct: false, timestamp: NOW - 2 * DAY, ...over });

const latestWrong = buildReviewCandidates(packs, recordIndex([record()]), "override")[0];
check("a latest wrong answer is wrong under override", latestWrong.wrong === true);
check("and its last-touched time comes through", latestWrong.lastTouched === NOW - 2 * DAY);

const retried = buildReviewCandidates(packs, recordIndex([record({ attempts: 2, correctCount: 1, correct: true })]), "override")[0];
check("a later correct answer clears 'wrong' under override", retried.wrong === false);
const accumulated = buildReviewCandidates(packs, recordIndex([record({ attempts: 2, correctCount: 1, correct: true })]), "accumulate")[0];
check("but not under accumulate", accumulated.wrong === true);

const dismissed = buildReviewCandidates(packs, recordIndex([record({ dismissed: true })]), "override")[0];
check("a dismissed question is never wrong", dismissed.wrong === false);
check("and it is marked dismissed", dismissed.dismissed === true);

const flagged = buildReviewCandidates(packs, recordIndex([record({ correct: true, correctCount: 1, flagged: true })]), "override")[0];
check("a flagged question carries the flag", flagged.flagged === true);

const zeroAttempts = buildReviewCandidates(packs, recordIndex([record({ attempts: 0, correctCount: 0, correct: false, timestamp: NOW })]), "override")[0];
check("a record with zero attempts reads as unseen", zeroAttempts.lastTouched === null && zeroAttempts.attempts === 0);
check("and a zero-attempt record is not wrong", zeroAttempts.wrong === false);

/* ── packs, weights and order ───────────────────────────────────────── */

const second = buildReviewCandidates(
  [
    { uid: "a", title: "A", reviewWeight: 0, questions },
    { uid: "b", title: "B", reviewWeight: 30, questions },
  ],
  new Map(),
);
check("pack index follows the caller's pack order", second[0].packIndex === 0 && second[questions.length].packIndex === 1);
check("a pack with no weight gives its questions no weight", second[0].fileWeight === 0);
check("a weighted pack gives every question its weight", second[questions.length].fileWeight === 30);

/* ── written prompts never reach the list ───────────────────────────── */

const mixed = contentToQuestions(
  { type: "mixed", questions: [{ id: "m1", question: "MCQ?", options: ["a", "b"], correct: 1, explanation: "" }], prompts: [{ id: "w1", prompt: "Explain", modelAnswer: "x", rubric: ["a"] }] },
  "mixed-1",
  "Mixed",
);
const mixedCandidates = buildReviewCandidates([{ uid: "mixed-1", questions: mixed }], new Map());
eq(mixedCandidates.map((c) => c.id), ["m1"], "only answerable questions become candidates");

/* ── the gate reads the manifest, not the content ───────────────────── */

const tree = [
  { title: "Folder", items: [{ title: "Pack", items: [] }, { title: "Weighted", reviewWeight: 45, items: [] }] },
];
check("a weighted leaf anywhere in the tree opens the gate", treeHasWeightedFile(tree) === true);
check("a tree with no weights keeps it closed", treeHasWeightedFile([{ title: "Folder", items: [{ title: "Pack", items: [] }] }]) === false);
check("a weight of zero is not a weight", treeHasWeightedFile([{ reviewWeight: 0, items: [] }]) === false);

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
