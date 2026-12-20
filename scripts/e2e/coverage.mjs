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
 * It also names the routes that only the structural `routes` flow covers, so
 * the gap between "it renders" and "it works" is visible instead of assumed.
 */
import { specs } from "./specs/index.mjs";
import { DYNAMIC_ROUTE_COUNT, ROUTES } from "./lib/routes.mjs";

const coverCount = new Map();
for (const spec of specs) {
  for (const flow of spec.flows) {
    for (const route of flow.covers || []) {
      const entry = coverCount.get(route) || { flows: 0, deep: 0, specs: new Set() };
      entry.flows += 1;
      entry.specs.add(spec.name);
      if (spec.name !== "routes") entry.deep += 1;
      coverCount.set(route, entry);
    }
  }
}

const missing = ROUTES.filter((route) => !coverCount.has(route));
const unknown = [...coverCount.keys()].filter((route) => !ROUTES.includes(route));
const smokeOnly = ROUTES.filter((route) => coverCount.has(route) && coverCount.get(route).deep === 0);

const width = Math.max(...ROUTES.map((r) => r.length), 12);
for (const route of ROUTES) {
  const entry = coverCount.get(route);
  const label = entry ? `${String(entry.flows).padStart(2)} flow(s)` : "  UNCOVERED";
  const deep = entry ? (entry.deep ? `deep: ${[...entry.specs].filter((s) => s !== "routes").join(", ")}` : "smoke only") : "";
  console.log(`${route.padEnd(width)}  ${label}  ${deep}`);
}

console.log(
  `\n${ROUTES.length} routes, ${ROUTES.length - missing.length} covered, ${smokeOnly.length} smoke-only` +
    (DYNAMIC_ROUTE_COUNT ? `, ${DYNAMIC_ROUTE_COUNT} dynamic segment(s) need params and are out of scope` : ""),
);

if (unknown.length) {
  console.log(`\nThese covers name routes that do not exist: ${unknown.join(", ")}`);
}
if (missing.length) {
  console.log(`\nNo flow covers: ${missing.join(", ")}`);
}
if (missing.length || unknown.length) process.exit(1);
