#!/usr/bin/env node
/**
 * Coverage guard - `npm run test:ui:coverage`.
 *
 * A suite that covers "every screen" has to say what every screen means. This
 * reads the routes under `src/app`, reads every flow's `covers` list, and
 * fails when a route has no flow. A new page therefore arrives with a test or
 * fails the build, which is the only way this stays true after the week it was
 * written.
 *
 * The structural `routes` spec does not count. Its flows assert that a screen
 * renders, which is the floor, not coverage: if it satisfied this guard the
 * guard would report full coverage of an app nobody has exercised. A route is
 * covered only by a flow that asserts something specific to it, and the rest
 * are listed by name as uncovered.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { specs } from "./specs/index.mjs";
import { DYNAMIC_ROUTE_COUNT, ROUTES } from "./lib/routes.mjs";

const coverCount = new Map();
const smokeCount = new Map();
for (const spec of specs) {
  for (const flow of spec.flows) {
    for (const route of flow.covers || []) {
      if (spec.name === "routes") {
        smokeCount.set(route, (smokeCount.get(route) || 0) + 1);
        continue;
      }
      const entry = coverCount.get(route) || { flows: 0, specs: new Set() };
      entry.flows += 1;
      entry.specs.add(spec.name);
      coverCount.set(route, entry);
    }
  }
}

const BASELINE_PATH = new URL("./uncovered-baseline.json", import.meta.url);
const writeBaseline = process.argv.includes("--write-baseline");

/**
 * Routes whose only honest test is "it renders".
 *
 * These are read-only pages: health, analytics, audit, the export list, the raw
 * content dump, the admin landing and the OAuth consent screen. A behavioural
 * flow for them would assert that a table has rows, which is a green that means
 * nothing - the routes smoke spec already proves they render without crashing,
 * and that is the whole of what they promise. Keeping them in the uncovered
 * count made "23 of 38" read like a nearly-finished suite when six of those 23
 * were never going to be written.
 *
 * A route leaves this list the moment it grows behaviour worth asserting, and
 * the check below fails if one of these stops existing.
 */
const SMOKE_ONLY = new Set([
  "/admin",
  "/admin/analytics",
  "/admin/audit",
  "/admin/export",
  "/admin/health",
  "/admin/content/raw",
]);

const missing = ROUTES.filter((route) => !coverCount.has(route) && !SMOKE_ONLY.has(route));
const staleSmokeOnly = [...SMOKE_ONLY].filter((route) => !ROUTES.includes(route));
const unknown = [...coverCount.keys()].filter((route) => !ROUTES.includes(route));
const smokeOnly = missing.filter((route) => smokeCount.has(route));

const width = Math.max(...ROUTES.map((r) => r.length), 12);
for (const route of ROUTES) {
  const entry = coverCount.get(route);
  const label = entry ? `${String(entry.flows).padStart(2)} flow(s)` : "  UNCOVERED";
  const deep = entry ? [...entry.specs].join(", ") : smokeCount.has(route) ? "renders only (does not count)" : "";
  console.log(`${route.padEnd(width)}  ${label}  ${deep}`);
}

console.log(
  `\n${ROUTES.length} routes, ${ROUTES.length - missing.length} covered by an asserting flow, ${smokeOnly.length} render-only` +
    (SMOKE_ONLY.size ? `, ${SMOKE_ONLY.size} smoke-only by decision` : "") +
    (DYNAMIC_ROUTE_COUNT ? `, ${DYNAMIC_ROUTE_COUNT} dynamic segment(s) need params and are out of scope` : ""),
);

if (unknown.length) {
  console.log(`\nThese covers name routes that do not exist: ${unknown.join(", ")}`);
}

/**
 * The ratchet.
 *
 * A baseline file lists the routes that are uncovered today. The guard then
 * fails on anything that moves:
 *   - an uncovered route that is not in the baseline: a new screen arrived
 *     without a flow;
 *   - a baseline route that is now covered but still listed: the list has
 *     rotted, and a stale entry would hide the next regression;
 *   - a baseline route that is no longer in the app: the entry is dead.
 * So the job is green from day one and can only get stricter, and every new
 * screen has to arrive with a flow or an entry someone wrote on purpose.
 */
const baseline = (() => {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  } catch {
    return { uncovered: [] };
  }
})();
const known = new Set(baseline.uncovered || []);

if (writeBaseline) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ uncovered: missing.sort() }, null, 2)}\n`);
  console.log(`\nwrote ${missing.length} uncovered route(s) to the baseline`);
  process.exit(unknown.length ? 1 : 0);
}

const problems = [];
const newUncovered = missing.filter((route) => !known.has(route));
const nowCovered = [...known].filter((route) => !missing.includes(route) && ROUTES.includes(route));
const gone = [...known].filter((route) => !ROUTES.includes(route));

if (newUncovered.length) problems.push(`uncovered and not in the baseline (a screen arrived without a flow): ${newUncovered.join(", ")}`);
if (nowCovered.length) problems.push(`covered but still in the baseline (remove the entry): ${nowCovered.join(", ")}`);
if (gone.length) problems.push(`in the baseline but no longer a route (remove the entry): ${gone.join(", ")}`);
if (unknown.length) problems.push(`covers name routes that do not exist: ${unknown.join(", ")}`);
if (staleSmokeOnly.length) problems.push(`smoke-only routes that are no longer in the app (remove them): ${staleSmokeOnly.join(", ")}`);

if (problems.length) {
  for (const problem of problems) console.log(`\nFAIL  ${problem}`);
  console.log("\nRun `npm run test:ui:coverage -- --write-baseline` only when you mean to accept the new list.");
  process.exit(1);
}
console.log(`\nbaseline matches: ${known.size} route(s) still uncovered, no new ones.`);
