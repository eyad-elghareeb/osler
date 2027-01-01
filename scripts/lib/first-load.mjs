/**
 * First-load JS measurement over a finished static export, shared by
 * report-chunks (prints the numbers) and audit-bundle-budget (fails on
 * them). One measurement, two readers: a report and a gate that count
 * differently would argue with each other in the same CI log.
 *
 * A route's first-load set is the local .js its exported HTML references
 * from <script src> tags, minus `noModule` scripts: those are only fetched
 * by browsers without ES module support, and counting them inflated every
 * route by Next's legacy polyfill bundle, which a modern browser never
 * downloads. Sizes are raw bytes and gzip bytes at level 9, the same
 * numbers report-chunks has always printed.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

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
