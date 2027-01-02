#!/usr/bin/env node
// Print the shape of the exported bundle: total JS, the heaviest chunks, the
// first-load JS of every route, and where the PDF export engine ends up.
//
// Reporting only, on purpose. Nothing here fails the build; the gates that do
// are audit-bundle-budget (per-route first-load budget, same measurement via
// scripts/lib/first-load.mjs), verify-heavy-libs and audit-lazy-pdf. The point
// is to put numbers in the CI log so a performance change can be argued with
// measurements instead of guesses, and so a regression shows up as a bigger
// number in a diff rather than as a surprise in production.
//
// Runs after `npm run build`, reading out/_next/static/chunks. Wired as
// `npm run report:chunks`.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { measureFirstLoad } from "./lib/first-load.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Same marker the heavy-lib audit uses for jsPDF-adjacent code: the export
// engine is the only thing in this app that ships a font shaper and a PDF
// writer, so its chunk is the one to watch.
const ENGINE_MARKERS = [/getFontList/, /addFontToVFS/, /jsPDF/];

const TOP_CHUNKS = 12;
const kb = (bytes) => (bytes / 1024).toFixed(1);

let measured;
try {
  measured = measureFirstLoad(ROOT);
} catch (error) {
  console.error(`report-chunks: ${error.message}`);
  process.exit(1);
}
const { outDir, chunkFiles, sizes, routes, totalRaw, totalGzip } = measured;
const rel = (file) => path.relative(outDir, file).split(path.sep).join("/");

console.log(`\nreport-chunks: ${chunkFiles.length} chunks, ${kb(totalRaw)} kB raw, ${kb(totalGzip)} kB gzip\n`);

const heaviest = [...sizes.entries()].sort((a, b) => b[1].raw - a[1].raw).slice(0, TOP_CHUNKS);
console.log(`heaviest chunks (top ${heaviest.length} of ${chunkFiles.length}):`);
for (const [name, size] of heaviest) {
  console.log(`  ${kb(size.raw).padStart(8)} kB  ${kb(size.gzip).padStart(7)} kB gz  ${name}`);
}

// Where the PDF engine lands. A chunk carrying it must never be in a route's
// first-load set: that is the invariant audit-lazy-pdf guards in source, and
// this is the same question asked of the actual build output.
const engineChunks = new Set();
for (const file of chunkFiles) {
  const text = fs.readFileSync(file, "utf8");
  if (ENGINE_MARKERS.some((marker) => marker.test(text))) engineChunks.add(rel(file));
}

const routeRows = routes.map((row) => ({
  ...row,
  engine: [...row.chunks].some((key) => engineChunks.has(key)),
}));
console.log(`\nfirst-load JS per route (${routeRows.length} routes, heaviest first):`);
for (const row of routeRows) {
  const flag = row.engine ? "  <-- export engine in first load" : "";
  console.log(`  ${kb(row.raw).padStart(8)} kB  ${kb(row.gzip).padStart(7)} kB gz  ${row.route}${flag}`);
}

const leaked = routeRows.filter((row) => row.engine);
console.log(`\nexport engine: ${engineChunks.size} chunk(s) ${[...engineChunks].join(", ") || "none found"}`);
if (leaked.length > 0) {
  console.log(`WARNING: the export engine is in the first-load JS of ${leaked.length} route(s): ${leaked.map((r) => r.route).join(", ")}`);
} else {
  console.log("export engine is not in any route's first-load JS.");
}
