#!/usr/bin/env node
/**
 * Heavy-library dynamic-import audit.
 *
 * Confirms that the genuinely heavy client libraries (recharts, plyr,
 * epubjs, peerjs) survive Next's bundling as ON-DEMAND chunks and never
 * leak into the first-load static script set of any page.
 *
 * How it works — no source crawling, only built output:
 *   1. Every `*.html` in `out/` is a rendered page; collect the chunk URLs
 *      its <script> tags reference. Those are the chunks a browser fetches
 *      on first paint of that page (SRC and HREF attributes both count).
 *   2. Scan every built `.js` chunk for a per-library runtime marker
 *      (a string the minifier cannot strip — a CSS class name, a storage
 *      key, a version banner).
 *   3. A chunk that carries a marker's code AND is referenced by any
 *      page's first-load script set = a static leak -> exit 1.
 *   4. A library with NO marker hits at all is also a fail: it means the
 *      marker regex rotted (the lib changed and the audit is blind),
 *      unless the library was legitimately unbundled from the app.
 *
 * Run AFTER `npm run build`. Exit codes: 0 clean, 1 leak or blind marker.
 */
import fs from "node:fs";
import path from "node:path";

const OUT_DIR = new URL("../out/", import.meta.url);

/** Runtime markers each minified library is guaranteed to carry. */
const LIBS = [
  // recharts v3 minifies away its display name but keeps its CSS classes.
  // Require TWO distinctive tokens so authored text containing "recharts-"
  // cannot make the audit report a false leak.
  { name: "recharts", markers: [/recharts-surface/, /recharts-tooltip-wrapper/] },
  { name: "plyr", marker: /plyr__/ },
  // epubjs embellishes its banner on some minifications; both probes lead.
  { name: "epubjs", marker: /epub\.js v|epubjs:/ },
  // peerjs's own branding strings ("Connecting to PeerJS…", the cloud
  // host) also live in app code — the TURN credential blob is lib-only.
  { name: "peerjs", marker: /turn:\S*turn\.peerjs\.com/ },
  // Excalidraw drawing editor: lazy behind the osler.excalidraw plugin
  // surface; students who never install it must never download it.
  { name: "excalidraw", markers: [/excalidraw__canvas/, /Excalifont/] },
];

function walk(dir, ext, accumulator = []) {
  if (!fs.existsSync(dir)) return accumulator;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, ext, accumulator);
    else if (entry.isFile() && entry.name.endsWith(ext)) accumulator.push(full);
  }
  return accumulator;
}

const outDir = decodeURIComponent(OUT_DIR.pathname).replace(/^\/([A-Za-z]:)/, "$1");
const htmlFiles = walk(outDir, ".html");
const jsFiles = walk(path.join(outDir, "_next", "static", "chunks"), ".js");

if (htmlFiles.length === 0) {
  console.error("verify-heavy-libs: no HTML files under out/ — run `npm run build` first.");
  process.exit(1);
}

/* ── 1. first-load chunk set per page ─────────────────────────────────── */
const firstLoadRefs = new Set();
for (const html of htmlFiles) {
  const source = fs.readFileSync(html, "utf8");
  const pattern = /(?:src|href)=["'][^"']*\/_next\/static\/([^"']+\.(?:js|css))["']/g;
  let match;
  while ((match = pattern.exec(source)) !== null) firstLoadRefs.add(path.basename(match[1]));
}

/* ── 2. marker scan + 3. leak detection ───────────────────────────────── */
const reports = [];
let failures = 0;
for (const { name, marker, markers } of LIBS) {
  const probes = markers ?? [marker];
  const hits = [];
  for (const js of jsFiles) {
    const chunk = path.basename(js);
    const source = fs.readFileSync(js, "utf8");
    if (probes.every((probe) => probe.test(source))) hits.push(chunk);
  }
  const leaking = hits.filter((h) => firstLoadRefs.has(h));
  const verdict = leaking.length ? "LEAK" : hits.length ? "OK" : "BLIND";
  if (leaking.length || hits.length === 0) failures += 1;
  reports.push({
    name,
    chunks: hits.length,
    leaking: leaking.length,
    verdict,
  });
}

/* ── 4. report ────────────────────────────────────────────────────────── */
for (const row of reports) {
  const tag = row.verdict === "OK" ? "✓" : "✕";
  console.log(
    `${tag} ${row.name.padEnd(10)} ${String(row.chunks).padStart(3)} chunk(s)` +
      (row.leaking ? `, ${row.leaking} leaking into first load` : "") +
      (row.verdict === "BLIND" ? " — marker found nowhere: audit is blind" : ""),
  );
}
console.log(
  `Scanned ${jsFiles.length} chunks across ${htmlFiles.length} pages; ` +
    `first-load script set: ${firstLoadRefs.size}.`,
);
process.exit(failures ? 1 : 0);
