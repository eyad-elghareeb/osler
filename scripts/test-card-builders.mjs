#!/usr/bin/env node
/**
 * Admin card prefill builders: `npm run test:card-builders`.
 *
 * `src/lib/osler/cards/builders.ts` turns exam scores and leaderboard data
 * into a pre-filled share card for the admin composer. Every mistake here is
 * silent and public: a leaderboard that numbers its rows from zero, a fourth
 * place that shows up on a "top three" card, a blank name where the unknown
 * label should be, a raw `{n}` left in a stat, or the accent landing on
 * second place.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/cards/builders.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.card-builders.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { baseSpec, specFromExamTop3, specFromTopUsers } = requireBundle("../out/.card-builders.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- baseSpec defaults -----------------------------------------------------
const base = baseSpec({ siteName: "Osler", title: "Title", accent: "Accent" });
eq(base.size, "square", "a base card is square unless asked otherwise");
eq(base.direction, "ltr", "and reads left to right");
eq(base.directionMode, "auto", "with the direction mode left on auto");
eq(base.palette, "brand", "on the brand palette");
eq(base.brand, { name: "Osler", showMark: true }, "carrying the site name and its mark");
eq(base.headline, { eyebrow: "", title: "Title", accent: "Accent", support: undefined }, "with an empty eyebrow when none is given");
eq([base.chips, base.devices, base.statRows], [[], [], []], "and empty chips, devices and stat rows");
eq(base.showEcg, false, "with the ECG strip off");

const full = baseSpec({
  siteName: "Osler",
  eyebrow: "Eyebrow",
  title: "Title",
  accent: "Accent",
  support: "Support",
  chips: [{ id: "c1", label: "Chip" }],
  statRows: [{ rank: 1, label: "A", value: "1", accent: true }],
  size: "story",
  palette: "midnight",
});
eq([full.size, full.palette], ["story", "midnight"], "an explicit size and palette are kept");
eq(full.headline.support, "Support", "and the support line is carried");
eq(full.chips.length, 1, "along with the chips");
eq(full.statRows.length, 1, "and the stat rows");

// --- exam top three --------------------------------------------------------
const examLabels = { eyebrow: "Exam", title: "Top scores", support: "Support", unknown: "Unknown student" };
const exam = specFromExamTop3({
  siteName: "Osler",
  examTitle: "Cardiology midterm",
  top3: [
    { name: "Layla", score: 96.4 },
    { name: "", score: 88 },
    { name: "Omar", score: 85.5 },
    { name: "Nadia", score: 84 },
  ],
  labels: examLabels,
});
eq(exam.statRows.length, 3, "a top-three card keeps three rows even when more are passed");
eq(exam.statRows.map((r) => r.rank), [1, 2, 3], "numbered from one");
eq(exam.statRows.map((r) => r.value), ["96%", "88%", "86%"], "with each score rounded to a whole percent");
eq(exam.statRows.map((r) => r.label), ["Layla", "Unknown student", "Omar"], "and a blank name replaced by the unknown label");
eq(exam.statRows.map((r) => r.accent), [true, false, false], "only the winner is accented");
eq(exam.headline.accent, "Cardiology midterm", "the exam title is the card's accent line");
eq([exam.headline.eyebrow, exam.headline.title, exam.headline.support], ["Exam", "Top scores", "Support"], "the rest of the copy comes from the labels");
eq(exam.chips, [{ id: "chip-exam", label: "Exam" }], "and a single chip labels the card");
eq([exam.size, exam.palette], ["square", "brand"], "a top-three card is a square brand card");

const examEmpty = specFromExamTop3({ siteName: "Osler", examTitle: "Empty", top3: [], labels: examLabels });
eq(examEmpty.statRows, [], "no results means no rows, not a row of blanks");

const examHalf = specFromExamTop3({ siteName: "Osler", examTitle: "Half", top3: [{ name: "Solo", score: 0 }], labels: examLabels });
eq(examHalf.statRows, [{ rank: 1, label: "Solo", value: "0%", accent: true }], "a single zero score is still a row, reading 0%");

const examAr = specFromExamTop3({ lang: "ar", siteName: "Osler", examTitle: "Cardiology midterm", top3: [{ name: "Layla", score: 96.4 }], labels: examLabels });
eq(examAr.statRows.map((r) => r.value), ["٪96"], "an Arabic card puts the percent sign before the score");

// --- top users -------------------------------------------------------------
const userLabels = { eyebrow: "Learners", title: "Most active", support: "Support line", unknown: "Someone", attemptUnit: "{n} attempts" };
const users = specFromTopUsers({
  siteName: "Osler",
  users: [
    { name: "A", attempts: 120 },
    { name: "B", attempts: 98 },
    { name: "C", attempts: 77 },
    { name: "D", attempts: 60 },
    { name: "E", attempts: 41 },
    { name: "F", attempts: 12 },
  ],
  labels: userLabels,
});
eq(users.statRows.length, 5, "a leaderboard card keeps five rows");
eq(users.statRows.map((r) => r.rank), [1, 2, 3, 4, 5], "numbered from one");
eq(users.statRows[0].value, "120 attempts", "the attempt count is substituted into the unit");
eq(users.statRows[4].value, "41 attempts", "for every row, not just the first");
eq(users.statRows.map((r) => r.accent), [true, false, false, false, false], "only the top learner is accented");
eq([users.size, users.palette], ["slide", "midnight"], "a leaderboard card is a midnight slide");
eq(users.headline.accent, "Support line", "and its accent line is the support copy");
eq([users.headline.eyebrow, users.headline.title], ["Learners", "Most active"], "with the eyebrow and title from the labels");
eq(users.chips, [], "and no chip");

const usersUnknown = specFromTopUsers({ siteName: "Osler", users: [{ name: "", attempts: 3 }], labels: userLabels });
eq(usersUnknown.statRows[0].label, "Someone", "a blank learner name falls back to the unknown label");
eq(usersUnknown.statRows[0].value, "3 attempts", "and the count still reads");

if (failures.length) {
  console.error(`test:card-builders - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:card-builders - ok");
