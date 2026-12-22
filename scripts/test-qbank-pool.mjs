#!/usr/bin/env node
/**
 * QBank question-pool utilities: `npm run test:qbank-pool`.
 *
 * `src/lib/osler/qbank-pool.ts` is the single source of truth for turning a
 * published content pack into the flat question pool the QBank runtime runs on:
 * counts, chapter resolution, filters, progress predicates and picking. Only
 * `rubricText` was ever touched by a test. Everything here is pure except the
 * two progress readers, which go through `storage` (no record in a node run, so
 * the "nothing answered yet" path is what gets pinned).
 *
 * The count cases pin the bug fixed alongside this test: `countQuestions` read
 * `content.questions.length` / `content.cards.length` / `content.stations.length`
 * with no guard, so a pack whose array is missing (partial cloud write, older
 * export shape) threw instead of counting 0 - and the Content tab counts every
 * pack while it renders.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.qbank-pool.cjs";
runNpx(
  ["esbuild", "src/lib/osler/qbank-pool.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

const P = createRequire(import.meta.url)(`../${OUT}`);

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

const mcq = (over = {}) => ({
  id: "q1",
  question: "What is it?",
  options: ["a", "b", "c"],
  correct: 1,
  explanation: "because",
  ...over,
});
const written = (over = {}) => ({
  id: "w1",
  prompt: "Explain it",
  modelAnswer: "It is",
  rubric: ["names it", "explains it"],
  ...over,
});
const emqSet = (over = {}) => ({
  id: "e1",
  theme: "Theme",
  instruction: "Pick one",
  options: ["a", "b"],
  stems: [
    { id: "s1", question: "stem one", correct: 0 },
    { id: "s2", question: "stem two", correct: 1 },
  ],
  ...over,
});
const quizPack = (over = {}) => ({
  type: "quiz",
  title: "Quiz",
  questions: [mcq()],
  emqs: [],
  prompts: [],
  ...over,
});

/* ── counts ────────────────────────────────────────────────────────── */

eq(P.countEmqStems(undefined), 0, "countEmqStems tolerates a missing set list");
eq(P.countEmqStems([emqSet(), emqSet({ id: "e2", stems: [] })]), 2, "countEmqStems adds every stem");
eq(P.countEmqStems([{ id: "e3", stems: "nope" }]), 0, "countEmqStems ignores a non-array stems field");

eq(P.countQuestions(null), 0, "countQuestions(null) is 0");
eq(P.countQuestions(undefined), 0, "countQuestions(undefined) is 0");
eq(P.countQuestions(quizPack({ emqs: [emqSet()], prompts: [written()] })), 4, "quiz counts questions + stems + prompts");
eq(P.countQuestions(quizPack({ questions: undefined, emqs: undefined, prompts: undefined })), 0, "a quiz pack with no questions array counts 0 instead of throwing");
eq(
  P.countQuestions({ type: "bank", passages: [{ id: "p1", questions: [mcq(), mcq({ id: "q2" })] }], questions: [mcq({ id: "q3" })], emqs: [emqSet()], prompts: [] }),
  5,
  "bank counts passage questions + standalone + stems",
);
eq(P.countQuestions({ type: "mixed", passages: [], questions: [], emqs: [], prompts: [written()] }), 1, "mixed counts prompts");
eq(P.countQuestions({ type: "flashcard", cards: [{ id: "c1" }, { id: "c2" }, { id: "c3" }] }), 3, "flashcard counts cards");
eq(P.countQuestions({ type: "flashcard" }), 0, "a flashcard pack with no cards counts 0 instead of throwing");
eq(P.countQuestions({ type: "written", prompts: [written(), written({ id: "w2" })], questions: [mcq()] }), 3, "written counts prompts + questions");
eq(P.countQuestions({ type: "osce", stations: [{ id: "s1" }, { id: "s2" }] }), 2, "osce counts stations");
eq(P.countQuestions({ type: "osce" }), 0, "an osce pack with no stations counts 0 instead of throwing");
eq(P.countQuestions({ type: "library" }), 0, "an engine with no questions counts 0");

