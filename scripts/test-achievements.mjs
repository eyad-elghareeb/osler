#!/usr/bin/env node
/**
 * Achievement registry: `npm run test:achievements`.
 *
 * `src/lib/osler/achievements.ts` is the single source of truth for which
 * achievements exist and how they unlock; the profile view renders whatever it
 * says, and storage persists the ids it returns. A broken entry is silent: an
 * unreachable threshold is an achievement nobody can ever earn, a zero
 * threshold is one everybody unlocks on their first visit, and a duplicated id
 * makes two rows share one unlock record.
 *
 * These assertions pin the registry's invariants rather than each threshold
 * twice: nothing unlocks on an empty profile, everything is reachable from a
 * maximal one, ids are unique, lookup resolves, and the handful of compound
 * checks really need both halves.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/achievements.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.achievements.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { ACHIEVEMENTS, evaluateAchievements, getAchievement } = requireBundle("../out/.achievements.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const EMPTY = {
  attempted: 0, correct: 0, accuracy: 0, packsStarted: 0,
  sessionsCompleted: 0, flashcardsReviewed: 0, notesCount: 0, currentStreak: 0,
};
const MAXIMAL = {
  attempted: 100000, correct: 100000, accuracy: 100, packsStarted: 100000,
  sessionsCompleted: 100000, flashcardsReviewed: 100000, notesCount: 100000, currentStreak: 100000,
};
const stats = (patch) => ({ ...EMPTY, ...patch });

// --- registry shape --------------------------------------------------------
eq(ACHIEVEMENTS.length > 0, true, "the registry is not empty");
const ids = ACHIEVEMENTS.map((a) => a.id);
eq(new Set(ids).size, ids.length, "achievement ids are unique");
eq(ids.every((id) => typeof id === "string" && id.length > 0), true, "every achievement has an id");
eq(ACHIEVEMENTS.every((a) => typeof a.check === "function"), true, "every achievement has a check");
eq(ACHIEVEMENTS.every((a) => typeof a.titleKey === "string" && typeof a.descKey === "string"), true, "every achievement has its two i18n keys");
eq(new Set(ACHIEVEMENTS.map((a) => a.titleKey)).size, ACHIEVEMENTS.length, "no two achievements share a title key");

// --- reachability ----------------------------------------------------------
eq(evaluateAchievements(EMPTY), [], "an empty profile unlocks nothing");
eq(evaluateAchievements(MAXIMAL).sort(), [...ids].sort(), "every achievement is reachable from a maximal profile");

// --- lookup ----------------------------------------------------------------
for (const def of ACHIEVEMENTS) {
  eq(getAchievement(def.id)?.id, def.id, `getAchievement finds ${def.id}`);
}
eq(getAchievement("no-such-achievement"), undefined, "an unknown id resolves to nothing");

// --- order and subsetting --------------------------------------------------
const partial = evaluateAchievements(stats({ attempted: 25, correct: 12, accuracy: 84, packsStarted: 3, currentStreak: 3 }));
eq(partial.length > 0, true, "a mid-progress profile unlocks something");
eq(new Set(partial).size, partial.length, "an unlock list has no duplicates");
eq(partial, ids.filter((id) => partial.includes(id)), "unlocks are reported in registry order");

// --- thresholds that matter ------------------------------------------------
eq(evaluateAchievements(stats({ attempted: 0 })).includes("first-steps"), false, "the first answer is required for the first achievement");
eq(evaluateAchievements(stats({ attempted: 1 })).includes("first-steps"), true, "one attempt earns the first achievement");
eq(evaluateAchievements(stats({ attempted: 99 })).includes("marathon"), false, "the hundredth attempt earns the marathon");
eq(evaluateAchievements(stats({ attempted: 100 })).includes("marathon"), true, "the hundredth attempt earns the marathon");
eq(evaluateAchievements(stats({ currentStreak: 2 })).includes("streak-3"), false, "a two-day streak is not a three-day streak");
eq(evaluateAchievements(stats({ currentStreak: 3 })).includes("streak-3"), true, "a three-day streak earns streak-3");

// Compound checks need both halves: accuracy alone, or volume alone, is not it.
const accurateButSmall = evaluateAchievements(stats({ attempted: 19, correct: 19, accuracy: 100 }));
eq(accurateButSmall.includes("on-fire"), false, "accuracy without the volume does not earn on-fire");
eq(accurateButSmall.includes("perfectionist"), false, "accuracy without the volume does not earn perfectionist");
const bigButShaky = evaluateAchievements(stats({ attempted: 50, correct: 40, accuracy: 79 }));
eq(bigButShaky.includes("on-fire"), false, "volume without the accuracy does not earn on-fire");
eq(evaluateAchievements(stats({ attempted: 50, correct: 45, accuracy: 90 })).includes("perfectionist"), true, "volume with the accuracy earns perfectionist");

// A count achievement must not fire off an unrelated counter.
const notesOnly = evaluateAchievements(stats({ notesCount: 5 }));
eq(notesOnly.includes("note-taker"), true, "five notes earns the notes achievement");
eq(notesOnly.includes("consistent"), false, "notes do not count as started packs");

if (failures.length) {
  console.error(`test:achievements - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:achievements - ok");
