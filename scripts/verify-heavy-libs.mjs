#!/usr/bin/env node
/**
 * Heavy-library dynamic-import audit.
 *
 * Confirms that the genuinely heavy client libraries (recharts, plyr,
 * epubjs, peerjs, the Milkdown editor, PDF.js, KaTeX, jsPDF and the
 * drawing editor) survive Next's bundling as ON-DEMAND chunks and never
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
  // Milkdown Crepe editor. Neither token alone is proof: authored code
  // queries ".ProseMirror[...]" and names the editor in class names, so
  // those strings legitimately sit in first-load chunks. The lib's own
  // DOM attribute paired with its package name only co-occur in the
  // editor chunk itself.
  { name: "milkdown", markers: [/data-milkdown/, /crepe/] },
  // PDF.js reader. Authored code sets GlobalWorkerOptions on the module
  // it dynamically imports, so that token alone appears outside the lib;
  // AnnotationLayer is lib-internal and the pair only co-occurs in the
  // reader chunk. The worker chunk is fetched by the reader on demand
  // and is not a first-load concern.
  { name: "pdfjs", markers: [/GlobalWorkerOptions/, /AnnotationLayer/] },
  // KaTeX. The word "katex" is authored text in first-load chunks (the
  // markdown pipeline names it); its rendered class names are not.
  { name: "katex", markers: [/katex-html/, /katex-mathml/] },
  // jsPDF export engine, behind the lazy barrel audit-lazy-pdf guards in
  // source. This is the same question asked of the build output, with
  // the same markers report-chunks watches for.
  { name: "jspdf", markers: [/getFontList/, /jsPDF/] },
  // Floating plugin widgets: lazy chunks mounted only for students
  // who installed each plugin. Callers that merely open a widget
  // import its widget-events module, so the markers pair a
  // widget-only layout class with a second token only the widget
  // (or its lazy page) carries.
  { name: "calc-widget", markers: [/inset-x-\[38%\]/, /container-type:inline-size/] },
  { name: "graph-widget", markers: [/inset-x-\[38%\]/, /webkit-touch-callout/] },
  { name: "timer-widget", markers: [/text-4xl font-semibold tabular-nums/, /osler-pomodoro-state-v1/] },
  // Deliberately absent: mermaid and html5-qrcode. Mermaid is not in the
  // chunks at all — it ships as a vendor script behind
  // public/mermaid-frame.html (scripts/copy-mermaid-vendor.mjs), and the
  // word "mermaid" appears in over a hundred chunks of authored content,
  // so a marker here would report leaks that are prose. html5-qrcode is
  // not a dependency; a marker for it could only ever report BLIND.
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
// Paths relative to _next/static/, not basenames: chunks live in
// subdirectories too, and two chunks sharing a basename in different
// folders would otherwise acquit or convict each other.
const staticDir = path.join(outDir, "_next", "static");
const firstLoadRefs = new Set();
for (const html of htmlFiles) {
  const source = fs.readFileSync(html, "utf8");
  // Double-quoted, single-quoted or unquoted, with or without a query
  // string or fragment: a cache-busted `chunk.js?v=1` is the same chunk
  // the browser fetches, and a pattern that captures the query as part
  // of the path would acquit it. Relative references (`_next/...`,
  // `./_next/...`, under a base path) name the same file too.
  const pattern = /(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const ref = (match[1] ?? match[2] ?? match[3]).split(/[?#]/)[0].replace(/\/$/, "");
    const at = ref.indexOf("_next/static/");
    if (at === -1) continue;
    const chunk = ref.slice(at + "_next/static/".length);
    if (/\.(?:js|css)$/i.test(chunk)) firstLoadRefs.add(chunk);
  }
}

/* ── 2. marker scan + 3. leak detection ───────────────────────────────── */
// Read each chunk once: the marker list grows, the export is tens of
// megabytes, and re-reading it per library made the audit slower every
// time a library was added to it.
const chunkSources = jsFiles.map((js) => ({
  chunk: path.relative(staticDir, js).split(path.sep).join("/"),
  source: fs.readFileSync(js, "utf8"),
}));
const reports = [];
let failures = 0;
for (const { name, marker, markers } of LIBS) {
  const probes = markers ?? [marker];
  const hits = chunkSources
    .filter(({ source }) => probes.every((probe) => probe.test(source)))
    .map(({ chunk }) => chunk);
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
