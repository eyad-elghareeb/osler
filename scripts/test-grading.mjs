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
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.grading.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/grading.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const { parseJsonResponse, normalizeEvaluation, WRITTEN_PASSING_PERCENT } = createRequire(import.meta.url)(`../${OUT}`);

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
  { score: 80, passed: true, strengths: ["clear", "accurate"], gaps: ["no doses"], feedback: normalizeEvaluation({}, "test").feedback, source: "test" },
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

if (failures.length) {
  console.error(`test:grading - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:grading - ok");
