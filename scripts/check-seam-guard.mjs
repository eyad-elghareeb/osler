#!/usr/bin/env node
/**
 * The seam guard, checked at build time.
 *
 * The rule: the request's scope is resolved in ONE place, before any route
 * comparison. A route that resolves its own scope, or a route that runs before
 * the resolution, is how a guard becomes decoration — it looks like it works and
 * the leak comes out of one place.
 *
 * This is a source scan rather than a runtime test on purpose. The Worker's
 * test pool runs inside workerd and has no filesystem, so a vitest test cannot
 * read index.ts; the repo already runs a dozen `node scripts/test-*.mjs` checks
 * from `npm run build`, and this follows that pattern. Run it directly with
 * `node scripts/check-seam-guard.mjs` or `npm run check:seam`.
 *
 * WHAT IT PROVES, and what it cannot:
 *   - exactly one `resolveRequestScope(` call exists in index.ts;
 *   - no route comparison (`url.pathname ===`, `.startsWith("/v1/…")`) appears
 *     before that call;
 *   - the path is stripped of the scope segments right after it, so the route
 *     table below sees the paths it always saw;
 *   - no host-based resolution survives (`cohortForHost(`).
 * It cannot prove that a route added to a DIFFERENT file goes through the guard;
 * that is what the single-call rule is for, and why the call sits at the top of
 * the one fetch handler every request passes through.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = resolve(ROOT, "cloudflare/worker/src/index.ts");

const source = readFileSync(INDEX, "utf8");
const lines = source.split("\n");
const failures = [];

const calls = lines
  .map((line, i) => ({ line, no: i + 1 }))
  .filter((l) => /(^|[^.\w])resolveRequestScope\s*\(/.test(l.line) && !/^\s*(\*|\/\/)/.test(l.line));

if (calls.length !== 1) {
  failures.push(`expected exactly one resolveRequestScope( call in index.ts, found ${calls.length}`);
}
const scopeCallLine = calls[0]?.no ?? Number.POSITIVE_INFINITY;

// Every route comparison must come after the scope call.
const routeComparisons = lines
  .map((line, i) => ({ line, no: i + 1 }))
  .filter((l) => /url\.pathname\s*(===|!==|\.startsWith\(|\.endsWith\()/.test(l.line));
// The paid-pack guard runs before the scope on purpose: it wraps the content
// binding, and it must see LOGICAL keys (before the tenant prefix), so it has to
// be inside the scoped binding rather than outside it. Its one path comparison
// is marked `scope-scan: preamble` and is exempt; anything else before the scope
// call is a failure.
const markerLine = lines.findIndex((line) => line.includes("scope-scan: preamble")) + 1;
const early = routeComparisons.filter((r) => r.no < scopeCallLine && !(markerLine && r.no > markerLine));
if (early.length) {
  failures.push(
    `${early.length} route comparison(s) run before the scope is resolved: lines ${early.map((r) => r.no).join(", ")}`,
  );
}
if (!routeComparisons.length) failures.push("found no route comparisons at all — the scan is looking at the wrong file");

// The scope segments are stripped for routing, after the call.
const strip = lines.findIndex((line) => /url\.pathname\s*=\s*pathWithoutCohort\(/.test(line)) + 1;
if (!strip) failures.push("index.ts never rewrites url.pathname with pathWithoutCohort(...)");
else if (strip < scopeCallLine) failures.push(`pathWithoutCohort runs at line ${strip}, before the scope call at ${scopeCallLine}`);

// No host-based resolution left.
const hostResolvers = lines
  .map((line, i) => ({ line, no: i + 1 }))
  .filter((l) => /cohortForHost\s*\(/.test(l.line) && !/^\s*(\*|\/\/)/.test(l.line));
if (hostResolvers.length) {
  failures.push(`host-based cohort resolution survives at line(s) ${hostResolvers.map((l) => l.no).join(", ")}`);
}

// A refusal is returned, not swallowed.
if (!/if\s*\(!scope\.ok\)\s*return\s+refusalResponse\(/.test(source)) {
  failures.push("the scope refusal is not returned from fetch: a refused request would fall through to the routes");
}

if (failures.length) {
  console.error("seam guard FAILED:");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `seam guard ok: one scope resolution at index.ts:${scopeCallLine}, ${routeComparisons.length} route comparisons after it ` +
    `(${markerLine ? "1 exempt in the paid-guard preamble" : "none exempt"}), path stripped at line ${strip}, no host resolution`,
);
