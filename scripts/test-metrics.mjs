#!/usr/bin/env node
/**
 * Derived question metrics: `npm run test:metrics`.
 *
 * `src/lib/osler/metrics.ts` computes every number on Profile's Performance
 * Insights and the QBank stat tiles from the stored question records. Nothing
 * is persisted, so a wrong denominator here is invisible: it just shows the
 * student a wrong accuracy, a wrong "first-try" rate or a wrong study chart.
 * The module had no test.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.metrics.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/metrics.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const M = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

const DAY = 24 * 60 * 60 * 1000;
const rec = (over = {}) => ({ id: "q", timestamp: Date.now(), ...over });

/* ── empty ─────────────────────────────────────────────────────────── */

const none = M.summarizeMetrics([]);
eq(none.totalAttempted, 0, "no records means nothing attempted");
eq(none.answeredCorrectly, 0, "no records means nothing correct");
eq(none.overallAccuracy, null, "accuracy is null, not 0, with no records");
eq(none.firstTryCount, 0, "no first-try count without records");
eq(none.firstTryAccuracy, null, "first-try accuracy is null with no records");
eq(none.avgTimeMs, null, "average time is null with no records");
eq(none.totalStudyMs, 0, "total study time is 0 with no records");
eq(none.repeatCount, 0, "nothing is repeated without records");
eq(none.repeatFirstAcc, null, "repeat first accuracy is null");
eq(none.repeatLastAcc, null, "repeat last accuracy is null");
eq(none.repeatGain, null, "no gain can be computed");
eq(none.topicStats, [], "no topics without records");
eq(none.difficultyStats, [], "no difficulty rows without records");
eq(none.byDay.length, 14, "the day chart is always 14 bars");
eq(none.byDay.every((d) => d.minutes === 0), true, "an idle fortnight is zero-filled, not sparse");
ok(none.byDay[13].date >= none.byDay[0].date, "the day chart runs oldest to newest");

/* ── accuracy ──────────────────────────────────────────────────────── */

const acc = M.summarizeMetrics([
  rec({ correct: true }),
  rec({ correct: true }),
  rec({ correct: false }),
]);
eq(acc.totalAttempted, 3, "every record counts as attempted");
eq(acc.answeredCorrectly, 2, "correct records are counted");
eq(acc.overallAccuracy, 67, "accuracy rounds to a whole percent");
eq(M.summarizeMetrics([rec({ correct: true }), rec({ correct: false })]).overallAccuracy, 50, "a half-correct pair is 50");

/* ── first try ─────────────────────────────────────────────────────── */

const firstTry = M.summarizeMetrics([
  rec({ firstAttemptCorrect: true, correct: false }),
  rec({ firstAttemptCorrect: false, correct: true }),
  rec({ correct: true }),
]);
eq(firstTry.firstTryCount, 2, "only records with a frozen first-attempt flag count");
eq(firstTry.firstTryAccuracy, 50, "first-try accuracy uses the frozen flag, not the latest answer");
eq(firstTry.overallAccuracy, 67, "overall accuracy uses the latest answer");

/* ── timing ────────────────────────────────────────────────────────── */

const timing = M.summarizeMetrics([
  rec({ timeMs: 10000, attempts: 2, avgTimeMs: 15000 }),
  rec({ timeMs: 30000, attempts: 1 }),
  rec({ attempts: 3 }),
]);
eq(timing.avgTimeMs, 20000, "the average uses only records with a measured duration");
eq(timing.totalStudyMs, 15000 * 2 + 30000, "total time uses the per-attempt average when one is stored");
eq(M.summarizeMetrics([rec({ attempts: 4, avgTimeMs: 1000 })]).totalStudyMs, 4000, "a record with only an average still contributes");
eq(M.summarizeMetrics([rec({ timeMs: 5000, attempts: 2 })]).totalStudyMs, 10000, "without an average the latest duration stands in for each attempt");
eq(M.summarizeMetrics([rec({})]).totalStudyMs, 0, "a record with no timing contributes nothing");

/* ── repeats ───────────────────────────────────────────────────────── */

const repeats = M.summarizeMetrics([
  rec({ attempts: 3, firstAttemptCorrect: false, correct: true }),
  rec({ attempts: 2, firstAttemptCorrect: false, correct: false }),
  rec({ attempts: 1, firstAttemptCorrect: true, correct: true }),
  rec({ attempts: 1, firstAttemptCorrect: true, correct: true }),
]);
eq(repeats.repeatCount, 2, "only records answered more than once are repeats");
eq(repeats.repeatFirstAcc, 0, "first-try accuracy among repeated records");
eq(repeats.repeatLastAcc, 50, "latest accuracy among repeated records");
eq(repeats.repeatGain, 50, "the gain is latest minus first among the same repeated records");

/* ── topics and difficulty ─────────────────────────────────────────── */

