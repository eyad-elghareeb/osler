#!/usr/bin/env node
/**
 * Spaced-repetition interval labels: `npm run test:srs-format`.
 *
 * `formatDueIn` in `src/lib/osler/srs/format.ts` turns a number of minutes
 * into the unit a "comes back in …" label is rendered with. A wrong unit or a
 * wrong rounding is silent: the card still returns on time, the label just
 * tells the student the wrong thing ("0 min" on a fresh card, "1 hour" for a
 * three-day gap, "12 month" for a year).
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/srs/format.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.srs-format.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { formatDueIn } = requireBundle("../out/.srs-format.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- minutes ---------------------------------------------------------------
eq(formatDueIn(1), { value: "5", unit: "min" }, "a single minute rounds up to the next 5, so a label never reads 0 min");
eq(formatDueIn(5), { value: "5", unit: "min" }, "an exact step stays put");
eq(formatDueIn(6), { value: "10", unit: "min" }, "and anything past it rounds up to the next step");
eq(formatDueIn(59), { value: "60", unit: "min" }, "the last minute under an hour is still minutes");

// --- hours -----------------------------------------------------------------
eq(formatDueIn(60), { value: "1", unit: "hour" }, "an hour is the first hour label");
eq(formatDueIn(90), { value: "2", unit: "hour" }, "and a half hour rounds to the nearest hour");
eq(formatDueIn(120), { value: "2", unit: "hour" }, "two hours reads as two");
eq(formatDueIn(1439), { value: "24", unit: "hour" }, "the last minute under a day is still hours");

// --- days ------------------------------------------------------------------
eq(formatDueIn(1440), { value: "1", unit: "day" }, "a day is the first day label");
eq(formatDueIn(1440 * 3), { value: "3", unit: "day" }, "three days reads as three");
eq(formatDueIn(1440 * 29), { value: "29", unit: "day" }, "the last day under a month is still days");

// --- months ----------------------------------------------------------------
eq(formatDueIn(1440 * 30), { value: "1", unit: "month" }, "thirty days is one month");
eq(formatDueIn(1440 * 61), { value: "2", unit: "month" }, "two months of 30.44 days each round to two");
eq(formatDueIn(1440 * 364), { value: "12", unit: "month" }, "the last day under a year is still months");

// --- years -----------------------------------------------------------------
eq(formatDueIn(1440 * 365.25), { value: "1.0", unit: "year" }, "a year reads with one decimal, not a bare 1");
eq(formatDueIn(1440 * 365.25 * 2), { value: "2.0", unit: "year" }, "two years too");
eq(formatDueIn(1440 * 365.25 * 1.5), { value: "1.5", unit: "year" }, "and a year and a half keeps its half");

// --- nonsense inputs -------------------------------------------------------
eq(formatDueIn(0), { value: "5", unit: "min" }, "zero minutes falls back to the smallest label rather than 0 min");
eq(formatDueIn(-30), { value: "5", unit: "min" }, "an overdue card never reads as negative");
eq(formatDueIn(Number.NaN), { value: "5", unit: "min" }, "a NaN interval falls back to the smallest label");
eq(formatDueIn(Number.POSITIVE_INFINITY), { value: "5", unit: "min" }, "and so does an infinite one");

// Every label is a digit string plus a unit, never "0" and never a raw float.
for (const minutes of [1, 4, 5, 7, 45, 60, 100, 1440, 5000, 20000, 500000, 2000000]) {
  const { value, unit } = formatDueIn(minutes);
  if (!/^\d+(\.\d)?$/.test(value)) failures.push(`label for ${minutes} is not a plain number: ${value}`);
  if (Number(value) <= 0) failures.push(`label for ${minutes} reads as zero: ${value}`);
  if (!["min", "hour", "day", "month", "year"].includes(unit)) failures.push(`label for ${minutes} has an unknown unit: ${unit}`);
}

if (failures.length) {
  console.error(`test:srs-format - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:srs-format - ok");
