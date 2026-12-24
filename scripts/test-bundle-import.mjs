#!/usr/bin/env node
/**
 * A resource bundle maps into our questions honestly - `npm run test:bundle-import`.
 *
 * The three things that can go wrong reading a bundle, all checked here:
 * a zero count taken as a measurement of zero ("0% got this right"), a row with
 * no answer marker dropped instead of refused, and the source's identity lost
 * so a re-import duplicates the bank.
 *
 * The two real bundles the user sent are exercised when they are on the box
 * (BUNDLE_FIXTURES=dir or the default /tmp/packs); without them the guard still
 * runs on synthetic rows, so CI keeps its teeth.
 */
const CLAIM = "runs: the bundle mapper over synthetic rows (and the real bundles when present), checking zero counts, refused rows and kept identity";
import { runNpx } from "./lib/npx.mjs";
import { existsSync, readFileSync } from "node:fs";
import { readBundleRows } from "../tools/bundle-rows.mjs";

const OUT = "out/.bundle-import.mjs";
runNpx(["esbuild", "src/lib/osler/banks/bundle.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${OUT}`, "--log-level=error"]);
const { readBundle } = await import(`../${OUT}`);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

const manifest = { resourceId: "pack_a", displayName: "Pack A", publisher: "Pub", version: "1" };

// ── a zero is absence, never a measurement ─────────────────────────────────
{
  const result = readBundle(manifest, {
    questions: [
      { id: 1, question: "Stem", corrAns: 1, pplTaken: 0, corrTaken: 0, subId: 1 },
      { id: 2, question: "Stem two", corrAns: 2, pplTaken: 900, corrTaken: 400 },
    ],
    answers: [
      { id: 1, qId: 1, answerId: 1, answerText: "A", correctPercentage: 0 },
      { id: 2, qId: 1, answerId: 2, answerText: "B", correctPercentage: 0 },
      { id: 3, qId: 2, answerId: 1, answerText: "A", correctPercentage: 0 },
      { id: 4, qId: 2, answerId: 2, answerText: "B", correctPercentage: 0 },
    ],
    meta: [{ qId: 1, difficulty: "easy" }],
    subjects: [{ id: 1, name: "Anatomy" }],
  });
  const [q1, q2] = result.questions;
  check(q1.pplTaken === null && q1.corrTaken === null, "a zero pass count must land as absent, not 0");
  check(q1.choiceStats === null, "all-zero per-choice uptake must land as absent");
  check(q2.pplTaken === 900 && q2.corrTaken === 400, "a real pass count must land as given");
  check(q1.difficulty === "easy", "difficulty is real data and must land");
  check(q1.chapter === "Anatomy", "the subject name resolves to the chapter");
}

// ── corrAns is 1-based, and a row without one is refused by name ───────────
{
  const result = readBundle(manifest, {
    questions: [
      { id: 10, question: "One", corrAns: 1 },
      { id: 11, question: "Two", corrAns: 2 },
      { id: 12, question: "Broken", corrAns: 0 },
      { id: 13, question: "   ", corrAns: 1 },
      { id: 14, question: "Out of range", corrAns: 9 },
      { id: 15, question: "No answers", corrAns: 1 },
    ],
    answers: [
      { id: 1, qId: 10, answerId: 1, answerText: "A" },
      { id: 2, qId: 10, answerId: 2, answerText: "B" },
      { id: 3, qId: 11, answerId: 1, answerText: "A" },
      { id: 4, qId: 11, answerId: 2, answerText: "B" },
      { id: 5, qId: 12, answerId: 1, answerText: "A" },
      { id: 6, qId: 13, answerId: 1, answerText: "A" },
      { id: 7, qId: 14, answerId: 1, answerText: "A" },
    ],
    meta: [],
  });
  check(result.questions.find((q) => q.id === "10").correct[0] === 0, "corrAns 1 is the first option");
  check(result.questions.find((q) => q.id === "11").correct[0] === 1, "corrAns 2 is the second option");
  const reasons = Object.fromEntries(result.refused.map((r) => [r.id, r.reason]));
  check(reasons["12"] === "no_correct_answer", "a row with corrAns 0 must be refused, not dropped");
  check(reasons["13"] === "empty_stem", "an empty stem must be refused");
  check(reasons["14"] === "answer_out_of_range", "an answer index past the options must be refused");
  check(reasons["15"] === "no_options", "a question with no answers must be refused");
  check(result.questions.length + result.refused.length === 6, "every row is either mapped or refused");
}

// ── corrAns names an answerId, not a position ──────────────────────────────
// answerId is the bundle's own numbering; nothing promises it is a gapless
// 1..N. A deleted middle option (ids 1, 3, 4) must not shift the correct
// marker onto the next option, and per-choice uptake keys by our position.
{
  const result = readBundle(manifest, {
    questions: [
      { id: 40, question: "Gap", corrAns: 3 },
      { id: 41, question: "Missing marker row", corrAns: 2 },
    ],
    answers: [
      { id: 1, qId: 40, answerId: 1, answerText: "A", correctPercentage: 10 },
      { id: 2, qId: 40, answerId: 3, answerText: "C", correctPercentage: 70 },
      { id: 3, qId: 40, answerId: 4, answerText: "D", correctPercentage: 20 },
      { id: 4, qId: 41, answerId: 1, answerText: "A" },
      { id: 5, qId: 41, answerId: 3, answerText: "C" },
    ],
    meta: [],
  });
  const q = result.questions.find((x) => x.id === "40");
  check(q && q.correct[0] === 1, "corrAns 3 with answerIds 1,3,4 marks the second option (answerId 3), not the third");
  check(q && q.choiceStats && q.choiceStats["1"] === 70 && q.choiceStats["2"] === 20, "per-choice uptake is keyed by option position, not answerId - 1");
  check(result.refused.some((r) => r.id === "41" && r.reason === "answer_out_of_range"), "a corrAns naming no answerId row is refused, not shifted onto a neighbour");
}

// ── the source's identity rides along ──────────────────────────────────────
{
  const result = readBundle(manifest, {
    questions: [{ id: 20, question: "Identity", corrAns: 1 }],
    answers: [{ id: 1, qId: 20, answerId: 1, answerText: "A" }],
    meta: [{ qId: 20, originalId: "orig-1", contentHash: null, extraJson: JSON.stringify({ content_hash: "abc123" }) }],
  });
  const q = result.questions[0];
  check(q.originalId === "orig-1", "the source's original id must be kept");
  check(q.contentHash === "abc123", "the content hash must be kept, including from extraJson");
  check(result.source.resourceId === "pack_a", "the bundle's identity must be reported");
}

// ── what the bundle does not carry is said, not assumed ────────────────────
{
  const result = readBundle(manifest, {
    questions: [{ id: 30, question: "Plain", corrAns: 1, pplTaken: 0, corrTaken: 0 }],
    answers: [{ id: 1, qId: 30, answerId: 1, answerText: "A", correctPercentage: 0 }],
    meta: [],
  });
  check(result.absent.passRate === true, "a bundle with no pass rate must say so");
  check(result.absent.perChoiceUptake === true, "a bundle with no uptake must say so");
  check(result.absent.groupedQuestions === true, "a bundle with no sets must say so");
}

// ── the real bundles, when they are on this box ────────────────────────────
{
  const root = process.env.BUNDLE_FIXTURES ?? "/tmp/packs";
  const cases = [
    { dir: `${root}/fmge/drillmed_FMGE_USMLE`, questions: 1000, mapped: 1000, refused: 0 },
    { dir: `${root}/general/drillmed_General`, questions: 1282, mapped: 1281, refused: 1 },
  ];
  for (const c of cases) {
    if (!existsSync(`${c.dir}/manifest.json`)) continue;
    const m = JSON.parse(readFileSync(`${c.dir}/manifest.json`, "utf8"));
    const rows = readBundleRows(c.dir, m);
    const result = readBundle(m, rows);
    check(result.questions.length === c.mapped, `${m.resourceId}: expected ${c.mapped} mapped, got ${result.questions.length}`);
    check(result.refused.length === c.refused, `${m.resourceId}: expected ${c.refused} refused, got ${result.refused.length}`);
    check(result.absent.passRate === true, `${m.resourceId}: pass rate is absent in this bundle`);
    check(result.absent.perChoiceUptake === true, `${m.resourceId}: per-choice uptake is absent in this bundle`);
  }
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} bundle import problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - zeros are absence, rows without an answer are refused by name, identity is kept");
