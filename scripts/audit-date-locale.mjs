#!/usr/bin/env node
/**
 * Dates follow the UI language, not the device - `npm run audit:date-locale`.
 *
 * `toLocaleDateString()` with no locale (`undefined`, or the empty array
 * `[]`, which Intl treats the same way) hands the format to the
 * browser, so an Arabic UI on an English phone prints "Nov 17" and an English UI
 * on an Arabic phone prints Arabic numerals. `dateLocale(lang)` from
 * src/lib/osler/i18n is the one way to format a date the user reads; see
 * docs/numerals.md for why the Arabic locale pins Latin digits.
 *
 * The helper itself is covered by test-date-locale. This audit covers the call
 * sites, because that is where the bug actually was: the helper existed and
 * several screens still bypassed it.
 *
 * PENDING is the honest backlog, not a rubber stamp: each entry is a file that
 * still formats dates with the device locale. Converting one means deleting its
 * line here, and the list must never grow - a new call site fails the build.
 */
import { readFileSync, readdirSync } from "node:fs";

/** Files that still hand a date to the device locale. Empty: the backlog was
 *  burned down in one pass. Keep it that way - a new entry is a decision, not a
 *  shortcut. */
const PENDING = new Map([]);

/** Not user-visible text: a data attribute, and the helper's own source. */
const EXEMPT = new Set([
  "src/lib/osler/i18n/index.ts",
]);

const PATTERN = /toLocale(?:Date|Time)?String\(\s*(?:undefined|\[\s*\])?\s*[,)]/;
const NUMBER_ONLY = /maximumFractionDigits|minimumFractionDigits|style:\s*"(?:percent|currency)"/;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(path));
    else if (/\.(ts|tsx)$/.test(entry.name) && !path.includes("__tests__")) out.push(path);
  }
  return out;
}

const failures = [];
const stale = [];
for (const file of [...walk("src"), ...walk("plugins")]) {
  if (EXEMPT.has(file)) continue;
  const text = readFileSync(file, "utf8");
  const hits = text.split("\n").filter((line) => PATTERN.test(line) && !NUMBER_ONLY.test(line)).length;
  const pending = PENDING.get(file);
  if (hits > 0 && !pending) failures.push(`${file}: ${hits} date call(s) bypass dateLocale(lang)`);
  if (hits === 0 && pending) stale.push(`${file}: listed as pending but has no locale-less date call - drop it`);
}

if (stale.length) {
  // A stale entry would silently allow the file to regress back to device dates.
  for (const s of stale) failures.push(s);
}

// Numbers are the same decision (docs/numerals.md): a device-locale number on
// an Arabic phone prints Eastern-Arabic digits beside Western counters.
const NUMBER_BYPASS = /toLocaleString\(\s*(?:undefined)?\s*,?\s*\{[^}]*\b(?:maximumFractionDigits|minimumFractionDigits)\b/;
for (const file of [...walk("src"), ...walk("plugins")]) {
  if (EXEMPT.has(file) || file === "src/lib/number-format.ts") continue;
  const text = readFileSync(file, "utf8");
  const hits = text.split("\n").filter((line) => NUMBER_BYPASS.test(line)).length;
  if (hits > 0) failures.push(`${file}: ${hits} number(s) bypass formatNumber`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} date-locale problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  console.error("Dates go through dateLocale(lang) (@/lib/osler/i18n); numbers through formatNumber (@/lib/number-format).");
  process.exit(1);
}
console.log("OK  - every user-facing date goes through dateLocale(lang)");
