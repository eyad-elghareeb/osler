#!/usr/bin/env node
/**
 * UI date locale: `npm run test:date-locale`.
 *
 * Timestamps the user reads (support threads, notifications, exam results, a
 * sync preview) were formatted with `toLocaleString()` and no locale, which
 * hands the format to the DEVICE: an Arabic UI on an English phone printed
 * English dates. They now go through `dateLocale(lang)`.
 *
 * The Arabic locale is pinned to the Latin numbering system on purpose (see
 * `docs/numerals.md`), so an Arabic date reads 14/11/2026 like every counter,
 * timer and score in the UI. That is an invariant worth failing a test over.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.date-locale.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/i18n/index.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const { dateLocale, AR_DATE_LOCALE } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* -- The helper ----------------------------------------------------- */
eq(dateLocale("ar"), AR_DATE_LOCALE, "Arabic maps to the app's Arabic date locale");
eq(dateLocale("en"), "en", "English maps to the plain English locale");
eq(AR_DATE_LOCALE, "ar-EG-u-nu-latn", "the Arabic date locale still pins the Latin numbering system");
ok(AR_DATE_LOCALE.includes("-u-nu-latn"), "the Arabic date locale carries the numbering-system extension");

/* -- What the two locales actually render --------------------------- */
const instant = Date.UTC(2025, 11, 6, 12, 0, 0);
const ar = new Date(instant).toLocaleDateString(dateLocale("ar"));
const en = new Date(instant).toLocaleDateString(dateLocale("en"));

ok(ar.length > 0 && en.length > 0, "both locales render a date");
ok(ar !== en, "the Arabic and English dates are not identical");
ok(/[0-9]/.test(ar), "the Arabic date keeps Latin digits");
ok(!/[\u0660-\u0669]/.test(ar), "the Arabic date never uses Arabic-Indic digits");
// The order differs on purpose - Arabic (Egypt) is day-first, English is
// month-first - so the same instant prints the same numbers in another order.
eq(
  ar.replace(/\D/g, "").split("").sort().join(""),
  en.replace(/\D/g, "").split("").sort().join(""),
  "both locales print the same day, month and year numbers",
);

// A month name proves the locale is really in use, not just a numeric format.
const arLong = new Date(instant).toLocaleDateString(dateLocale("ar"), { dateStyle: "long" });
const enLong = new Date(instant).toLocaleDateString(dateLocale("en"), { dateStyle: "long" });
ok(/[\u0600-\u06FF]/.test(arLong), "a long Arabic date uses Arabic letters");
ok(/[A-Za-z]/.test(enLong), "a long English date uses Latin letters");
ok(!/[\u0660-\u0669]/.test(arLong), "a long Arabic date keeps Latin digits");

/* -- A date-time string keeps the same invariants ------------------- */
const arWithTimes = new Date(instant).toLocaleString(dateLocale("ar"), { dateStyle: "medium", timeStyle: "short" });
ok(/[\u0600-\u06FF]/.test(arWithTimes), "a date-time string in Arabic keeps Arabic letters");
ok(!/[\u0660-\u0669]/.test(arWithTimes), "a date-time string in Arabic keeps Latin digits");

if (failures.length) {
  console.error(`test:date-locale FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:date-locale ok: language mapping, Latin digits in Arabic, identical numerals");
