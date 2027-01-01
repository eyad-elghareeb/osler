#!/usr/bin/env node
/**
 * Scheduler maths: `npm run test:srs`.
 *
 * `src/lib/osler/srs` decides when every flashcard comes back, and it had no
 * test. Nothing else in the app can notice when it goes wrong: a bad interval
 * is a card that quietly disappears for a year, and a bad lapse path is a card
 * you got wrong that comes back tomorrow. These assertions pin the invariants
 * the module documents: the rating order, the relearn step, the ease clamps,
 * the interval ceiling, the fuzz window, and the legacy-record inference that
 * keeps an existing library from re-graduating all at once.
 *
 * Math.random is stubbed so the fuzz is deterministic.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.srs.cjs";
runNpx(
  ["esbuild", "src/lib/osler/srs/index.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

const { schedule, normalizeState, newState, previewIntervals, DEFAULT_SCHEDULER_CONFIG: config } =
  createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

Math.random = () => 0.5;

const mature = { ...newState(config), ease: 2.5, interval: 10, reps: 3 };

const again = schedule(mature, "again", config);
const hard = schedule(mature, "hard", config);
const good = schedule(mature, "good", config);
const easy = schedule(mature, "easy", config);

eq(again.dueInMinutes, config.relearnMinutes, "again comes back in the relearn step, not a day");
eq(again.interval, 0, "again stores interval 0 while relearning");
eq(again.reps, 0, "again resets the consecutive-pass count");
eq(again.lapses, mature.lapses + 1, "again counts a lapse");
ok(
  again.dueInMinutes < hard.dueInMinutes && hard.dueInMinutes < good.dueInMinutes && good.dueInMinutes < easy.dueInMinutes,
  "again < hard < good < easy",
);
eq(hard.interval, 12, "hard floors at interval + 1 day over the 1.2x multiplier");
eq(good.interval, 25, "good multiplies a mature interval by ease");
eq(easy.interval, 34.45, "easy applies the ease bonus first, then multiplies by ease and the easy bonus");

let lapsed = newState(config);
for (let i = 0; i < 20; i++) lapsed = { ...lapsed, ...schedule(lapsed, "again", config) };
eq(lapsed.ease, config.minEase, "ease never drops below the configured floor");

let praised = newState(config);
for (let i = 0; i < 20; i++) praised = { ...praised, ...schedule(praised, "easy", config) };
eq(praised.ease, config.maxEase, "ease never climbs past the configured ceiling");

Math.random = () => 1;
const ceiling = schedule({ ...mature, ease: 3.0, interval: 300 }, "easy", config);
ok(ceiling.interval <= config.maxIntervalDays, `fuzz cannot push an interval past the ceiling (got ${ceiling.interval})`);
Math.random = () => 0.5;

Math.random = () => 1;
const fuzzUp = schedule(mature, "good", config).interval;
Math.random = () => 0;
const fuzzDown = schedule(mature, "good", config).interval;
Math.random = () => 0.5;
eq(fuzzUp, 26.25, "the top of the fuzz window is +5% of the base interval");
eq(fuzzDown, 23.75, "the bottom of the fuzz window is -5% of the base interval");
eq(schedule({ ...mature, reps: 1 }, "good", config).interval, 25, "no fuzz before fuzzAfterReps");

const fresh = previewIntervals(null, config);
eq(fresh.again.dueInMinutes, config.relearnMinutes, "a new card rated again relearns in minutes");
eq(fresh.hard.interval, config.hardDays, "a new card rated hard uses hardDays");
eq(fresh.good.interval, config.graduatingDays, "a new card rated good graduates");
eq(fresh.easy.interval, config.easyDays, "a new card rated easy uses easyDays");

const legacy = normalizeState({ ease: 2.5, interval: 6, reviewCount: 4, correctCount: 3 }, config);
eq(legacy.reps, 4, "reps are inferred from reviewCount on a legacy record");
eq(legacy.lapses, 1, "lapses are inferred from the old counters");
eq(schedule(legacy, "good", config).interval, 15, "a legacy card keeps its interval instead of re-graduating to 1 day");
eq(normalizeState({ ease: 99, interval: 6 }, config).ease, config.maxEase, "an out-of-range stored ease is clamped on load");
eq(normalizeState({ ease: 0, interval: -3 }, config).ease, config.startingEase, "a zero ease falls back to the starting ease");

// A corrupt/imported record must not schedule a NaN due date: JSON sync
// turns NaN into null, but a backup or plugin write can carry negative or
// non-finite counters, and Math.max(0, NaN) is NaN.
const corrupt = normalizeState(
  { ease: Number.NaN, interval: Number.POSITIVE_INFINITY, reviewCount: Number.NaN, correctCount: -2, reps: -3, lapses: Number.NaN, relearnStep: -1 },
  config,
);
ok(Number.isFinite(corrupt.interval) && corrupt.interval >= 0, "a non-finite interval normalises to a finite one");
eq(corrupt.reps, 0, "negative reps normalise to zero");
eq(corrupt.lapses, 0, "non-finite lapses normalise to zero");
const corruptOutcome = schedule(corrupt, "good", config);
ok(Number.isFinite(corruptOutcome.dueInMinutes) && corruptOutcome.dueInMinutes > 0, "scheduling a corrupt record yields a finite due time");
ok(Number.isFinite(corruptOutcome.interval), "scheduling a corrupt record yields a finite interval");

if (failures.length) {
  console.error(`test:srs FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:srs ok: rating order, relearn step, ease clamps, ceiling, fuzz window, legacy inference");
