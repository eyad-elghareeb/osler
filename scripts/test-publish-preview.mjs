#!/usr/bin/env node
/**
 * Admin publish dialog vs. the publish itself: `npm run test:publish-preview`.
 *
 * `src/lib/osler/publish-preview.ts` tells the author, before they publish,
 * how many questions changed and which fields. The worker's
 * `cloudflare/worker/src/content-edit-events.ts` decides the same thing again
 * at publish time and is what actually notifies students. The two files say
 * they must agree; nothing checked that they did.
 *
 * They did not. The dialog compared the raw `correct` index while the worker
 * compares the option TEXT the index points at, so re-indexing an answer
 * between two identically worded options made the dialog promise a
 * notification the publish would never send.
 *
 * These assertions run both modules over the same bodies and require the same
 * changed questions. Field names are compared too, except where the worker
 * additionally strips markup for display (it can only add a chip on its side,
 * never change whether a question counts).
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/publish-preview.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.publish-preview.cjs", "--log-level=error"],
);
runNpx(
  ["esbuild", "cloudflare/worker/src/content-edit-events.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.content-edit-events.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { previewPublishChanges } = requireBundle("../out/.publish-preview.cjs");
const { diffPublishedBodies } = requireBundle("../out/.content-edit-events.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const q = (id, extra = {}) => ({ id, question: `${id} stem`, options: ["A", "B", "C"], correct: 0, ...extra });
const body = (doc) => JSON.stringify(doc);

const PAIRS = [
  ["stem edit", body({ questions: [q("q1")] }), body({ questions: [q("q1", { question: "new stem" })] })],
  ["choice text edit", body({ questions: [q("q1")] }), body({ questions: [q("q1", { options: ["A", "B", "C2"] })] })],
  ["choice order edit", body({ questions: [q("q1")] }), body({ questions: [q("q1", { options: ["B", "A", "C"] })] })],
  ["correct index edit", body({ questions: [q("q1")] }), body({ questions: [q("q1", { correct: 2 })] })],
  ["explanation edit", body({ questions: [q("q1", { explanation: "old" })] }), body({ questions: [q("q1", { explanation: "new" })] })],
  ["tag only edit", body({ questions: [q("q1", { tags: ["a"] })] }), body({ questions: [q("q1", { tags: ["b"] })] })],
  ["key order reformat", body({ questions: [q("q1", { explanation: "same", tags: ["a"] })] }), body({ questions: [{ tags: ["a"], explanation: "same", ...q("q1") }] })],
  ["added question", body({ questions: [q("q1")] }), body({ questions: [q("q1"), q("q2")] })],
  ["removed question", body({ questions: [q("q1"), q("q2")] }), body({ questions: [q("q1")] })],
  ["two of three changed", body({ questions: [q("q1"), q("q2"), q("q3")] }), body({ questions: [q("q1", { question: "x" }), q("q2"), q("q3", { explanation: "y" })] })],
  [
    "passage vignette edit",
    body({ passages: [{ title: "T", content: "old vignette", questions: [q("q1")] }] }),
    body({ passages: [{ title: "T", content: "new vignette", questions: [q("q1")] }] }),
  ],
  [
    "passage moved, same question",
    body({ passages: [{ title: "T", content: "C", questions: [q("q1")] }] }),
    body({ passages: [{ title: "T2", content: "C", questions: [q("q1")] }] }),
  ],
  [
    "emq shared option edit",
    body({ emqs: [{ theme: "T", instruction: "I", options: ["A", "B"], stems: [{ id: "q1", question: "S", correct: 0 }] }] }),
    body({ emqs: [{ theme: "T", instruction: "I", options: ["A", "B2"], stems: [{ id: "q1", question: "S", correct: 0 }] }] }),
  ],
  [
    "emq theme edit",
    body({ emqs: [{ theme: "T", instruction: "I", options: ["A", "B"], stems: [{ id: "q1", question: "S", correct: 0 }] }] }),
    body({ emqs: [{ theme: "T2", instruction: "I", options: ["A", "B"], stems: [{ id: "q1", question: "S", correct: 0 }] }] }),
  ],
  [
    "emq stem re-indexed over identical options",
    body({ emqs: [{ theme: "T", instruction: "I", options: ["Same", "Same"], stems: [{ id: "q1", question: "S", correct: 0 }] }] }),
    body({ emqs: [{ theme: "T", instruction: "I", options: ["Same", "Same"], stems: [{ id: "q1", question: "S", correct: 1 }] }] }),
  ],
  [
    "model answer edit",
    body({ prompts: [{ id: "q1", prompt: "P", modelAnswer: "one" }] }),
    body({ prompts: [{ id: "q1", prompt: "P", modelAnswer: "two" }] }),
  ],
  [
    "rubric edit",
    body({ prompts: [{ id: "q1", prompt: "P", rubric: [{ criterion: "a", maxPoints: 5 }] }] }),
    body({ prompts: [{ id: "q1", prompt: "P", rubric: [{ criterion: "a", maxPoints: 6 }] }] }),
  ],
  [
    "stem key renamed, same text",
    body({ questions: [{ id: "q1", question: "S?" }] }),
    body({ questions: [{ id: "q1", stem: "S?" }] }),
  ],
  ["identical bodies", body({ questions: [q("q1")] }), body({ questions: [q("q1")] })],
];

// The worker strips markup out of an option before using it as the answer
// label, so an option that only gained <b> reads as the same answer there and
// as a different one here. The question still counts as changed on both sides
// because the option list itself changed, so only the field chips differ.
const MARKUP_LABEL = [
  ["option gained markup",
    body({ questions: [{ id: "q1", question: "S", options: ["A", "B"], correct: 0 }] }),
    body({ questions: [{ id: "q1", question: "S", options: ["<b>A</b>", "B"], correct: 0 }] })],
];

const changedQids = (preview) => preview.questions.map((item) => item.qid).sort();
const changedFields = (preview) => preview.questions.flatMap((item) => item.fields).sort();
const workerQids = (edits) => (edits ?? []).map((edit) => edit.qid).sort();
const workerFields = (edits) => (edits ?? []).flatMap((edit) => edit.changes.map((change) => change.field)).sort();

for (const [label, published, draft] of PAIRS) {
  const preview = previewPublishChanges(published, draft);
  const edits = diffPublishedBodies(published, draft);
  eq(preview.changedCount, (edits ?? []).length, `${label}: the dialog counts what the publish will notify`);
  eq(changedQids(preview), workerQids(edits), `${label}: the same questions changed on both sides`);
  eq(changedFields(preview), workerFields(edits), `${label}: the same fields changed on both sides`);
}

for (const [label, published, draft] of MARKUP_LABEL) {
  const preview = previewPublishChanges(published, draft);
  const edits = diffPublishedBodies(published, draft);
  eq(preview.changedCount, (edits ?? []).length, `${label}: the dialog counts what the publish will notify`);
  eq(changedQids(preview), workerQids(edits), `${label}: the same questions changed on both sides`);
}

// The regression this test was written for: an answer re-indexed between two
// identically worded options is invisible to the student, so the worker sends
// nothing and the dialog must not promise anything.
const reindexed = previewPublishChanges(
  body({ questions: [{ id: "q1", question: "S", options: ["Same", "Same"], correct: 0 }] }),
  body({ questions: [{ id: "q1", question: "S", options: ["Same", "Same"], correct: 1 }] }),
);
eq(reindexed.changedCount, 0, "a re-index over identical option text is not a change");
eq(diffPublishedBodies(
  body({ questions: [{ id: "q1", question: "S", options: ["Same", "Same"], correct: 0 }] }),
  body({ questions: [{ id: "q1", question: "S", options: ["Same", "Same"], correct: 1 }] }),
), null, "the worker agrees there is nothing to notify");

// The index still counts when it moves to a differently worded option.
const realReindex = previewPublishChanges(
  body({ questions: [{ id: "q1", question: "S", options: ["A", "B"], correct: 0 }] }),
  body({ questions: [{ id: "q1", question: "S", options: ["A", "B"], correct: 1 }] }),
);
eq(realReindex.changedCount, 1, "a re-index to a different answer is a change");
eq(realReindex.questions[0].fields, ["correct"], "and it is reported as the correct field");

// --- dialog shapes ---------------------------------------------------------
const firstPublish = previewPublishChanges(null, body({ questions: [q("q1"), q("q2")] }));
eq(firstPublish.firstPublish, true, "no published body is a first publish");
eq(firstPublish.changedCount, 0, "a first publish has nothing to compare");
eq(firstPublish.total, 2, "a first publish still reports the draft's size");

const noDraft = previewPublishChanges(body({ questions: [q("q1")] }), null);
eq(noDraft.firstPublish, false, "an empty draft over a published body is not a first publish");
eq(noDraft.total, 0, "an empty draft has no questions");

const brokenDraft = previewPublishChanges(body({ questions: [q("q1")] }), "{not json");
eq(brokenDraft.changedCount, 0, "an unparseable draft reports no changes instead of throwing");
eq(brokenDraft.total, 0, "an unparseable draft has no questions");

const longStem = previewPublishChanges(
  body({ questions: [{ id: "q1", question: "old" }] }),
  body({ questions: [{ id: "q1", question: "z".repeat(400) }] }),
);
eq(longStem.questions[0].stem.length, 140, "the stem preview is clipped for the dialog");

const many = Array.from({ length: 12 }, (_, i) => q(`q${i}`));
const manyChanged = many.map((item) => ({ ...item, question: `${item.question} changed` }));
const capped = previewPublishChanges(body({ questions: many }), body({ questions: manyChanged }));
eq(capped.changedCount, 12, "every changed question is counted");
eq(capped.questions.length, 8, "the dialog lists at most eight");

if (failures.length) {
  console.error(`test:publish-preview - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:publish-preview - ok");
