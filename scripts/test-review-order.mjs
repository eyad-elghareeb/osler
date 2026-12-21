#!/usr/bin/env node
/**
 * Review order: `npm run test:review-order`.
 *
 * The ordering is the feature, so the rules are pinned rather than described:
 *
 *  - the tier table is self-consistent (each tier's declared maximum bonus is
 *    the one its constants actually produce), and no tier's maximum reaches the
 *    base of the tier above it. That pair is written as a property over the
 *    table, not as four hand-written assertions, so a later weight change that
 *    would interleave the tiers fails here instead of on someone's iPad;
 *  - the score arithmetic matches a worked example, number for number;
 *  - the tie-breakers produce one stable order, and ranking twice changes
 *    nothing;
 *  - a cold start (no history) still has an order;
 *  - the gate helper answers "is this configured at all".
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const OUT = "out/.review-order.cjs";
fs.mkdirSync("out", { recursive: true });
let mod = null;
try {
  await esbuild.build({
    entryPoints: ["src/lib/osler/review-order.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: OUT,
    logLevel: "silent",
  });
  mod = require(path.resolve(OUT));
} catch (e) {
  console.log("  FAIL review-order module missing or unbuildable:", String(e.message).split("\n")[0]);
}
if (!mod) process.exit(1);

const {
  REVIEW_TIER_ORDER,
  REVIEW_TIER_BASE,
  REVIEW_TIER_BONUS_MAX,
  REVIEW_WEIGHT_MAX,
  REVIEW_WEIGHT_POINTS_PER_UNIT,
  WRONG_REPEAT_POINTS,
  WRONG_REPEAT_CAP,
  FLAG_POINTS,
  WEAK_TOPIC_POINTS,
  RECENCY_BANDS,
  bonusPoints,
  hasAnyWeightedFile,
  normalizeWeight,
  rankReview,
  reviewTierCounts,
  scoreCandidate,
  tierOf,
} = mod;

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

const candidate = (over = {}) => ({
  id: "q1",
  uid: "pack-a",
  packIndex: 0,
  questionIndex: 0,
  tags: [],
  fileWeight: 0,
  wrong: false,
  flagged: false,
  attempts: 0,
  correctCount: 0,
  lastTouched: null,
  ...over,
});

/* ── the tier table is self-consistent ──────────────────────────────── */

const maxRecency = Math.max(...RECENCY_BANDS.map((band) => band.points));
const computedMax = {
  // The repeat bonus and the recency bonus stack; the flag bonus is for a
  // question that is here for the flag alone, so the maximum is the better of
  // the two paths rather than their sum.
  wrong: Math.max(WRONG_REPEAT_POINTS * WRONG_REPEAT_CAP + maxRecency, maxRecency + FLAG_POINTS),
  weightedFile: REVIEW_WEIGHT_MAX * REVIEW_WEIGHT_POINTS_PER_UNIT + WEAK_TOPIC_POINTS,
  unseen: WEAK_TOPIC_POINTS,
  rest: 0,
};
for (const tier of REVIEW_TIER_ORDER) {
  check(
    `the declared maximum bonus for ${tier} is the one its constants produce`,
    REVIEW_TIER_BONUS_MAX[tier] === computedMax[tier],
    `declared ${REVIEW_TIER_BONUS_MAX[tier]}, constants give ${computedMax[tier]}`,
  );
}

// The property that keeps a later weight change honest: whatever the constants
// become, a tier's best item must still lose to the next tier's worst.
for (let i = 0; i < REVIEW_TIER_ORDER.length - 1; i++) {
  const tier = REVIEW_TIER_ORDER[i];
  const next = REVIEW_TIER_ORDER[i + 1];
  // The gap between the bases has to be wider than anything a bonus can add,
  // or a lucky item in one tier climbs over an unlucky item in the tier above.
  const gap = REVIEW_TIER_BASE[tier] - REVIEW_TIER_BASE[next];
  check(
    `every ${tier} item outranks every ${next} item`,
    computedMax[tier] < gap,
    `best bonus in ${tier} = ${computedMax[tier]}, gap to ${next} = ${gap}`,
  );
}