/* ── chapter ranges ────────────────────────────────────────────────── */

eq(P.parseChapterRange("10-20"), { start: 10, end: 20 }, "a plain range parses");
eq(P.parseChapterRange("20 - 10"), { start: 10, end: 20 }, "a reversed range is normalized");
eq(P.parseChapterRange("1:5"), { start: 1, end: 5 }, "a colon range parses");
eq(P.parseChapterRange("3–9"), { start: 3, end: 9 }, "an en dash range parses");
eq(P.parseChapterRange("5"), null, "a single number is not a range");
eq(P.parseChapterRange(""), null, "an empty string is not a range");
eq(P.parseChapterRange(undefined), null, "a missing string is not a range");

const chapters = [
  { id: "ch1", title: "Cardio", questionIds: ["q-cardio"] },
  { id: "ch2", title: "Renal", passageIds: ["p-renal"] },
  { id: "ch3", title: "Neuro", start: 5, end: 8 },
  { id: "ch4", title: "Endo", range: "9-12" },
];
eq(P.resolveQuestionChapter(chapters, { id: "q-cardio" }, 99), { chapter: "Cardio", chapterId: "ch1" }, "a listed question id wins over the index");
eq(P.resolveQuestionChapter(chapters, { id: "x", passageId: "p-renal" }, 99), { chapter: "Renal", chapterId: "ch2" }, "a passage id resolves");
eq(P.resolveQuestionChapter(chapters, { id: "x" }, 6), { chapter: "Neuro", chapterId: "ch3" }, "a 1-based start/end range resolves");
eq(P.resolveQuestionChapter(chapters, { id: "x" }, 12), { chapter: "Endo", chapterId: "ch4" }, "a range string resolves");
eq(P.resolveQuestionChapter(chapters, { id: "x" }, 13), {}, "a question past every chapter stays unchaptered");
eq(P.resolveQuestionChapter([{ id: "ch9", title: "Psych" }], { id: "x", chapterId: "ch9" }, 1), { chapter: "Psych", chapterId: "ch9" }, "a question's own chapterId resolves");
eq(P.resolveQuestionChapter([{ id: "ch9", title: "Psych" }], { id: "x", chapter: "Psych" }, 1), { chapter: "Psych", chapterId: "ch9" }, "a question's own chapter title resolves");
eq(P.resolveQuestionChapter(undefined, { id: "x", chapter: "Loose" }, 1), { chapter: "Loose", chapterId: "Loose" }, "with no chapter list the question keeps its own chapter");
eq(P.resolveQuestionChapter(undefined, { id: "x" }, 1), {}, "with nothing to go on the result is empty");

/* ── rubric shapes ─────────────────────────────────────────────────── */

eq(P.rubricText(["one", "two"]), ["one", "two"], "string rubrics pass through");
eq(P.rubricText([{ criterion: "c1" }, { label: "c2" }, { text: "c3" }]), ["c1", "c2", "c3"], "object rubrics read criterion/label/text");
eq(P.rubricText([{ criterion: "c1" }, "", "two"]), ["c1", "two"], "empty entries are dropped");
eq(P.rubricText([]), undefined, "an empty rubric reports undefined");
eq(P.rubricText("nope"), undefined, "a non-array rubric reports undefined");
eq(P.rubricLabel("plain"), "plain", "rubricLabel passes a string through");
eq(P.rubricLabel({ criterion: "crit" }), "crit", "rubricLabel reads criterion");
eq(P.rubricLabel(3), "3", "rubricLabel stringifies anything else");
eq(P.rubricItems([{ criterion: "c", maxPoints: 2 }]), [{ criterion: "c", points: 2 }], "structured rows keep their points");
eq(P.rubricItems(["loose"]), ["loose"], "plain strings survive as strings");
eq(P.rubricItems([{ criterion: "c" }]), [{ criterion: "c", points: 1 }], "a row without points defaults to 1");
eq(P.rubricItems([{ criterion: "c", points: -3 }]), [{ criterion: "c", points: 1 }], "a negative point value defaults to 1");
eq(P.rubricItems([{ points: 2 }]), undefined, "a row with no criterion is dropped");
eq(P.rubricItems(undefined), undefined, "a missing rubric reports undefined");

