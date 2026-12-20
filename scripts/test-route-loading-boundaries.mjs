#!/usr/bin/env node
/**
 * Every student route paints a structure while its chunk loads.
 *
 * The App Router commits a navigation (shell and URL) before the route
 * segment's chunk resolves. Without a `loading.tsx` in the segment, that
 * interim paints NOTHING - a blank area under the app shell that reads as a
 * broken page, which is what videos/loading.tsx was written for and what seven
 * other routes still did.
 *
 * This checks coverage, not timing: that every route directory with a page has
 * a loading boundary, and that the boundary renders a real skeleton rather than
 * an empty wrapper. Whether the skeleton makes a route feel faster is a
 * question for a throttled navigation in the UI suite; this is the part that
 * can be checked in a second and cannot be forgotten when route eight lands.
 */
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APP = join(ROOT, "src", "app", "(app)");

/** Routes that legitimately have no boundary of their own. */
const EXEMPT = new Set([
  // The root page is the shell's own entry: it paints the dashboard synchronously.
  "page.tsx",
]);

const failures = [];
const routes = readdirSync(APP, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .filter((name) => existsSync(join(APP, name, "page.tsx")));

for (const route of routes) {
  const loading = join(APP, route, "loading.tsx");
  if (!existsSync(loading)) {
    failures.push(`src/app/(app)/${route}: has a page and no loading.tsx, so a slow chunk paints a blank page under the shell`);
    continue;
  }
  const src = readFileSync(loading, "utf8");
  if (!/from "@\/components\/osler\/ui-primitives"/.test(src) && !/animate-pulse/.test(src)) {
    failures.push(`src/app/(app)/${route}/loading.tsx: renders no skeleton primitive or pulse placeholder, so it is a boundary around nothing`);
  }
  if (!/aria-busy|HubSkeleton|SkeletonCard|SkeletonText|LoadingState/.test(src)) {
    failures.push(`src/app/(app)/${route}/loading.tsx: nothing marks the interim as loading`);
  }
}

if (failures.length) {
  console.error("test:route-loading-boundaries - FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test:route-loading-boundaries - ${routes.length} student routes paint a structure while they load`);