// And the declared table is what the function actually adds.
const allBonuses = {
  wrong: [
    candidate({ wrong: true, attempts: 9, correctCount: 4, lastTouched: NOW - 1000, flagged: true }),
    candidate({ wrong: true, attempts: 9, correctCount: 4, lastTouched: NOW - 1000 }),
  ],
  weightedFile: [candidate({ fileWeight: REVIEW_WEIGHT_MAX, tags: ["weak"] })],
  unseen: [candidate({ tags: ["weak"] })],
  rest: [candidate({ attempts: 1, correctCount: 1, lastTouched: NOW - 40 * DAY })],
};
const weakTopics = new Set(["weak"]);
for (const tier of REVIEW_TIER_ORDER) {
  const highest = Math.max(...allBonuses[tier].map((item) => bonusPoints(item, { now: NOW, weakTopics })));
  check(`the ${tier} bonus can reach its declared maximum`, highest === computedMax[tier], `reached ${highest}`);
  check(`the ${tier} bonus never exceeds its declared maximum`, highest <= REVIEW_TIER_BONUS_MAX[tier]);
}

/* ── the worked example, number for number ──────────────────────────── */

const example = [
  // wrong 3 of 4 attempts, yesterday, also flagged
  { c: candidate({ id: "a", wrong: true, flagged: true, attempts: 4, correctCount: 1, lastTouched: NOW - 1 * DAY }), score: 1240 },
  // flagged only, touched two days ago
  { c: candidate({ id: "b", flagged: true, attempts: 2, correctCount: 2, lastTouched: NOW - 2 * DAY }), score: 1120 },
  // unseen, from a weight-90 file, weak topic
  { c: candidate({ id: "c", fileWeight: 90, tags: ["weak"] }), score: 795 },
  // seen correct, from a weight-40 file, five days ago
  { c: candidate({ id: "d", fileWeight: 40, attempts: 1, correctCount: 1, lastTouched: NOW - 5 * DAY }), score: 680 },
  // unseen, weak topic, unweighted
  { c: candidate({ id: "e", tags: ["weak"] }), score: 315 },
  // seen correct, nothing else
  { c: candidate({ id: "f", attempts: 1, correctCount: 1, lastTouched: NOW - 2 * DAY }), score: 100 },
];
for (const { c, score } of example) {
  eq(scoreCandidate(c, { now: NOW, weakTopics }), score, `score for ${c.id}`);
}

const ranked = rankReview(example.map((e) => e.c), { now: NOW, weakTopics });
eq(ranked.map((r) => r.candidate.id), ["a", "b", "c", "d", "e", "f"], "the worked example ranks in the expected order");
eq(ranked.map((r) => r.score), [1240, 1120, 795, 680, 315, 100], "the ranked scores are the worked example's");
eq(ranked.map((r) => r.tier), ["wrong", "wrong", "weightedFile", "weightedFile", "unseen", "rest"], "each item lands in its tier");
eq(reviewTierCounts(ranked), { wrong: 2, weightedFile: 2, unseen: 1, rest: 1 }, "tier counts match the list");

/* ── tiers never interleave, whatever the input ─────────────────────── */

const random = (seed) => {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
};
const rng = random(42);
const fuzz = Array.from({ length: 400 }, (_, i) => {
  const attempts = Math.floor(rng() * 6);
  const correctCount = Math.floor(rng() * (attempts + 1));
  const lastTouched = attempts === 0 ? null : NOW - Math.floor(rng() * 60) * DAY;
  const wrong = attempts > 0 && rng() > 0.6;
  return candidate({
    id: `q${String(i).padStart(3, "0")}`,
    uid: `pack-${Math.floor(rng() * 4)}`,
    packIndex: Math.floor(rng() * 4),
    questionIndex: Math.floor(rng() * 30),
    tags: rng() > 0.7 ? ["weak"] : [],
    fileWeight: rng() > 0.7 ? Math.floor(rng() * 120) : 0,
    wrong,
    flagged: rng() > 0.85,
    attempts,
    correctCount,
    lastTouched,
  });
});
const fuzzRanked = rankReview(fuzz, { now: NOW, weakTopics });
const tierIndex = fuzzRanked.map((r) => REVIEW_TIER_ORDER.indexOf(r.tier));
check("the fuzz run keeps tiers in order", tierIndex.every((v, i) => i === 0 || v >= tierIndex[i - 1]));
check("the fuzz run is a permutation of the input", new Set(fuzzRanked.map((r) => r.candidate.id)).size === fuzz.length);
check("the fuzz run is monotone in score", fuzzRanked.every((r, i) => i === 0 || r.score <= fuzzRanked[i - 1].score));
const again = rankReview(fuzz, { now: NOW, weakTopics });
eq(again.map((r) => r.candidate.id), fuzzRanked.map((r) => r.candidate.id), "ranking twice gives the same order");
eq(rankReview([...fuzz].reverse(), { now: NOW, weakTopics }).map((r) => r.candidate.id), fuzzRanked.map((r) => r.candidate.id), "the order does not depend on input order");