/* ── progress filter mode ──────────────────────────────────────────── */

eq(P.progressFiltersForMode("all"), [], "the all mode selects no filter");
eq(P.progressFiltersForMode("wrong"), ["wrong"], "a single filter parses");
eq(P.progressFiltersForMode("new+flagged"), ["new", "flagged"], "a pair parses in registry order");
eq(P.progressFiltersForMode("wrong+new"), ["wrong", "new"], "the mode string's own order is kept (membership is what callers test)");
eq(P.progressFiltersForMode("new+wrong+flagged"), ["new", "wrong", "flagged"], "the triple parses");
eq(P.isProgressFilterActive("new+wrong", "wrong"), true, "an active filter is reported active");
eq(P.isProgressFilterActive("new+wrong", "flagged"), false, "an inactive one is not");
eq(P.toggleProgressFilter("all", "wrong"), "wrong", "toggling on from all selects it");
eq(P.toggleProgressFilter("new+wrong", "wrong"), "new", "toggling off leaves the rest");
eq(P.toggleProgressFilter("new", "new"), "all", "toggling off the last filter returns to all");
eq(P.toggleProgressFilter("flagged+new", "wrong"), "new+wrong+flagged", "toggling on keeps registry order");

/* ── image normalizing ─────────────────────────────────────────────── */

eq(P.normalizeContentImages("a.png"), { src: "a.png" }, "a bare string becomes one image");
eq(P.normalizeContentImages(["a.png", { src: "b.png" }]), [{ src: "a.png" }, { src: "b.png" }], "an array normalizes each entry");
eq(P.normalizeContentImages([{ alt: "no src" }]), undefined, "an image without a src is dropped");
eq(P.normalizeContentImages(undefined), undefined, "no image stays undefined");
eq(P.normalizeChoiceImages(["a.png"]), [{ src: "a.png" }], "choice images normalize per option");
eq(P.normalizeChoiceImages([]), undefined, "an empty choice-image list is undefined");
eq(P.normalizeChoiceImages(undefined), undefined, "missing choice images stay undefined");

/* ── conversion ────────────────────────────────────────────────────── */

const quizQuestions = P.contentToQuestions(
  quizPack({
    questions: [mcq(), written({ id: "w1" })],
    emqs: [emqSet()],
    prompts: [written({ id: "w2" })],
  }),
  "uid-1",
  "Pack One",
);
eq(quizQuestions.length, 5, "a quiz pack converts every shape it holds");
eq(quizQuestions.map((q) => q.id), ["q1", "w1", "s1", "s2", "w2"], "pool order is questions, then EMQ stems, then prompts");
eq(quizQuestions[0].correct, 1, "an MCQ keeps its correct index");
eq(quizQuestions[0].choices.length, 3, "an MCQ keeps its choices");
eq(quizQuestions[0].sourceUid, "uid-1", "the source uid is stamped on every question");
eq(quizQuestions[0].sourceTitle, "Pack One", "the source title is stamped");
eq(quizQuestions[1].correct, -1, "a written question inside a quiz pack is marked correct -1");
eq(quizQuestions[1].rubric, ["names it", "explains it"], "a written question keeps its rubric");
eq(quizQuestions[2].emqSetId, "e1", "an EMQ stem keeps its set id");
eq(quizQuestions[2].emqIndex, 0, "EMQ stem indexes count from 0");
eq(quizQuestions[2].emqTotal, 2, "every stem knows the set size");
eq(quizQuestions[2].choices.length, 2, "an EMQ stem shares the set's options");
eq(quizQuestions[3].emqIndex, 1, "the second stem is indexed 1");
eq(quizQuestions[4].correct, -1, "a standalone written prompt is marked correct -1");

