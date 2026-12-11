#!/usr/bin/env node
/**
 * PDF import review rules: `npm run test:pdf-import-review`.
 *
 * `src/lib/osler/pdf-import/review.ts` is the pure half of the Content Studio's
 * PDF import: it turns parser warnings into rows, decides which rows the import
 * button will accept, and builds the pack body the import endpoint stores.
 * `smoke:pdf-import` walks the happy path through real fixtures, but nothing
 * runs in CI, and the rules that keep a half-parsed paper out of a pack are
 * exactly the ones an admin never sees fail: a row missing an answer key, a
 * blank option, a rubric with no criteria, or a pack body that quietly drops a
 * field.
 *
 * These assertions pin those rules, one decision at a time.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/pdf-import/review.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.pdf-import-review.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const {
  splitWarnings,
  buildQuizReview,
  buildWrittenReview,
  rowReady,
  readyRows,
  buildPackBody,
  packTitleFromFile,
  suggestLanguage,
  isSkippedBlock,
} = requireBundle("../out/.pdf-import-review.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- warning buckets -------------------------------------------------------
const split = splitWarnings([
  "Question 12: no answer found",
  "Question 12: duplicate option text",
  "Prompt 4: no rubric",
  "No numbered question blocks detected",
  "Skipped block 2: not a question",
  "Question 7 : spaced colon",
]);
eq([...split.byNumber.keys()], [12, 4, 7], "Question and Prompt warnings are bucketed by their printed number");
eq(split.byNumber.get(12).length, 2, "two warnings for one question both land on it");
eq(split.byNumber.get(12)[0], "Question 12: no answer found", "warnings keep their order");
eq(split.general, ["No numbered question blocks detected", "Skipped block 2: not a question"], "warnings naming no question stay general");
eq(splitWarnings([]), { byNumber: new Map(), general: [] }, "no warnings is no buckets");
// A lowercased or over-long prefix is not a per-question warning.
eq(splitWarnings(["question 3: lowercase"]).general.length, 1, "the prefix match is case sensitive");
eq(splitWarnings(["Question 1234: too long"]).general.length, 1, "a four-digit number is not a question number");

// --- rows from the parsers -------------------------------------------------
const mcq = {
  questions: [
    { id: "q1", question: "Stem one", options: ["A", "B"], correct: 1, explanation: "Because" },
    { id: "q12", question: "Stem twelve", options: ["A", "B"], correct: undefined },
    { id: "q3", question: "Stem three", options: ["A", "B"], correct: "1" },
  ],
  warnings: ["Question 12: no answer found", "No numbered question blocks detected"],
  stats: { blocks: 4 },
};
const quiz = buildQuizReview(mcq);
eq(quiz.mode, "quiz", "a quiz review reports its mode");
eq(quiz.rows.map((r) => r.number), [1, 12, 3], "each row carries the number from its parser id");
eq(quiz.rows.map((r) => r.correct), [1, null, null], "a missing or non-numeric key becomes null");
eq(quiz.rows[1].warnings, ["Question 12: no answer found"], "a warning attaches to the row it names");
eq(quiz.rows[0].warnings, [], "a row with no warnings gets none");
eq(quiz.general, ["No numbered question blocks detected"], "file-level notes stay general");
eq(quiz.stats, { blocks: 4, ready: 1, dropped: 0, missingAnswers: 2 }, "the stats count blocks, ready, dropped and missing keys");

const written = buildWrittenReview({
  prompts: [
    { id: "p1", prompt: "Discuss the mechanism", sampleAnswer: "Because", rubric: [{ criterion: "Mechanism", maxPoints: 5 }] },
    { id: "p2", prompt: "List the causes" },
  ],
  warnings: ["Prompt 2: no rubric"],
  stats: { blocks: 2 },
});
eq(written.rows.map((r) => r.sampleAnswer), ["Because", ""], "a missing model answer becomes empty");
eq(written.rows.map((r) => r.rubric.length), [1, 0], "a missing rubric becomes empty");
eq(written.rows[1].warnings, ["Prompt 2: no rubric"], "a prompt warning attaches by number");
eq(written.stats.missingAnswers, 0, "written rows never count as missing an answer key");
eq(written.rows[0].options, [], "written rows carry no options");

// --- the readiness rule ----------------------------------------------------
const row = (patch) => ({
  key: "q1", number: 1, id: "q1", stem: "Stem", options: ["A", "B"], correct: 0,
  explanation: "", sampleAnswer: "", rubric: [], warnings: [], dropped: false, ...patch,
});
eq(rowReady("quiz", row({})), true, "a well formed quiz row is ready");
eq(rowReady("quiz", row({ dropped: true })), false, "a dropped row is never ready");
eq(rowReady("quiz", row({ stem: "   " })), false, "a blank stem is not ready");
eq(rowReady("quiz", row({ correct: null })), false, "a row without an answer key is not ready");
eq(rowReady("quiz", row({ options: ["A"] })), false, "a single-option row is not ready");
eq(rowReady("quiz", row({ options: ["A", "  "] })), false, "a blank option is not ready");
eq(rowReady("quiz", row({ correct: 2 })), false, "an answer index past the last option is not ready");
eq(rowReady("quiz", row({ correct: -1 })), false, "a negative answer index is not ready");
eq(rowReady("quiz", row({ correct: 1 })), true, "the last option is a valid answer");

const prompt = (patch) => row({ options: [], correct: null, ...patch });
eq(rowReady("written", prompt({ rubric: [{ criterion: "Point", maxPoints: 2 }] })), true, "a prompt with a rubric is ready");
eq(rowReady("written", prompt({ rubric: [] })), false, "a prompt with no rubric is not ready");
eq(rowReady("written", prompt({ rubric: [{ criterion: "  ", maxPoints: 2 }] })), false, "a rubric criterion with no text is not ready");
eq(rowReady("written", prompt({ rubric: [{ criterion: "Point", maxPoints: 2 }, { criterion: "", maxPoints: 1 }] })), false, "one empty criterion blocks the row");

eq(readyRows("quiz", [row({}), row({ id: "q2", correct: null }), row({ id: "q3", dropped: true })]).map((r) => r.id), ["q1"], "readyRows keeps only what imports");

// --- the pack body ---------------------------------------------------------
const quizBody = JSON.parse(buildPackBody("quiz", [
  row({ stem: "  Stem  ", options: [" A ", "B "], correct: 1, explanation: " Because " }),
  row({ id: "q2", correct: null }),
]));
eq(Object.keys(quizBody), ["questions"], "a quiz body is a questions document");
eq(quizBody.questions.length, 1, "an unready row is left out of the body");
eq(quizBody.questions[0], { id: "q1", question: "Stem", options: ["A", "B"], correct: 1, explanation: "Because" }, "the quiz body trims and maps the fields the endpoint expects");

const writtenBody = JSON.parse(buildPackBody("written", [
  prompt({ sampleAnswer: " Because ", rubric: [{ criterion: " Point ", maxPoints: 5 }] }),
  prompt({ id: "p2", sampleAnswer: "   ", rubric: [{ criterion: "Other", maxPoints: 1 }] }),
]));
eq(Object.keys(writtenBody), ["prompts"], "a written body is a prompts document");
eq(writtenBody.prompts[0], { id: "q1", prompt: "Stem", modelAnswer: "Because", rubric: [{ criterion: "Point", points: 5 }] }, "the written body maps sampleAnswer to modelAnswer and maxPoints to points");
eq(writtenBody.prompts[1].modelAnswer, undefined, "a blank model answer is omitted, not stored as empty");
eq(JSON.parse(buildPackBody("quiz", [])), { questions: [] }, "an empty review produces an empty document");
eq(JSON.parse(buildPackBody("written", [])), { prompts: [] }, "an empty written review produces an empty document");

// --- the file-level helpers ------------------------------------------------
eq(packTitleFromFile("cardio_midterm_2025.pdf"), "cardio midterm 2025", "the title drops the extension and the underscores");
eq(packTitleFromFile("CARDIO.PDF"), "CARDIO", "the extension match ignores case");
eq(packTitleFromFile("  spaced   out .pdf"), "spaced out", "the title is collapsed and trimmed");
eq(packTitleFromFile(".pdf"), "Imported PDF", "a nameless file falls back to a default title");
eq(packTitleFromFile(""), "Imported PDF", "an empty name falls back to a default title");
eq(packTitleFromFile(`${"a".repeat(300)}.pdf`).length, 200, "the title is capped");

eq(suggestLanguage(["\u0627\u0644\u0642\u0644\u0628 \u0648\u0627\u0644\u0634\u0631\u0627\u064a\u064a\u0646"]), "ar", "an Arabic paper is Arabic");
eq(suggestLanguage(["The heart and the vessels"]), "en", "a Latin paper is English");
eq(suggestLanguage(["\u0627", "a"]), "en", "a tie stays English");
eq(suggestLanguage([]), "en", "no text stays English");
eq(suggestLanguage(["\u0627\u0644\u0642\u0644\u0628", "ECG ST elevation in leads"]), "en", "a mostly Latin paper stays English");
eq(suggestLanguage(["\u0627\u0644\u0642\u0644\u0628 \u0648\u0627\u0644\u0634\u0631\u0627\u064a\u064a\u0646", "ECG"]), "ar", "one Latin word does not flip an Arabic paper");

eq(isSkippedBlock("Skipped block 3: not a question"), true, "a skipped block is recognised");
eq(isSkippedBlock("skipped block 3"), true, "the skipped-block match ignores case");
eq(isSkippedBlock("Question 1: skipped block"), false, "a per-question warning is not a skipped block");

if (failures.length) {
  console.error(`test:pdf-import-review - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pdf-import-review - ok");
