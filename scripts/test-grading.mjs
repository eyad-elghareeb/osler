#!/usr/bin/env node
/**
 * Written-answer grading: `npm run test:grading`.
 *
 * `gradeWithAI` asks Gemini for a JSON verdict on a written answer, and
 * `normalizeEvaluation` turns whatever comes back into the card the student
 * reads: a score out of 100, a pass/fail chip, strengths, gaps, feedback.
 *
 * That post-processing is pure and it is where a model's sloppy reply becomes
 * a user-visible state, so it is pinned here:
 *  - the score is clamped to 0-100 and rounded, so "150" cannot print 150/100;
 *  - pass/fail is derived from the score alone, so a model that says
 *    `passed: true` next to `score: 40` cannot hand out a pass;
 *  - "85%", "85/100" and "85 points" mean 85 rather than "not assessed",
 *    which is what `Number()` alone used to produce;
 *  - a fraction like "0.85" or a word like "high" stays ungradable instead of
 *    being guessed into a number;
 *  - fenced and chatty replies still parse, and unparseable text throws.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.grading.cjs";
runNpx(
  ["esbuild", "src/lib/osler/grading.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
);

const {
  parseJsonResponse,
  normalizeEvaluation,
  WRITTEN_PASSING_PERCENT,
  rubricVerdict,
  createManualEvaluation,
  writtenGrade,
  WRITTEN_GRADE_BANDS,
  DEFAULT_WRITTEN_GRADE_MODE,
  buildUserPrompt,
} = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const scoreOf = (score) => normalizeEvaluation({ score }, "test").score;
const passedOf = (score) => normalizeEvaluation({ score }, "test").passed;

// --- parseJsonResponse: what the model actually sends back ------------------
eq(parseJsonResponse('{"score":85}'), { score: 85 }, "plain json");
eq(parseJsonResponse('```json\n{"score":85}\n```'), { score: 85 }, "fenced json");
eq(parseJsonResponse('```\n{"score":85}\n```'), { score: 85 }, "fenced without language");
eq(
  parseJsonResponse('Here is the evaluation:\n{"score":85,"feedback":"ok"}\nHope that helps.'),
  { score: 85, feedback: "ok" },
  "json wrapped in prose",
);
eq(parseJsonResponse('  {"score":85}  '), { score: 85 }, "surrounding whitespace");

let threw = "";
try { parseJsonResponse("The answer is good."); } catch (err) { threw = err.message; }
eq(threw, "Could not parse Gemini response as JSON", "unparseable text throws");

// --- score: clamping and rounding -----------------------------------------
eq(scoreOf(85), 85, "integer score");
eq(scoreOf(150), 100, "over 100 clamps to 100");
eq(scoreOf(-5), 0, "negative clamps to 0");
eq(scoreOf(49.4), 49, "rounds down below the boundary");
eq(scoreOf(49.5), 50, "rounds up to the boundary");
eq(scoreOf(85.6), 86, "rounds up");
eq(scoreOf(0), 0, "zero is a real score");

// --- score: strings a compat-mode model may return -------------------------
eq(scoreOf("85"), 85, "numeric string");
eq(scoreOf("85%"), 85, "percent suffix");
eq(scoreOf("85 %"), 85, "percent with a space");
eq(scoreOf("85/100"), 85, "out of a hundred");
eq(scoreOf("85 points"), 85, "points suffix");
eq(scoreOf("85.5"), 86, "decimal string");
eq(scoreOf(" 85 "), 85, "padded numeric string");

// --- score: genuinely ungradable stays ungradable --------------------------
for (const value of ["N/A", "n/a", "", "high", "1/2", "0.85", "85 out of 90"]) {
  eq(scoreOf(value), null, `ungradable ${JSON.stringify(value)}`);
}
eq(scoreOf(null), null, "null score");
eq(scoreOf(undefined), null, "missing score");

// --- pass/fail is derived from the score, never taken from the model ------
eq(WRITTEN_PASSING_PERCENT, 50, "passing percentage");
eq(passedOf(WRITTEN_PASSING_PERCENT), true, "at the boundary passes");
eq(passedOf(WRITTEN_PASSING_PERCENT - 1), false, "just below the boundary fails");
eq(passedOf(100), true, "full marks pass");
eq(passedOf(0), false, "zero fails");
eq(passedOf(null), false, "ungraded is not a pass");
eq(normalizeEvaluation({ score: 40, passed: true }, "test").passed, false, "model cannot force a pass");
eq(normalizeEvaluation({ score: 90, passed: false }, "test").passed, true, "model cannot force a fail");

// --- strengths and gaps: arrays, bullet strings, or nothing ---------------
eq(
  normalizeEvaluation({ score: 80, strengths: ["clear", "accurate"], gaps: ["no doses"] }, "test"),
  {
    score: 80,
    passed: true,
    grade: "B",
    rubric: null,
    strengths: ["clear", "accurate"],
    gaps: ["no doses"],
    feedback: normalizeEvaluation({}, "test").feedback,
    source: "test",
  },
  "array lists pass through",
);
eq(
  normalizeEvaluation({ score: 80, strengths: "- clear\n* accurate\n• relevant", gaps: "- no doses\n\n" }, "test").strengths,
  ["clear", "accurate", "relevant"],
  "bullet strings split and strip markers",
);
eq(
  normalizeEvaluation({ score: 80, gaps: "- no doses\n\n" }, "test").gaps,
  ["no doses"],
  "blank bullet lines drop out",
);
eq(normalizeEvaluation({ score: 80 }, "test").strengths, [], "missing strengths is an empty list");
eq(normalizeEvaluation({ score: 80, strengths: [""] }, "test").strengths, [], "empty strings drop out");

// --- feedback: trimmed, with a fallback when the model sends nothing ------
const fallback = normalizeEvaluation({}, "test").feedback;
eq(typeof fallback, "string", "fallback feedback is a string");
eq(fallback.length > 0, true, "fallback feedback is not empty");
eq(normalizeEvaluation({ feedback: "  Solid answer.  " }, "test").feedback, "Solid answer.", "feedback is trimmed");
eq(normalizeEvaluation({ feedback: "   " }, "test").feedback, fallback, "blank feedback falls back");

// --- source is carried through for the card's provenance label ------------
eq(normalizeEvaluation({ score: 80 }, "Gemini x").source, "Gemini x", "source is kept");

// --- rubricVerdict: the one rule a rubric-marked answer is marked by -------
// A manual card used to say "Passed" for any answer with text in it, which is
// what he rejected at 211811131. The rubric is now the mark, and it is the same
// rule the rail uses, so the two cannot disagree.
const R4 = [{ criterion: "a", points: 1 }, { criterion: "b", points: 1 }, { criterion: "c", points: 1 }, { criterion: "d", points: 1 }];
eq(rubricVerdict(undefined, [], undefined), null, "no rubric has nothing to derive");
eq(rubricVerdict([], [], undefined), null, "empty rubric has nothing to derive");
eq(rubricVerdict(["a", "b"], [], 0), null, "zero maxScore has nothing to derive");
eq(rubricVerdict([{ criterion: "a", points: 0 }, { criterion: "b", points: 0 }], [true, true], undefined), null, "a rubric worth no points has nothing to derive");
eq(rubricVerdict(R4, [false, false, false, false], undefined), { earned: 0, total: 4, ratio: 0, score: 0, passed: false }, "nothing ticked is a fail, not a pass");
eq(rubricVerdict(R4, [true, true, false, false], undefined), { earned: 2, total: 4, ratio: 0.5, score: 50, passed: true }, "exactly the passing percentage passes");
eq(rubricVerdict(R4, [true, false, false, false], undefined), { earned: 1, total: 4, ratio: 0.25, score: 25, passed: false }, "below the threshold fails");
eq(rubricVerdict(R4, [true, true, true, false], undefined).passed, true, "above the threshold passes");
// maxScore replaces the rubric's own total, exactly as rubricScoreRatio did
// before this rule was pulled into one function - 2 of a declared 100 is 2%.
eq(rubricVerdict(R4, [true, true, false, false], 100).score, 2, "a declared maxScore is the denominator, not the rubric's own total");
eq(rubricVerdict(["a", "b"], [true, false], undefined).score, 50, "string criteria are worth one point each");
eq(rubricVerdict(R4, [true, true, true], undefined).total, 4, "a short tick row does not shrink the total");

// --- createManualEvaluation: rubric mark, or the old hasContent fallback --
const rubricMark = createManualEvaluation("some answer", false, rubricVerdict(R4, [true, false, false, false], undefined));
eq(rubricMark.score, 25, "the saved score is the rubric's");
eq(rubricMark.passed, false, "the saved verdict is the rubric's, not hasContent");
eq(rubricMark.source, "Manual grade", "the card still says it was marked by hand");
eq(/rubric/i.test(rubricMark.feedback), true, "the card says where the mark came from");
eq(createManualEvaluation("", false, rubricVerdict(R4, [false, false, false, false], undefined)).passed, false, "an empty answer with no ticks fails");
eq(createManualEvaluation("some answer", false, null).score, null, "without a rubric the score stays ungraded");
eq(createManualEvaluation("some answer", false, null).passed, true, "without a rubric an attempt still passes as before");
eq(createManualEvaluation("   ", false, null).passed, false, "without a rubric an empty answer does not pass");
eq(createManualEvaluation("", true, null).passed, true, "a photo alone counts as an attempt when there is no rubric");
eq(createManualEvaluation("some answer", false, rubricVerdict(undefined, [], undefined)).passed, true, "a rubric-less item keeps the fallback, not a 0%");

// --- writtenGrade: the letter comes from the score, never from the model ----
// A model that answers 82 and "A" is a contradiction nobody can arbitrate, so
// the letter is computed here from the same number the card shows.
eq(writtenGrade(null), null, "an ungraded answer has no letter");
eq(writtenGrade(0), "F", "zero is an F");
eq(writtenGrade(59), "F", "just below D is an F");
eq(writtenGrade(60), "D", "at the D boundary");
eq(writtenGrade(70), "C", "at the C boundary");
eq(writtenGrade(80), "B", "at the B boundary");
eq(writtenGrade(90), "A", "at the A boundary");
eq(writtenGrade(100), "A", "full marks");
eq(writtenGrade(Number.NaN), null, "a non-number has no letter");
// The bands are the one place the thresholds live, so they have to be ordered
// and cover every score from 0 up.
eq(WRITTEN_GRADE_BANDS.map((b) => b.min), [90, 80, 70, 60, 0], "bands are ordered high to low and end at 0");
eq(normalizeEvaluation({ score: 82, grade: "A" }, "test").grade, "B", "the model cannot hand out a letter that contradicts the score");
eq(normalizeEvaluation({ score: 82 }, "test").grade, "B", "the letter is filled in when the model sends none");

// --- fast mode: the verdict shape, and a rubric decision per criterion -----
eq(DEFAULT_WRITTEN_GRADE_MODE, "decisions", "decisions is the default for every student");
const fast = normalizeEvaluation({ score: 75, rubric: [{ index: 0, met: true }, { index: 1, met: false }] }, "Gemini test", "fast");
eq(fast.score, 75, "fast keeps the score");
eq(fast.passed, true, "fast derives passed from the score");
eq(fast.grade, "C", "fast derives the letter");
eq(fast.rubric, [{ index: 0, met: true }, { index: 1, met: false }], "fast keeps the per-criterion decisions");
eq(fast.strengths, [], "fast has no strengths to show");
eq(fast.gaps, [], "fast has no gaps to show");
eq(fast.feedback, "", "fast carries no feedback at all, not even the full mode's fallback sentence");
// Malformed rows are dropped rather than guessed: a decision on the wrong
// criterion would put a tick beside a line the student did not meet.
eq(
  normalizeEvaluation({ score: 50, rubric: [{ index: 0, met: true }, { index: "x" }, { met: true }, { index: -1 }] }, "t").rubric,
  [{ index: 0, met: true }],
  "malformed rubric rows are dropped, never coerced",
);
eq(normalizeEvaluation({ score: 50, rubric: "none" }, "t").rubric, null, "a non-array rubric is no rubric");
eq(
  normalizeEvaluation({ score: 50, rubric: [{ index: 1, met: true }, { index: 1, met: false }] }, "t").rubric,
  [{ index: 1, met: true }],
  "a duplicated rubric index keeps its first verdict",
);
// The criteria in the prompt are labelled with the 0-based index the model
// echoes back and the card looks up. Numbering them 1..N shifted every tick
// one criterion down and hid the last line entirely.
const prompt = buildUserPrompt("Q", "M", ["first criterion", "second criterion"], "A");
eq(prompt.includes("[0] first criterion"), true, "the first criterion is labelled [0]");
eq(prompt.includes("[1] second criterion"), true, "the second criterion is labelled [1]");
eq(prompt.includes("1. first criterion"), false, "criteria are not numbered from 1");
// Non-string strengths/gaps entries must not print as "null"/"[object Object]".
eq(
  normalizeEvaluation({ score: 80, strengths: ["clear", null, { text: "x" }, 42, "  "], gaps: [undefined, "doses"] }, "t").strengths,
  ["clear"],
  "only string strengths survive",
);
eq(
  normalizeEvaluation({ score: 80, gaps: [undefined, "doses"] }, "t").gaps,
  ["doses"],
  "only string gaps survive",
);
eq(normalizeEvaluation({ score: 50, rubric: [] }, "t").rubric, [], "an empty rubric stays empty");

// --- full mode is a superset, not a parallel type --------------------------
const full = normalizeEvaluation({ score: 80, passed: true, strengths: ["clear"], gaps: [], feedback: "Good." }, "t", "full");
eq(full.strengths, ["clear"], "full keeps its prose");
eq(full.grade, "B", "full derives the letter the same way");
eq(full.rubric, null, "full without rubric decisions says so rather than inventing them");

if (failures.length) {
  console.error(`test:grading - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:grading - ok");