const tagged = P.contentToQuestions(quizPack({ questions: [mcq({ difficulty: 4, tags: ["cardio"] })] }))[0];
eq(tagged.difficulty, "4/5", "a numeric difficulty is stamped out of 5");
eq(tagged.tags, ["cardio"], "question tags survive");
eq(P.contentToQuestions(quizPack({ questions: [mcq({ difficulty: "easy" })] }))[0].difficulty, "easy/5", "a text difficulty is stamped too");

const bankQuestions = P.contentToQuestions({
  type: "bank",
  passages: [{ id: "p1", content: "A 55-year-old...", chapter: "Cardio", questions: [mcq({ id: "bq1", question: "Which?" })] }],
  questions: [],
  emqs: [],
  prompts: [],
});
eq(bankQuestions.length, 1, "a bank passage yields its questions");
ok(bankQuestions[0].stem.startsWith("A 55-year-old..."), "a passage question's stem leads with the passage");
eq(bankQuestions[0].chapter, "Cardio", "a passage question inherits the passage's chapter");

const mixedQuestions = P.contentToQuestions({
  type: "mixed",
  passages: [],
  questions: [{ id: "m1", type: "written", prompt: "Explain", rubric: ["a"] }, mcq({ id: "m2" })],
  emqs: [],
  prompts: [],
});
eq(mixedQuestions.map((q) => q.correct), [-1, 1], "a mixed pack routes each question by its own shape");

const writtenQuestions = P.contentToQuestions({
  type: "written",
  prompts: [written()],
  questions: [mcq()],
});
eq(writtenQuestions.map((q) => q.id), ["w1", "q1"], "a written pack lists prompts then its MCQs");
// It used to synthesise "Self-grading rubric:\n1. …" from the criteria when a
// prompt had no authored explanation, and this assertion pinned that. On the
// grading card it printed the rubric twice: once as the rubric the student
// ticks, and again as a numbered list under "Explanation" (his report, with a
// screenshot). A generated explanation is not an explanation, so an absent one
// now stays absent and the card renders no Explanation section at all.
eq(writtenQuestions[0].explanation, "", "no authored explanation means none, rather than the rubric printed as prose");
eq(writtenQuestions[0].maxScore, undefined, "no maxScore is invented");

const cards = P.contentToQuestions({ type: "flashcard", cards: [{ id: "c1", front: "F", back: "B", tags: ["t"] }] });
eq(cards[0].stem, "F", "a flashcard's front is the stem");
eq(cards[0].explanation, "B", "its back is the explanation");
eq(cards[0].correct, -1, "a flashcard is not an MCQ");

const stations = P.contentToQuestions({
  type: "osce",
  stations: [{ id: "st1", title: "Chest pain", task: "Take a history", rubric: { mustAsk: ["onset", "radiation"] }, hiddenProfile: { redFlags: ["diaphoresis"], keySymptoms: ["crushing"] } }],
});
eq(stations[0].stem, "Take a history", "an OSCE station's task is the stem");
eq(stations[0].rubric, ["onset", "radiation"], "the station rubric survives");
eq(stations[0].redFlags, ["diaphoresis"], "the red flags survive");
eq(stations[0].tags, ["osce"], "OSCE stations are tagged osce");

/* ── pool building ─────────────────────────────────────────────────── */

const node = (over = {}) => ({ uid: "uid-1", title: "Pack", type: "quiz", path: "/qbank/pack", ...over });
const pool = P.buildQuestionPool([
  { node: node(), content: quizPack() },
  { node: node({ uid: "uid-2", title: "Cards", type: "flashcard" }), content: { type: "flashcard", cards: [{ id: "c1", front: "F" }] } },
  { node: node({ uid: "uid-3", title: "OSCE", type: "osce" }), content: { type: "osce", stations: [] } },
  { node: node({ uid: "uid-4", title: "Video", type: "video" }), content: { type: "video" } },
  { node: node({ uid: "uid-5", title: "Empty" }), content: null },
]);
eq(pool.length, 1, "only qbank-family packs reach the pool");
eq(pool[0].sourceUid, "uid-1", "the pool stamps the node uid");
eq(pool[0].sourcePath, "/qbank/pack", "the pool stamps the node path");
eq(pool[0].sourceCategory, "qbank", "a quiz node maps to the qbank folder");

