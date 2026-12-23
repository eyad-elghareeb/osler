#!/usr/bin/env node
/**
 * Number formatting: `npm run test:number-format`.
 *
 * `docs/numerals.md` records the decision that the app prints Western digits in
 * every language, Arabic included. A bare `n.toLocaleString()` inherits the
 * DEVICE's numbering system, so on an Arabic device the same figure printed as
 * Eastern-Arabic digits in one panel and `2026` in the counter beside it.
 *
 * This pins the helper every user-facing figure now goes through, and pins the
 * failure it exists to prevent, so the reason survives the next refactor.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.number-format.cjs";
runNpx(
  ["esbuild", "src/lib/number-format.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

const { formatNumber, formatPercent } = createRequire(import.meta.url)(`../${OUT}`);

const FORMAT_OUT = "out/.format.cjs";
runNpx(
  ["esbuild", "src/lib/osler/format.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${FORMAT_OUT}`, "--log-level=error"],
);
const { formatTime, formatMs, sessionDurationSec } = createRequire(import.meta.url)(`../${FORMAT_OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* -- Grouping and Latin digits -------------------------------------- */
eq(formatNumber(0), "0", "zero prints without a separator");
eq(formatNumber(7), "7", "a small number prints as itself");
eq(formatNumber(999), "999", "three digits print without a separator");
eq(formatNumber(1000), "1,000", "thousands are grouped");
eq(formatNumber(1234567), "1,234,567", "millions are grouped");
eq(formatNumber(-1234), "-1,234", "a negative number keeps its sign and grouping");
eq(formatNumber(1234.5), "1,234.5", "a fraction keeps its decimal point");
ok(!/[\u0660-\u0669]/.test(formatNumber(1234567)), "no Eastern-Arabic digits");

/* -- Non-finite values stay honest instead of throwing -------------- */
eq(formatNumber(NaN), "NaN", "NaN prints as NaN");
eq(formatNumber(Infinity), "Infinity", "Infinity prints as Infinity");
eq(formatNumber(-Infinity), "-Infinity", "negative Infinity prints as -Infinity");

/* -- The failure mode this helper exists to prevent ----------------- */
// An Arabic device locale formats the same number with Eastern-Arabic digits
// and Arabic thousands separators. That is what `n.toLocaleString()` used to
// produce on those devices.
const deviceStyle = (1234567).toLocaleString("ar-EG");
ok(/[\u0660-\u0669]/.test(deviceStyle), "an Arabic device locale really does print Eastern-Arabic digits");
ok(deviceStyle !== formatNumber(1234567), "the helper does not inherit the device format");

/* -- Same output as an explicit English locale ---------------------- */
eq(formatNumber(1234567), (1234567).toLocaleString("en-US"), "the helper matches an explicit en-US format");
eq(formatNumber(45.678, { maximumFractionDigits: 1 }), (45.678).toLocaleString("en-US", { maximumFractionDigits: 1 }), "options pass through to the pinned locale");
ok(!/[\u0660-\u0669]/.test(formatNumber(45.678, { maximumFractionDigits: 1 })), "options keep Western digits");

/* -- Percentages: sign after the number in English, before it in Arabic -- */
const FSI = "\u2068";
const PDI = "\u2069";
eq(formatPercent("en", 50), "50%", "English keeps the sign after the number");
eq(formatPercent("ar", 50), `${FSI}٪50${PDI}`, "Arabic puts ٪ before the number, bidi-isolated");
eq(formatPercent("ar", 50, { isolate: false }), "٪50", "plain-text destinations get the bare Arabic form");
eq(formatPercent("en", 85.5), "85.5%", "a fraction prints exactly, unrounded");
eq(formatPercent("ar", "+5"), `${FSI}٪+5${PDI}`, "a signed delta keeps its sign inside the isolate");
eq(formatPercent("ar", "−4", { isolate: false }), "٪−4", "a negative delta keeps its minus");
eq(formatPercent("en", 45.678, { maximumFractionDigits: 1 }), "45.7%", "number options pass through");
eq(formatPercent("ar", 45.678, { maximumFractionDigits: 1, isolate: false }), "٪45.7", "number options pass through in Arabic too");
ok(!/[\u0660-\u0669]/.test(formatPercent("ar", 50)), "Arabic percent keeps Western digits");

/* -- Clock formatting: fractions and corrupt values never print raw -- */
eq(formatTime(0), "00:00", "zero seconds");
eq(formatTime(61.5), "01:01", "fractional seconds floor, not print as 01:1.5");
eq(formatTime(3661.9), "1:01:01", "fractional seconds floor past an hour");
eq(formatTime(-5), "00:00", "negatives clamp to zero");
eq(formatTime(Number.NaN), "00:00", "NaN reads as zero, not NaN:NaN");
eq(formatTime(Number.POSITIVE_INFINITY), "00:00", "Infinity reads as zero");
eq(formatMs(42000), "42s", "milliseconds under a minute");
eq(formatMs(Number.NaN), "0s", "NaN milliseconds read as zero");
eq(sessionDurationSec({ startedAt: 1000, completedAt: 61000, pausedMs: 10000 }), 50, "paused time is excluded");
eq(sessionDurationSec({ startedAt: Number.NaN, completedAt: 61000 }), 0, "a corrupt timestamp is zero, not NaN");

if (failures.length) {
  console.error(`test:number-format FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:number-format ok: grouping, Latin digits, non-finite values, device-locale independence, percent sign placement");
