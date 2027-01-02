#!/usr/bin/env node
/**
 * Per-route first-load JS budget gate.
 *
 * report-chunks prints every route's first-load JS and never fails, so a
 * route could grow by a whole library and the only evidence was a bigger
 * number in a log nobody diffs. This is the same measurement
 * (scripts/lib/first-load.mjs) judged against a checked-in budget:
 * scripts/bundle-budget.json carries, per route, the gzip bytes measured
 * when the budget was last written and the budget itself — measured plus
 * headroom of 5% or 10 KiB, whichever is larger, rounded up to a KiB.
 * The headroom absorbs dependency patch bumps and build-environment
 * noise; a heavy library leaking into first load is an order of
 * magnitude larger than it and still fails.
 *
 * Four failures, all deliberate:
 *   - a route over its budget: the regression this gate exists for;
 *   - a route in the build with no budget entry: a new screen ships with
 *     its size reviewed, not discovered later;
 *   - a budget entry with no route in the build: the list only shrinks
 *     on purpose, so a deleted route cannot leave headroom behind for
 *     whatever reuses its path;
 *   - a malformed entry (missing, non-integer, non-positive or
 *     stringly-typed byte counts, a routes value that is not an object):
 *     an entry the comparison cannot judge must fail closed, because
 *     `gzip > undefined` is false and a typo would otherwise pass every
 *     route it touched.
 *
 * Updating the budget is a reviewed decision, not a reflex: run
 * `npm run build && npm run audit:bundle-budget -- --write`, then read
 * the diff. Every route whose number moved changed size in this build;
 * if that movement is not the change you meant to make, fix the change,
 * not the budget.
 *
 * Run AFTER `npm run build`. Exit codes: 0 within budget, 1 over,
 * unbudgeted or stale; 2 bad command line.
 */
const CLAIM =
  "source: the first-load JS gzip bytes of every exported route in out, against the checked-in per-route budget in scripts/bundle-budget.json";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { measureFirstLoad } from "./lib/first-load.mjs";

const HEADROOM_PERCENT = 5;
const HEADROOM_MIN_BYTES = 10 * 1024;

// --root/--budget exist so the gate's own test can point it at a fixture
// export instead of the real out/; production runs take the defaults.
let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let budgetPath = path.join(root, "scripts", "bundle-budget.json");
let write = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--write") write = true;
  else if (args[i] === "--root" && args[i + 1]) root = path.resolve(args[(i += 1)]);
  else if (args[i] === "--budget" && args[i + 1]) budgetPath = path.resolve(args[(i += 1)]);
  else {
    console.error("usage: node scripts/audit-bundle-budget.mjs [--write] [--root DIR] [--budget FILE]");
    process.exit(2);
  }
}

let measured;
try {
  measured = measureFirstLoad(root);
} catch (error) {
  console.error(`audit-bundle-budget: ${error.message}`);
  process.exit(1);
}

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;
const budgetFor = (gzip) =>
  Math.ceil((gzip + Math.max(gzip * (HEADROOM_PERCENT / 100), HEADROOM_MIN_BYTES)) / 1024) * 1024;

if (write) {
  const routes = {};
  for (const row of [...measured.routes].sort((a, b) => a.route.localeCompare(b.route))) {
    routes[row.route] = { measuredGzipBytes: row.gzip, budgetGzipBytes: budgetFor(row.gzip) };
  }
  const document = {
    comment:
      "Per-route first-load JS budget (gzip bytes), judged by scripts/audit-bundle-budget.mjs after `npm run build`. " +
      "budgetGzipBytes is measuredGzipBytes plus headroom (5% or 10 KiB, whichever is larger, rounded up to a KiB). " +
      "Regenerate with `npm run audit:bundle-budget -- --write` after a build, and review every number that moved.",
    routes,
  };
  fs.writeFileSync(budgetPath, `${JSON.stringify(document, null, 2)}\n`);
  console.log(
    `audit-bundle-budget: wrote budgets for ${measured.routes.length} routes to scripts/bundle-budget.json`,
  );
  process.exit(0);
}

let budget;
try {
  budget = JSON.parse(fs.readFileSync(budgetPath, "utf8"))?.routes;
} catch {
  console.error(
    "audit-bundle-budget: scripts/bundle-budget.json is missing or unreadable — " +
      "run `npm run build && npm run audit:bundle-budget -- --write` to create it.",
  );
  process.exit(1);
}

const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const malformed = [];
if (!isPlainObject(budget)) {
  malformed.push("routes: malformed budget — expected an object keyed by route");
} else {
  for (const [route, entry] of Object.entries(budget)) {
    const valid =
      route.startsWith("/") &&
      isPlainObject(entry) &&
      Number.isSafeInteger(entry.measuredGzipBytes) &&
      entry.measuredGzipBytes >= 0 &&
      Number.isSafeInteger(entry.budgetGzipBytes) &&
      entry.budgetGzipBytes > 0;
    if (!valid) {
      malformed.push(
        `${route}: malformed budget entry — measuredGzipBytes and budgetGzipBytes ` +
          "must be integers, the budget positive (regenerate with `-- --write` after a build)",
      );
    }
  }
}
if (malformed.length > 0) {
  console.error(`audit-bundle-budget: ${malformed.length} failure(s):`);
  for (const failure of malformed) console.error(`  ✕ ${failure}`);
  process.exit(1);
}

const failures = [];
const rows = [];
for (const row of measured.routes) {
  const entry = budget[row.route];
  if (!entry) {
    failures.push(`${row.route}: no budget entry (measured ${kb(row.gzip)} gz)`);
    continue;
  }
  rows.push({ ...row, budget: entry.budgetGzipBytes });
  if (row.gzip > entry.budgetGzipBytes) {
    failures.push(
      `${row.route}: ${kb(row.gzip)} gz over its ${kb(entry.budgetGzipBytes)} gz budget ` +
        `by ${kb(row.gzip - entry.budgetGzipBytes)}`,
    );
  }
}
const built = new Set(measured.routes.map((row) => row.route));
for (const route of Object.keys(budget)) {
  if (!built.has(route)) failures.push(`${route}: budget entry but no such route in the build`);
}

rows.sort((a, b) => b.gzip / b.budget - a.gzip / a.budget);
console.log(`first-load JS against budget (${rows.length} routes, tightest first):`);
for (const row of rows) {
  const percent = ((row.gzip / row.budget) * 100).toFixed(1);
  console.log(
    `  ${kb(row.gzip).padStart(9)} gz of ${kb(row.budget).padStart(9)} gz  ${percent.padStart(5)}%  ${row.route}`,
  );
}

if (failures.length > 0) {
  console.error(`\naudit-bundle-budget: ${failures.length} failure(s):`);
  for (const failure of failures) console.error(`  ✕ ${failure}`);
  console.error(
    "\nIf the growth is intended, update the budget in the same change: " +
      "`npm run build && npm run audit:bundle-budget -- --write`, then review the diff.",
  );
  process.exit(1);
}
console.log(`\n✓ every route is within its first-load JS budget.`);