/* ── filters ───────────────────────────────────────────────────────── */

const poolQ = [
  { id: "a", correct: 1, tags: ["cardio"], chapter: "Cardio", chapterId: "ch1", difficulty: "2/5" },
  { id: "b", correct: -1, tags: ["renal"], chapter: "Renal", chapterId: "ch2", difficulty: "3/5" },
  { id: "c", correct: 0, tags: [], chapter: "Cardio", chapterId: "ch1", difficulty: "5/5" },
  { id: "d", correct: 2, chapter: "Renal", chapterId: "ch2" },
];
eq(P.filterPoolByTags(poolQ, []).length, 4, "no tag filter keeps the pool");
eq(P.filterPoolByTags(poolQ, ["cardio"]).map((q) => q.id), ["a"], "a tag filter keeps the match");
eq(P.filterPoolByTags(poolQ, ["cardio", "renal"]).map((q) => q.id), ["a", "b"], "any selected tag matches");
eq(P.filterPoolByTags(poolQ, ["nope"]), [], "no match empties the pool");
eq(P.filterPoolByChapters(poolQ, []).length, 4, "no chapter filter keeps the pool");
eq(P.filterPoolByChapters(poolQ, ["Cardio"]).map((q) => q.id), ["a", "c"], "chapters filter by title");
eq(P.filterPoolByChapters(poolQ, ["ch2"]).map((q) => q.id), ["b", "d"], "chapters filter by id");
eq(P.filterPoolByQuestionType(poolQ, "all").length, 4, "the all type keeps the pool");
eq(P.filterPoolByQuestionType(poolQ, undefined).length, 4, "a missing type keeps the pool");
eq(P.filterPoolByQuestionType(poolQ, "mcq").map((q) => q.id), ["a", "c", "d"], "the mcq type keeps correct >= 0");
eq(P.filterPoolByQuestionType(poolQ, "written").map((q) => q.id), ["b"], "the written type keeps correct < 0");
eq(P.filterPoolByDifficulty(poolQ, "all").length, 4, "the all difficulty keeps the pool");
eq(P.filterPoolByDifficulty(poolQ, "easy").map((q) => q.id), ["a"], "1-2 out of 5 is easy");
eq(P.filterPoolByDifficulty(poolQ, "medium").map((q) => q.id), ["b"], "3 out of 5 is medium");
eq(P.filterPoolByDifficulty(poolQ, "hard").map((q) => q.id), ["c"], "4-5 out of 5 is hard");
eq(
  P.filterPoolByDifficulty([{ id: "t", difficulty: "Medium" }, { id: "u", difficulty: "easy" }], "medium").map((q) => q.id),
  ["t"],
  "a text difficulty falls back to a substring match",
);

/* ── progress predicates ───────────────────────────────────────────── */

eq(P.recordIsWrong({ attempts: 1, correct: false }, "override"), true, "a missed question is wrong under override");
eq(P.recordIsWrong({ attempts: 1, correct: true }, "override"), false, "a hit question is not");
eq(P.recordIsWrong({ attempts: 0 }, "override"), false, "an unattempted record is not wrong");
eq(P.recordIsWrong({ attempts: 1, correct: false, dismissed: true }, "override"), false, "a dismissed record is never wrong");
eq(P.recordIsWrong({ attempts: 1, correct: false, dismissed: true }, "override", true), true, "unless dismissed records are explicitly included");
eq(P.recordIsWrong({ attempts: 3, correctCount: 2 }, "accumulate"), true, "accumulate keeps a record with any miss");
eq(P.recordIsWrong({ attempts: 2, correctCount: 2 }, "accumulate"), false, "accumulate clears a clean record");
eq(P.recordIsFlagged({ flagged: true }, "override"), true, "a flagged record is flagged");
eq(P.recordIsFlagged({ everFlagged: 123 }, "override"), false, "override ignores a past flag");
eq(P.recordIsFlagged({ everFlagged: 123 }, "accumulate"), true, "accumulate keeps a past flag");
eq(P.recordIsFlagged({ flagged: true, dismissed: true }, "override"), false, "a dismissed record is not flagged");
eq(P.recordIsFlagged({ flagged: true, dismissed: true }, "override", true), true, "unless explicitly included");

