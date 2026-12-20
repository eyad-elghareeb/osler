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

const missing = ROUTES.filter((route) => !coverCount.has(route));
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
    (DYNAMIC_ROUTE_COUNT ? `, ${DYNAMIC_ROUTE_COUNT} dynamic segment(s) need params and are out of scope` : ""),
);

if (unknown.length) {
  console.log(`\nThese covers name routes that do not exist: ${unknown.join(", ")}`);
}
if (missing.length) {
  console.log(`\nNo flow covers: ${missing.join(", ")}`);
}
if (missing.length || unknown.length) process.exit(1);
