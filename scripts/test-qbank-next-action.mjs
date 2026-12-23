#!/usr/bin/env node
/**
 * The Q-Bank hub's next-action strip must tell the truth about written work
 * and weakest topics — `npm run test:qbank-next-action`.
 *
 * Three lies this pins shut:
 *  - a written session counted by MCQ `answers` alone reads "0/N attempted"
 *    even with drafted essays in it;
 *  - an archived written draft (preserved when another session displaced
 *    it) could be reviewed read-only but never finished, and must not be
 *    offered twice while it is the active session;
 *  - a "weakest topic" needs real evidence (>= 3 attempts) and must
 *    actually be weak, per family — quiz records never make a written
 *    suggestion and vice versa.
 */
const CLAIM = "runs: the real qbank next-action module, bundled with esbuild, over written-draft progress, archived-draft offer and weakest-topic cases";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.qbank-next-action.cjs";
runNpx([
  "esbuild", "src/lib/osler/qbank/next-action.ts",
  "--bundle", "--platform=node", "--format=cjs",
  `--outfile=${OUT}`, "--log-level=error",
  "--alias:@/lib/osler/metrics=./src/lib/osler/metrics.ts",
  "--alias:@/lib/osler/storage=./src/lib/osler/storage.ts",
]);
const {
  weakestTopicForFamily,
  draftProgress,
  countTouchedQuestions,
  findResumableWrittenDraft,
} = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const NOW = 1_000_000_000_000;

const record = (engine, tags, correct, attempts = 1, correctCount = correct ? 1 : 0) => ({
  uid: "pack-1", qid: `q-${Math.random()}`, engine, correct, flagged: false,
  timestamp: NOW, attempts, correctCount, tags,
});

// ── weakest topic: evidence + actually weak + per family ──────────────────
{
  const quizRecords = [
    record("quiz", ["Cardiology"], false, 4, 1),
    record("bank", ["Neurology"], true, 4, 4),
    record("written", ["Cardiology"], false, 4, 0),
  ];
  const quizWeak = weakestTopicForFamily(quizRecords, "quiz");
  check(quizWeak?.label === "Cardiology" && quizWeak.accuracy === 25,
    "quiz weakest topic comes from quiz+bank records only");
  const writtenWeak = weakestTopicForFamily(quizRecords, "written");
  check(writtenWeak?.label === "Cardiology" && writtenWeak.accuracy === 0,
    "written weakest topic comes from written records only");

  check(weakestTopicForFamily([record("quiz", ["Renal"], false, 2, 0)], "quiz") === null,
    "fewer than 3 attempts is not evidence of weakness");
  check(weakestTopicForFamily([record("quiz", ["Renal"], true, 10, 9)], "quiz") === null,
    "a 90% topic is not offered as a weakness to train");
  check(weakestTopicForFamily([], "written") === null, "no records, no suggestion");
}

// ── written progress counts drafts, not just answers ──────────────────────
{
  const session = {
    questions: [{ id: "w1" }, { id: "w2" }, { id: "w3" }, { id: "m1", correct: 1 }],
    answers: { 3: 1 },
    writtenDrafts: {
      w1: { text: "essay", rubricChecked: [], submitted: true },
      w2: { text: "half an essay", rubricChecked: [], submitted: false },
      w3: { text: "   ", rubricChecked: [], submitted: false },
    },
  };
  check(countTouchedQuestions(session) === 3,
    "drafted + submitted + answered count; a blank draft does not");
  const counts = draftProgress(session.writtenDrafts);
  check(counts.drafted === 2 && counts.submitted === 1, "draftProgress separates drafted from submitted");
  check(countTouchedQuestions({ questions: [{ id: "m1", correct: 0 }], multiAnswers: { 0: [0, 2] } }) === 1,
    "multi-select answers still count");

  // One definition of touched: sub-answers alone, a submission whose text
  // was cleared, and a graded-but-unsubmitted draft must count the same in
  // the archived row (draftProgress) and the active row
  // (countTouchedQuestions) — the two used to disagree on all three.
  const edgeDrafts = {
    sub: { text: "", rubricChecked: [], submitted: false, childAnswers: ["", "part b"] },
    cleared: { text: "", rubricChecked: [], submitted: true },
    graded: { text: "", rubricChecked: [], submitted: false, evaluation: { score: 1 } },
    blank: { text: "  ", rubricChecked: [], submitted: false, childAnswers: [" "] },
    gone: { text: "essay", rubricChecked: [], submitted: false, deletedAt: NOW },
  };
  const edgeCounts = draftProgress(edgeDrafts);
  check(edgeCounts.drafted === 3 && edgeCounts.submitted === 2,
    "draftProgress counts sub-answers, cleared submissions and graded drafts");
  check(countTouchedQuestions({
    questions: Object.keys(edgeDrafts).map((id) => ({ id })),
    writtenDrafts: edgeDrafts,
  }) === edgeCounts.drafted,
    "countTouchedQuestions agrees with draftProgress on the same drafts");
}