eq(P.filterPoolByProgress(poolQ, "all").length, 4, "the all mode keeps the pool");
eq(P.filterPoolByProgress(poolQ, "wrong"), [], "with no stored progress nothing is wrong");
eq(P.filterPoolByProgress([{ id: "a", correct: 1, sourceUid: "u" }, { id: "b", correct: 1 }], "new").map((q) => q.id), ["a"], "new keeps unattempted questions that know their source and drops the ones that do not");
eq(P.filterPoolByProgress([{ id: "a", correct: 1 }], "new", "fallback-uid").length, 1, "a fallback uid lets a single-pack pool answer the question");
eq(P.poolHasSolvedQuestions(poolQ), false, "a pool with no stored progress reports nothing solved");

/* ── picking ───────────────────────────────────────────────────────── */

eq(P.pickQuestions(poolQ, 0), [], "asking for 0 picks nothing");
eq(P.pickQuestions(poolQ, -2), [], "a negative count picks nothing");
eq(P.pickQuestions(poolQ, 2).map((q) => q.id), ["a", "b"], "sequential picking takes the head of the pool");
eq(P.pickQuestions(poolQ, 99).length, 4, "asking for more than the pool returns the pool");
eq(P.pickQuestions(poolQ, 3, "sequential").length, 3, "an explicit sequential order behaves the same");

const realRandom = Math.random;
Math.random = () => 0.999999;
eq(P.pickQuestions(poolQ, 4, "random").map((q) => q.id), ["a", "b", "c", "d"], "random picking is a no-op when every draw lands on itself");
Math.random = () => 0;
const rotated = P.pickQuestions(poolQ, 4, "random").map((q) => q.id);
eq([...rotated].sort(), ["a", "b", "c", "d"], "random picking keeps every question exactly once");
Math.random = realRandom;
eq(P.pickQuestions(poolQ, 4, "random").length, 4, "random picking never returns more than the pool");

/* ── engine families ───────────────────────────────────────────────── */

eq(P.poolFamilyForEngine("quiz"), "mcq", "quiz is an mcq engine");
eq(P.poolFamilyForEngine("bank"), "mcq", "bank is an mcq engine");
eq(P.poolFamilyForEngine("written"), "written", "written is its own family");
eq(P.poolFamilyForEngine("mixed"), "mixed", "mixed is its own family");
eq(P.poolFamilyForEngine("flashcard"), null, "flashcard does not pool");
eq(P.poolFamilyForEngine("osce"), null, "osce does not pool");
eq(P.sharedPoolFamily([]), null, "no engines share nothing");
eq(P.sharedPoolFamily(["quiz", "bank"]), "mcq", "quiz and bank share mcq");
eq(P.sharedPoolFamily(["quiz", "written"]), null, "mcq and written share nothing");
eq(P.sharedPoolFamily(["flashcard"]), null, "an unpoolable engine shares nothing");
eq(P.canPoolTogether(["quiz", "bank", "written", "mixed"]), true, "the four qbank engines pool together");
eq(P.canPoolTogether(["quiz", "flashcard"]), false, "flashcard cannot join a pool");
eq(P.canPoolTogether([]), true, "an empty selection is trivially poolable");
eq(P.engineForPoolQuestion({ correct: 1, choices: ["a"] }), "quiz", "a question with a correct index runs as a quiz");
eq(P.engineForPoolQuestion({ correct: -1, choices: [], rubric: ["a"] }), "written", "a rubric-only question runs as written");
eq(P.engineForPoolQuestion({ correct: -1, choices: [] }), "quiz", "a question with neither rubric nor choices falls back to quiz");

/* ── result ────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nqbank-pool: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("qbank-pool: all assertions passed");
