/**
 * First-load JS measurement over a finished static export, shared by
 * report-chunks (prints the numbers) and audit-bundle-budget (fails on
 * them). One measurement, two readers: a report and a gate that count
 * differently would argue with each other in the same CI log.
 *
 * A route's first-load set is the local .js its exported HTML references
 * from <script src> tags and from <link rel="preload"/"modulepreload">
 * tags (a preloaded chunk is downloaded on first load whether or not a
 * script tag also names it; `prefetch` is idle-time and does not count),
 * minus `noModule` scripts: those are only fetched by browsers without
 * ES module support, and counting them inflated every route by Next's
 * legacy polyfill bundle, which a modern browser never downloads.
 * Attribute quoting (double, single or unquoted) and a query string or
 * fragment on the URL must not hide a reference: all three are shapes a
 * bundler or a cache-busting config can legitimately emit, and a gate
 * blind to them would report a route lighter than the browser finds it.
 * Sizes are raw bytes and gzip bytes at level 9, the same numbers
 * report-chunks has always printed.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

// Attributes of one tag, lower-cased by name. Boolean attributes
// (`noModule`) map to "" — presence is the signal. Values may be
// double-quoted, single-quoted or unquoted; all are valid HTML a
// minifier may choose between.
function attributes(tag) {
  const attrs = new Map();
  const pattern = /([a-zA-Z][^\s=/>]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  // Skip the tag name itself.
  const body = tag.replace(/^<\s*[a-zA-Z][^\s/>]*/, "");
  for (const match of body.matchAll(pattern)) {
    attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

// The .js references a browser fetches for first load from one page:
// script srcs (minus noModule) and preload/modulepreload hrefs. A
// query string or fragment is part of the URL, not the file, so it is
// stripped here rather than making the reference unmatchable.
function firstLoadRefs(html) {
  const refs = [];
  for (const match of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if (match[1].toLowerCase() === "script") {
      if (attrs.has("nomodule")) continue;
      const src = attrs.get("src");
      if (src) refs.push(src);
    } else {
      const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
      if (!rel.includes("preload") && !rel.includes("modulepreload")) continue;
      const href = attrs.get("href");
      if (href) refs.push(href);
    }
  }
  return refs
    .map((ref) => ref.split(/[?#]/)[0].replace(/\/$/, ""))
    .filter((ref) => ref.toLowerCase().endsWith(".js"));
}

// A reference as a key into the chunk-size map, or null when it is not
// a local chunk: absolute URLs and protocol-relative references are
// another origin's bytes, however their path ends.
function chunkKey(ref) {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) || ref.startsWith("//")) return null;
  let clean = ref;
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // A malformed escape is left as written; it simply will not match.
  }
  clean = clean.replace(/^(\.\.?\/)+/, "").replace(/^\//, "");
  const nextAt = clean.indexOf("_next/");
  if (nextAt > 0) clean = clean.slice(nextAt);
  return clean.startsWith("_next/") ? clean : `_next/${clean}`;
}

function walk(dir, ext, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, ext, acc);
    else if (entry.isFile() && entry.name.endsWith(ext)) acc.push(full);
  }
  return acc;
}

/**
 * Measure `out/` under `root`. Throws an Error whose message names the
 * missing piece, so each caller can prefix it with its own name.
 *
 * Returns chunk sizes keyed by path relative to out/ (posix separators),
 * totals, and one row per route: { route, raw, gzip, chunks } where
 * chunks is the Set of size keys in that route's first-load set.
 */
export function measureFirstLoad(root) {
  const outDir = path.join(root, "out");
  const chunkDir = path.join(outDir, "_next", "static", "chunks");
  const rel = (file) => path.relative(outDir, file).split(path.sep).join("/");

  if (!fs.existsSync(chunkDir)) {
    throw new Error("no out/_next/static/chunks — run `npm run build` first.");
  }
  const chunkFiles = walk(chunkDir, ".js");
  if (chunkFiles.length === 0) {
    throw new Error("no .js files under out/_next/static/chunks.");
  }

  const sizes = new Map();
  for (const file of chunkFiles) {
    sizes.set(rel(file), {
      raw: fs.statSync(file).size,
      gzip: zlib.gzipSync(fs.readFileSync(file), { level: 9 }).length,
    });
  }

  // trailingSlash exports a route as <route>/index.html; the route a
  // student visits is /<route>, so the budget file and the report name
  // that, not the file. If both shapes ever exist for one route, the
  // heavier row wins: the gate must judge the worst page served there.
  const byRoute = new Map();
  for (const file of walk(outDir, ".html")) {
    const html = fs.readFileSync(file, "utf8");
    const local = new Set();
    for (const ref of firstLoadRefs(html)) {
      const key = chunkKey(ref);
      if (key && sizes.has(key)) local.add(key);
    }
    if (local.size === 0) continue;
    let raw = 0;
    let gzip = 0;
    for (const key of local) {
      raw += sizes.get(key).raw;
      gzip += sizes.get(key).gzip;
    }
    const page = rel(file).replace(/\.html$/, "").replace(/(^|\/)index$/, "");
    const route = page === "" ? "/" : `/${page}`;
    const previous = byRoute.get(route);
    if (!previous || gzip > previous.gzip) {
      byRoute.set(route, { route, raw, gzip, chunks: local });
    }
  }

  const routes = [...byRoute.values()].sort((a, b) => b.raw - a.raw);
  return {
    outDir,
    chunkFiles,
    sizes,
    routes,
    totalRaw: [...sizes.values()].reduce((sum, s) => sum + s.raw, 0),
    totalGzip: [...sizes.values()].reduce((sum, s) => sum + s.gzip, 0),
  };
}