// ── archived written draft: offered once, only while unfinished ──────────
{
  const draftSession = (overrides = {}) => ({
    id: "s-draft", packUid: "pack-w", packTitle: "Written pack", engine: "written",
    mode: "tutor", totalQuestions: 3, answeredCount: 1, correctCount: 0,
    incorrectCount: 0, flaggedCount: 0, startedAt: NOW - 60_000,
    answers: {}, revealed: {}, flagged: {}, current: 1, examTimeRemaining: 0,
    writtenDrafts: {
      w1: { text: "done", rubricChecked: [], submitted: true },
      w2: { text: "in flight", rubricChecked: [], submitted: false },
    },
    ...overrides,
  });
  check(findResumableWrittenDraft([draftSession()], null, NOW)?.id === "s-draft",
    "an unfinished archived written draft is resumable");
  check(findResumableWrittenDraft([draftSession()], "s-draft", NOW) === null,
    "the active session is not offered again as an archived draft");
  check(findResumableWrittenDraft([draftSession({ completedAt: NOW })], null, NOW) === null,
    "a completed session is not a draft to finish");
  check(findResumableWrittenDraft([draftSession({ engine: "quiz" })], null, NOW) === null,
    "quiz sessions are the resume strip's job, not the draft row's");
  const allSubmitted = draftSession({
    writtenDrafts: {
      w1: { text: "a", rubricChecked: [], submitted: true },
      w2: { text: "b", rubricChecked: [], submitted: true },
      w3: { text: "c", rubricChecked: [], submitted: true },
    },
  });
  check(findResumableWrittenDraft([allSubmitted], null, NOW) === null,
    "every prompt submitted means nothing left to finish");
  check(findResumableWrittenDraft([draftSession({ startedAt: NOW - 31 * 24 * 3600 * 1000 })], null, NOW) === null,
    "a month-old draft is no longer the next action");
  const newer = draftSession({ id: "s-newer", startedAt: NOW - 1000 });
  check(findResumableWrittenDraft([draftSession(), newer], null, NOW)?.id === "s-newer",
    "the most recent draft wins");
}

// ── the hub actually renders it, in both languages ────────────────────────
{
  const home = readFileSync("src/components/osler/qbank/home-view.tsx", "utf8");
  check(home.includes("<QbankNextActionStrip"), "home view renders the next-action strip");
  const strip = readFileSync("src/components/osler/qbank/next-action-strip.tsx", "utf8");
  check(strip.includes("countTouchedQuestions"), "the strip counts written drafts as progress");
  check(strip.includes("@/components/osler/next-action-strip"),
    "qbank rows render through the shared next-action shell");
  const shell = readFileSync("src/components/osler/next-action-strip.tsx", "utf8");
  check(shell.includes("min-h-11"), "strip actions keep a 44px touch target");
  check(shell.includes("w-full shrink-0") && shell.includes("sm:w-auto"),
    "strip actions go full-width on mobile like the other hub strips");
  check(shell.includes("[unicode-bidi:isolate]"),
    "pack/topic titles are bidi-isolated content runs");
  // The archived draft is the only complete copy until the new session
  // exists: the start must be awaited before the delete, and a pool short
  // of the saved refs (a pack failed to load) must abort before either.
  const awaitAt = strip.indexOf("await onStartCustomSession(pool");
  const deleteAt = strip.indexOf("sessions.delete(writtenDraft.id)");
  check(awaitAt >= 0 && deleteAt > awaitAt,
    "the new session is awaited before the archived draft is deleted");
  const guardAt = strip.indexOf("pool.length < expected");
  check(guardAt >= 0 && guardAt < awaitAt && strip.includes("qbank.next.continueIncomplete"),
    "a pool short of questionRefs aborts with its own message, draft kept");
  for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
    const text = readFileSync(dict, "utf8");
    for (const key of ["qbank.next.title", "qbank.next.writtenDraft", "qbank.next.continueDraft",
      "qbank.next.quizFocus", "qbank.next.writtenFocus", "qbank.next.train",
      "qbank.next.continueIncomplete"]) {
      check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
    }
  }
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} qbank next-action problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - written drafts count as progress and weakest topics need real evidence");
console.log(`  ${CLAIM}`);
