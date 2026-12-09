#!/usr/bin/env node
/**
 * Every route page must render <RouteReady />.
 *
 * `src/app/layout.tsx` arms a pre-hydration boot gate (BOOT_GATE_SCRIPT). Ten
 * seconds after load, unless `window.__OSLER_ROUTE_READY__ === true`, it takes
 * over the entire page with a "Still loading… / Reload" takeover.
 *
 * The ONLY thing that sets that flag is <RouteReady />'s mount effect, and it has
 * to be rendered by the page itself, not by the shared layout: the layout's
 * bundle hydrates independently, so a layout-level RouteReady would report ready
 * while the route's own chunk had failed — precisely the empty screen the gate
 * exists to explain.
 *
 * Measured 2026-10-01: ZERO of the 13 admin pages rendered it. Every admin route
 * that took more than ten seconds blanked permanently, with the admin app
 * loaded and interactive behind the takeover. That is why it read as "random":
 * a warm route chunk cleared ten seconds, a cold one did not.
 *
 * A new route that forgets this fails silently and intermittently, which is the
 * worst way for it to fail — so it is checked here instead.
 *
 * Usage: node scripts/check-route-ready.mjs [appDir]
 */
import fs from "node:fs";
import path from "node:path";

const APP_DIR = path.resolve(process.argv[2] ?? "src/app");

/** The import must be present too — a stray <RouteReady /> fails to compile. */
function importsRouteReady(source) {
  return /import\s*\{[^}]*\bRouteReady\b[^}]*\}\s*from\s*["'][^"']*route-ready["']/.test(source);
}

/** `<RouteReady` in JSX, ignoring the import line and comments. */
function rendersRouteReady(source) {
  return /<RouteReady\s*\/?>/.test(source);
}

function pageFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    // Route groups `(app)` never appear in the URL, so their directory name is
    // not part of the route path.
    if (entry.isDirectory()) out.push(...pageFiles(full));
    else if (entry.name === "page.tsx" || entry.name === "page.ts") out.push(full);
  }
  return out;
}

if (!fs.existsSync(APP_DIR)) {
  console.error(`No app directory at ${APP_DIR}`);
  process.exit(2);
}

const pages = pageFiles(APP_DIR).sort();
const missing = [];
const checked = [];

for (const file of pages) {
  const source = fs.readFileSync(file, "utf8");
  // Normalise separators and drop route-group segments BEFORE prefixing, so
  // `(app)\flashcards` becomes `/flashcards/` and not `/(app)/flashcards/`.
  const relPath = path
    .relative(APP_DIR, file)
    .replace(/[\\/](page\.tsx|page\.ts)$/, "")
    .replace(/\\/g, "/")
    .replace(/\([^/]+\)\//g, "")
    .replace(/^\/+|\/+$/g, "");
  const route = "/" + relPath + "/";
  checked.push({ route, file });
  if (!importsRouteReady(source) || !rendersRouteReady(source)) {
    missing.push({ route, file, import: importsRouteReady(source) });
  }
}

const rel = (f) => path.relative(process.cwd(), f);

if (missing.length) {
  console.error(`\n${missing.length} route page(s) never signal ready — each can blank on the boot gate:\n`);
  for (const m of missing) {
    console.error(`  ${m.route.padEnd(26)} ${rel(m.file)}${m.import ? "" : "  (import missing too)"}`);
  }
  console.error(`\nAdd <RouteReady /> as the first child of the page's returned tree.`);
  console.error(`It renders nothing; it only clears the gate once this page's chunk has mounted.\n`);
  process.exit(1);
}

console.log(`OK - all ${checked.length} route pages render <RouteReady />`);
for (const c of checked) console.log(`  ${c.route}`);