/* ── tie-breakers ───────────────────────────────────────────────────── */

const tied = [
  candidate({ id: "b", packIndex: 1, questionIndex: 0, attempts: 1, correctCount: 1, lastTouched: NOW - 5 * DAY }),
  candidate({ id: "a", packIndex: 0, questionIndex: 2, attempts: 1, correctCount: 1, lastTouched: NOW - 5 * DAY }),
  candidate({ id: "c", packIndex: 0, questionIndex: 1, attempts: 1, correctCount: 1, lastTouched: NOW - 5 * DAY }),
  candidate({ id: "d", packIndex: 0, questionIndex: 1, attempts: 1, correctCount: 1, lastTouched: NOW - 1 * DAY }),
];
eq(rankReview(tied, { now: NOW }).map((r) => r.candidate.id), ["d", "c", "a", "b"], "equal scores break on recency, then pack, then question");

const identical = [candidate({ id: "z", attempts: 1, correctCount: 1, lastTouched: NOW - 2 * DAY }), candidate({ id: "y", attempts: 1, correctCount: 1, lastTouched: NOW - 2 * DAY })];
eq(rankReview(identical, { now: NOW }).map((r) => r.candidate.id), ["y", "z"], "a total tie breaks on id, so the order is still total");

/* ── cold start and the gate ────────────────────────────────────────── */

const cold = [
  candidate({ id: "light", packIndex: 2, questionIndex: 0, fileWeight: 20 }),
  candidate({ id: "heavy", packIndex: 1, questionIndex: 3, fileWeight: 95 }),
  candidate({ id: "none", packIndex: 0, questionIndex: 1 }),
  candidate({ id: "none-2", packIndex: 0, questionIndex: 0 }),
];
const coldRanked = rankReview(cold, { now: NOW });
eq(coldRanked.map((r) => r.candidate.id), ["heavy", "light", "none-2", "none"], "with no history, weighted files lead by weight and the rest keep pack order");
eq(coldRanked.map((r) => r.reason.key), ["weightedFile", "weightedFile", "unseen", "unseen"], "cold-start reasons are the file and unseen");

const noWeights = cold.map((c) => candidate({ ...c, fileWeight: 0 }));
eq(rankReview(noWeights, { now: NOW }).map((r) => r.reason.key), ["unseen", "unseen", "unseen", "unseen"], "with no weights at all, nothing is exam material");
check("no weights anywhere means the gate is closed", hasAnyWeightedFile([0, null, undefined]) === false);
check("one weighted file opens the gate", hasAnyWeightedFile([0, null, 1]) === true);

/* ── weights are clamped into their scale ───────────────────────────── */

eq(normalizeWeight(undefined), 0, "an absent weight is zero");
eq(normalizeWeight(-5), 0, "a negative weight is zero");
eq(normalizeWeight(40), 40, "a weight in range is kept");
eq(normalizeWeight(500), REVIEW_WEIGHT_MAX, "a weight above the scale is clamped");
eq(scoreCandidate(candidate({ fileWeight: 500 }), { now: NOW }), scoreCandidate(candidate({ fileWeight: REVIEW_WEIGHT_MAX }), { now: NOW }), "a clamped weight scores like the maximum");
eq(tierOf(candidate({ fileWeight: 0.5 })), "weightedFile", "any positive weight makes the file exam material");

/* ── a dismissed question is not a mistake ──────────────────────────── */

eq(tierOf(candidate({ dismissed: true, attempts: 2, correctCount: 0, lastTouched: NOW - DAY })), "rest", "a dismissed question is not in the wrong tier");
eq(rankReview([candidate({ id: "d", dismissed: true, attempts: 2, correctCount: 0, lastTouched: NOW - DAY })], { now: NOW })[0].reason.key, "rest", "and it says so plainly");

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
