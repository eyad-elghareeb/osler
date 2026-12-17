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

const { formatNumber } = createRequire(import.meta.url)(`../${OUT}`);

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

if (failures.length) {
  console.error(`test:number-format FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:number-format ok: grouping, Latin digits, non-finite values, device-locale independence");
