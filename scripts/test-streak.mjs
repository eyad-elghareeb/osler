#!/usr/bin/env node
/**
 * Streak day-boundary logic: `npm run test:streak`.
 *
 * `streak.compute()` decides the number the dashboard shows and whether the 48h
 * restore banner appears. It anchors everything to UTC midnight, so a mistake
 * here is invisible in a same-day manual test and very visible to the user: the
 * streak reads 0 from the moment the UTC day rolls over until they answer, and
 * the restore banner never appears at all (it needs `current > 0`).
 *
 * These assertions walk a fixed clock through consecutive days, a skipped day, a
 * two-day gap, and the restore deadline itself.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { installFakeIdbCache } from "./lib/fake-idb-cache.mjs";

installFakeIdbCache();

const OUT = "out/.streak.cjs";
runNpx(
  ["esbuild", "src/lib/osler/storage.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

let clock = Date.parse("2026-12-05T12:00:00Z");
Date.now = () => clock;
const at = (day, hour = 12) => {
  clock = Date.parse(`2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`);
};
const DAY = 86_400_000;

const { storage, streak } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
let answered = 0;
const answer = () => {
  storage.recordAnswer("pack-1", `q${++answered}`, "qbank", { correct: true });
};

/* Day 5: first answer. */
at(5);
answer();
eq(streak.compute().current, 1, "one active day, active today");
eq(streak.compute().restoreDeadlineMs, null, "no deadline while today is active");

/* Day 6: consecutive. */
at(6);
answer();
eq(streak.compute().current, 2, "two consecutive days");

/* Day 7: nothing yet today. The chain from day 6 must still count, and the
 * 48h window must be reported so the restore banner can render. */
at(7);
const idle = streak.compute();
eq(idle.activeToday, false, "day 7 is not active yet");
eq(idle.current, 2, "the streak still reads 2 before the first answer of the day");
eq(idle.restoreDeadlineMs, Date.parse("2026-12-09T00:00:00Z"), "the restore deadline is 48h after the first missed UTC midnight");

/* Day 7 later: answering keeps the chain. */
at(7, 13);
answer();
eq(streak.compute().current, 3, "answering restores the same chain");

/* Day 9: one full missed day is still inside the 48h window, so the chain
 * survives and the deadline is the one that was set on day 7. */
at(9, 12);
const restoring = streak.compute();
eq(restoring.current, 3, "one full missed day is still inside the restore window");
eq(restoring.restoreDeadlineMs, Date.parse("2026-12-10T00:00:00Z"), "the deadline is the first missed midnight plus 48h");

/* Day 10, past the deadline with still no answer: the streak is lost. */
at(10, 1);
eq(streak.compute().current, 0, "the streak breaks once the restore deadline passes");
eq(streak.compute().restoreDeadlineMs, null, "no deadline once the streak is broken");

/* Day 10: restart. */
at(10);
answer();
eq(streak.compute().current, 1, "the streak restarts at 1");

/* Day 11 idle, day 12 answered: one missed day inside the chain is tolerated. */
at(11);
eq(streak.compute().current, 1, "the single active day still counts on an idle day");
at(12);
answer();
eq(streak.compute().current, 2, "one missed day inside the chain is tolerated");

/* Two consecutive missed days are not. */
at(17);
eq(streak.compute().current, 0, "two consecutive missed days break the chain");

/* A second isolated missed day, later in the chain, is its own restore
 * window — not a second strike against the first. Active: 10, 12 (11
 * missed). Idle 13, answer 14 (13 missed): both gaps are isolated, so the
 * chain is all three active days. The old one-skip-ever walk truncated at
 * the older gap and the streak DROPPED on the day the student studied,
 * inside the very window the restore banner had promised. */
at(13);
eq(streak.compute().current, 2, "idle day after a chain with an internal gap still reads the chain");
eq(streak.compute().restoreDeadlineMs, Date.parse("2026-12-15T00:00:00Z"), "the deadline covers answering on day 14");
at(14);
answer();
eq(streak.compute().current, 3, "answering inside the restore window grows the chain, never truncates it");

/* longest ignores the grace window: 3 consecutive days is still the best run. */
eq(streak.compute().longest, 3, "longest run is the unbroken 3-day streak");

if (failures.length) {
  console.error(`test:streak FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:streak ok: day boundary, restore window, grace and longest run");
