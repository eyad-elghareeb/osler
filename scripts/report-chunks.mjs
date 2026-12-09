#!/usr/bin/env node
// Print the shape of the exported bundle: total JS, the heaviest chunks, the
// first-load JS of every route, and where the PDF export engine ends up.
//
// Reporting only, on purpose. Nothing here fails the build; the gates that do
// (verify-heavy-libs, audit-lazy-pdf) stay where they are. The point is to put
// numbers in the CI log so a performance change can be argued with measurements
// instead of guesses, and so a regression shows up as a bigger number in a diff
// rather than as a surprise in production.
//
// Runs after `npm run build`, reading out/_next/static/chunks. Wired as
// `npm run report:chunks`.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "out");
const CHUNK_DIR = path.join(OUT_DIR, "_next", "static", "chunks");

// Same marker the heavy-lib audit uses for jsPDF-adjacent code: the export
// engine is the only thing in this app that ships a font shaper and a PDF
// writer, so its chunk is the one to watch.
const ENGINE_MARKERS = [/getFontList/, /addFontToVFS/, /jsPDF/];

const TOP_CHUNKS = 12;

function walk(dir, ext, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, ext, acc);
    else if (entry.isFile() && entry.name.endsWith(ext)) acc.push(full);
  }
  return acc;
}

const kb = (bytes) => (bytes / 1024).toFixed(1);
const gzipSize = (file) => zlib.gzipSync(fs.readFileSync(file), { level: 9 }).length;
const rel = (file) => path.relative(OUT_DIR, file).split(path.sep).join("/");

if (!fs.existsSync(CHUNK_DIR)) {
  console.error("report-chunks: no out/_next/static/chunks — run `npm run build` first.");
  process.exit(1);
}

const chunkFiles = walk(CHUNK_DIR, ".js");
if (chunkFiles.length === 0) {
  console.error("report-chunks: no .js files under out/_next/static/chunks.");
  process.exit(1);
}

const sizes = new Map();
for (const file of chunkFiles) {
  sizes.set(rel(file), { raw: fs.statSync(file).size, gzip: gzipSize(file) });
}

const totalRaw = [...sizes.values()].reduce((sum, s) => sum + s.raw, 0);
const totalGzip = [...sizes.values()].reduce((sum, s) => sum + s.gzip, 0);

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

// First-load JS per route, from the script tags the export emitted.
const htmlFiles = walk(OUT_DIR, ".html");
const routeRows = [];
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, "utf8");
  // `noModule` scripts are only fetched by browsers without ES module support.
  // Counting them inflated every route by Next's 110 kB legacy polyfill bundle,
  // which a modern browser never downloads.
  const refs = [...html.matchAll(/<script[^>]*src="([^"]+\.js)"[^>]*>/g)]
    .filter((m) => !/\bnomodule\b/i.test(m[0]))
    .map((m) => m[1]);
  const local = new Set();
  for (const ref of refs) {
    const clean = ref.replace(/^\.?\//, "").split("?")[0];
    const key = clean.startsWith("_next/") ? clean : `_next/${clean.replace(/^_next\//, "")}`;
    if (sizes.has(key)) local.add(key);
  }
  if (local.size === 0) continue;
  let raw = 0;
  let gzip = 0;
  for (const key of local) {
    raw += sizes.get(key).raw;
    gzip += sizes.get(key).gzip;
  }
  const route = rel(file) === "index.html" ? "/" : `/${rel(file).replace(/\.html$/, "")}`;
  routeRows.push({ route, raw, gzip, engine: [...local].some((key) => engineChunks.has(key)) });
}

routeRows.sort((a, b) => b.raw - a.raw);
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