const topics = M.summarizeMetrics([
  rec({ tags: ["cardio"], attempts: 2, correctCount: 1, correct: false }),
  rec({ tags: ["cardio", "renal"], attempts: 1, correctCount: 1, correct: true }),
  rec({ tags: ["renal"], attempts: 3, correctCount: 3, correct: true }),
  rec({ tags: ["endo"], attempts: 1, correctCount: 1, correct: true }),
  rec({ tags: ["cardio"], attempts: 1, correctCount: 0, correct: false }),
]);
eq(topics.topicStats.map((s) => s.label), ["cardio", "renal", "endo"], "topics sort worst accuracy first");
eq(topics.topicStats[0], { label: "cardio", attempts: 4, correct: 2, accuracy: 50 }, "a topic sums attempts and correct counts across records");
eq(topics.topicStats[1], { label: "renal", attempts: 4, correct: 4, accuracy: 100 }, "a question tagged twice counts in both topics");
eq(topics.topicStats[2], { label: "endo", attempts: 1, correct: 1, accuracy: 100 }, "the best topic comes last");
eq(
  M.summarizeMetrics([
    rec({ tags: ["a"], attempts: 2, correctCount: 1 }),
    rec({ tags: ["b"], attempts: 4, correctCount: 2 }),
  ]).topicStats.map((s) => s.label),
  ["b", "a"],
  "equal accuracy ranks the topic with more attempts first",
);
eq(M.summarizeMetrics([rec({ tags: ["a"], attempts: 1, correct: true })]).topicStats[0].accuracy, 100, "a record without a correctCount falls back to its latest answer");

const diff = M.summarizeMetrics([
  rec({ difficulty: "2/5", attempts: 2, correctCount: 1 }),
  rec({ difficulty: "2/5", attempts: 2, correctCount: 2 }),
  rec({ difficulty: "5/5", attempts: 1, correctCount: 0 }),
]);
eq(diff.difficultyStats.map((s) => s.label), ["5/5", "2/5"], "difficulty rows are keyed by the stored label and sorted worst first");
eq(diff.difficultyStats[1].accuracy, 75, "difficulty accuracy aggregates every record at that label");

/* ── the 14-day chart ──────────────────────────────────────────────── */

const now = Date.now();
const chart = M.summarizeMetrics([
  rec({ timestamp: now, timeMs: 90000 }),
  rec({ timestamp: now - 3 * DAY, timeMs: 120000 }),
  rec({ timestamp: now - 13 * DAY, timeMs: 60000 }),
  rec({ timestamp: now - 20 * DAY, timeMs: 600000 }),
]);
eq(chart.byDay.length, 14, "the chart keeps 14 bars");
eq(chart.byDay[13].minutes, 2, "today's bar takes the latest measured duration, rounded to minutes");
eq(chart.byDay[10].minutes, 2, "a record three days back lands in its own bar");
eq(chart.byDay[0].minutes, 1, "the oldest bar in the window is filled");
eq(chart.byDay.reduce((n, d) => n + d.minutes, 0), 5, "a record older than the window contributes nothing to the chart");

// The documented trap: a record's cumulative estimate (avgTimeMs × attempts)
// must not be dumped on its latest-attempt day - that flooded "today" and
// emptied the days the studying actually happened.
const cumulative = M.summarizeMetrics([rec({ timestamp: now, timeMs: 60000, avgTimeMs: 600000, attempts: 10 })]);
eq(cumulative.byDay[13].minutes, 1, "the day chart uses the latest duration, not the cumulative estimate");
eq(cumulative.totalStudyMs, 6000000, "while the study total still uses the cumulative estimate");

const days = chart.byDay.map((d) => d.date);
eq(new Set(days).size, 14, "every bar is a distinct local date");
ok(days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), "bars are keyed by local YYYY-MM-DD");

/* ── weakest topics ────────────────────────────────────────────────── */

const stats = [
  { label: "cardio", attempts: 2, correct: 0, accuracy: 0 },
  { label: "renal", attempts: 3, correct: 1, accuracy: 33 },
  { label: "endo", attempts: 5, correct: 1, accuracy: 20 },
  { label: "resp", attempts: 1, correct: 0, accuracy: 0 },
];
eq(M.weakestTopics(stats).map((s) => s.label), ["renal", "endo"], "weakest topics need at least three attempts and keep the order they were handed (topicStats is already worst-first)");
eq(M.weakestTopics(stats, 1).map((s) => s.label), ["cardio", "renal", "endo", "resp"], "the minimum is configurable");
eq(M.weakestTopics(stats, 1, 2).map((s) => s.label), ["cardio", "renal"], "the list is capped by the limit");
eq(M.weakestTopics([]), [], "no topics means no weaknesses");

/* ── result ────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nmetrics: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("metrics: all assertions passed");
