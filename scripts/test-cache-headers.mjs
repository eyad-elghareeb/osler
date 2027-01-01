#!/usr/bin/env node
/**
 * Cache policy: `npm run test:cache-headers`.
 *
 * `public/_headers` is easy to get silently wrong: Cloudflare Pages applies
 * EVERY matching block in file order and joins a header set twice with a
 * comma, so a broad `/*` Cache-Control plus a specific one ships
 * `max-age=0, …, max-age=31536000, immutable` — and which directive a cache
 * honours is then its own business. The only override is detach-then-set
 * (`! Cache-Control` in a later block). This test simulates that order
 * against the real file and asserts the effective Cache-Control a browser
 * receives per path class, so a future block that forgets the detach fails
 * here instead of on a student's phone after a deploy.
 *
 * It also pins the three code-side halves of the same policy: the SW
 * background revalidation fetches with `cache: "no-cache"`, its shell list
 * mirrors precache's route list (including /pdfs/), the precache core list
 * no longer warms the stripped `/osler.config.json`, and the idle warm-ups
 * are gated on Data Saver.
 */
const CLAIM =
  "source: public/_headers as written, with its blocks merged in file order by this script's own simulation, plus the cache-policy strings in src/sw.ts, src/lib/osler/precache.ts, src/lib/osler/cloud.ts, src/lib/osler/content-edits.ts, src/components/osler/app-shell.tsx and src/components/osler/lazy-tools.tsx as written";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");

const failures = [];
const check = (pass, label, detail = "") => {
  if (!pass) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

// --- simulate Pages _headers: file order, join on repeat, `!` detaches ---
function parseBlocks(text) {
  const blocks = [];
  let current = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = { pattern: trimmed, headers: [] };
      blocks.push(current);
      continue;
    }
    if (!current) continue;
    if (trimmed.startsWith("! ")) {
      current.headers.push({ detach: trimmed.slice(2).trim().toLowerCase() });
      continue;
    }
    const idx = trimmed.indexOf(":");
    if (idx > 0) {
      current.headers.push({
        name: trimmed.slice(0, idx).trim().toLowerCase(),
        value: trimmed.slice(idx + 1).trim(),
      });
    }
  }
  return blocks;
}

function patternMatches(pattern, pathname) {
  // One greedy splat, plus :placeholder segments that stop at a slash —
  // the subset of the Pages grammar this file uses.
  const source = pattern
    .split(/(\*|:[A-Za-z]\w*)/g)
    .map((part) => {
      if (part === "*") return ".*";
      if (part.startsWith(":")) return "[^/]+";
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`).test(pathname);
}

const blocks = parseBlocks(read("public/_headers"));
check(blocks.length <= 100, "the file stays within the Pages 100-rule limit", `${blocks.length} rules`);

function effectiveHeaders(pathname) {
  const out = new Map();
  for (const block of blocks) {
    if (!patternMatches(block.pattern, pathname)) continue;
    for (const header of block.headers) {
      if (header.detach) out.delete(header.detach);
      else if (out.has(header.name)) out.set(header.name, `${out.get(header.name)}, ${header.value}`);
      else out.set(header.name, header.value);
    }
  }
  return out;
}

const REVALIDATE = "public, max-age=0, must-revalidate";
const UNHASHED = "public, max-age=86400, stale-while-revalidate=604800";
const expectations = [
  // HTML shells and RSC payloads: explicit revalidation, never heuristic.
  ["/", REVALIDATE],
  ["/learn/", REVALIDATE],
  ["/learn/index.html", REVALIDATE],
  ["/learn/index.txt", REVALIDATE],
  ["/qbank/__next.abc123/qbank.txt", REVALIDATE],
  ["/admin/dashboard/", REVALIDATE],
  ["/mermaid-frame.html", REVALIDATE],
  // Hashed chunks stay immutable for a year.
  ["/_next/static/chunks/app-abc123.js", "public, max-age=31536000, immutable"],
  // Unhashed fonts/assets/vendor: a day fresh, a week of SWR.
  ["/fonts/cairo/cairo.woff2", UNHASHED],
  ["/assets/icons/icon-192.png", UNHASHED],
  // Calculator cores/artwork carry versioned (content-hashed) names,
  // so they are immutable despite living under /assets/.
  ["/assets/calculator/fx991es-cleanroom-0123456789ab.wasm", "public, max-age=31536000, immutable"],
  ["/assets/calculator/body-v3.svg", "public, max-age=31536000, immutable"],
  ["/vendor/mermaid.min.js", UNHASHED],
  // The pre-existing specific policies survive the broad default.
  ["/osler-content/qbank/manifest.json", "public, max-age=300, stale-while-revalidate=86400"],
  ["/osler-content/content-version.json", "no-cache, no-store, must-revalidate"],
  ["/offline.html", "public, max-age=300"],
  ["/manifest.webmanifest", "public, max-age=300"],
  ["/sw.js", "no-cache, no-store, must-revalidate"],
  ["/sw.js.map", "no-store"],
  ["/docs/guide.md", "no-store"],
];

for (const [pathname, expected] of expectations) {
  const actual = effectiveHeaders(pathname).get("cache-control");
  check(actual === expected, `${pathname} -> ${expected}`, actual === expected ? "" : `got ${actual}`);
  const maxAges = (actual ?? "").match(/max-age=/g) ?? [];
  check(maxAges.length <= 1, `${pathname} carries at most one max-age (no joined duplicate)`, actual ?? "none");
}

// --- security headers: one effective value, never a joined duplicate ------
// Cloudflare joins a header set by two matching blocks with a comma, so a
// narrower block that means to OVERRIDE a /* security header must detach
// first. The mermaid frame and /vendor/* blocks once set CSP /
// X-Frame-Options / Cross-Origin-Resource-Policy without detaching, which
// shipped "DENY, SAMEORIGIN" and the app+frame CSPs joined as one value.
{
  const frame = effectiveHeaders("/mermaid-frame.html");
  check(
    frame.get("x-frame-options") === "SAMEORIGIN",
    "/mermaid-frame.html -> X-Frame-Options SAMEORIGIN alone (detached, not joined)",
    frame.get("x-frame-options"),
  );
  check(
    (frame.get("content-security-policy") ?? "").startsWith("default-src 'none'") &&
      !(frame.get("content-security-policy") ?? "").includes("frame-ancestors 'none'"),
    "/mermaid-frame.html -> only the frame CSP (detached, not joined with the app CSP)",
    frame.get("content-security-policy"),
  );
  const vendor = effectiveHeaders("/vendor/mermaid.min.js");
  check(
    vendor.get("cross-origin-resource-policy") === "cross-origin",
    "/vendor/* -> Cross-Origin-Resource-Policy cross-origin alone (detached, not joined)",
    vendor.get("cross-origin-resource-policy"),
  );
  for (const pathname of ["/", "/learn/", "/mermaid-frame.html", "/vendor/mermaid.min.js", "/sw.js"]) {
    const effective = effectiveHeaders(pathname);
    for (const name of ["x-content-type-options", "x-frame-options", "cross-origin-opener-policy", "cross-origin-resource-policy", "strict-transport-security"]) {
      const value = effective.get(name) ?? "";
      check(value !== "" && !value.includes(","), `${pathname} carries a single ${name}`, value || "missing");
    }
  }
}

// --- the code-side halves --------------------------------------------------
const sw = read("src/sw.ts");
const precache = read("src/lib/osler/precache.ts");
const appShell = read("src/components/osler/app-shell.tsx");
const lazyTools = read("src/components/osler/lazy-tools.tsx");

function routeList(source, name) {
  const match = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\]`).exec(source);
  return match ? [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
}
const shellRoutes = routeList(sw, "APP_SHELL_ROUTES");
const precacheRoutes = routeList(precache, "APP_ROUTES");
check(shellRoutes.includes("/pdfs/"), "the SW shell list includes /pdfs/");
check(
  JSON.stringify(shellRoutes) === JSON.stringify(precacheRoutes),
  "the SW shell list mirrors the precache route list exactly",
  `sw=${shellRoutes.join(",")} precache=${precacheRoutes.join(",")}`,
);
check(
  /fetchWithTimeout\(req, NAV_TIMEOUT_MS, "no-cache"\)/.test(sw),
  "SW background revalidation fetches with cache: \"no-cache\"",
);

const coreAssets = routeList(precache, "CORE_STATIC_ASSETS");
check(
  coreAssets.length > 0 && !coreAssets.includes("/osler.config.json"),
  "the precache core list does not warm the stripped /osler.config.json",
  coreAssets.join(","),
);
check(
  appShell.includes("isDataSaverConnection()"),
  "the app-shell idle warm-up is gated on Data Saver / 2g",
);
check(
  lazyTools.includes("isDataSaverConnection()"),
  "warmLazySurfaces itself is gated on Data Saver / 2g",
);
check(
  precache.includes("isDataSaverConnection()"),
  "the precache chunk sweep uses the same Data Saver gate",
);
// A no-store answer (paid pack bytes, the reader-filtered manifest and
// announcements) must never enter a SW cache: Cache API put does not
// enforce no-store for a service worker, so every write path refuses it
// and every read path treats a stored copy as a miss. Pin the guard's
// presence on each path, because dropping one re-opens the leak silently.
check(
  sw.includes("function isNeverStore") && sw.includes('res.headers.get("x-osler-paid") === "1"'),
  "the SW recognises never-store answers (no-store / x-osler-paid)",
);
check(
  (sw.match(/isNeverStore\(/g) ?? []).length >= 10,
  "every SW cache write/read path consults the never-store guard",
  `occurrences=${(sw.match(/isNeverStore\(/g) ?? []).length}`,
);
const cloud = read("src/lib/osler/cloud.ts");
check(
  cloud.includes("healthInFlight") && cloud.includes("questionStatsInFlight"),
  "login health questions and peer-stats reads coalesce in flight",
);
const contentEdits = read("src/lib/osler/content-edits.ts");
check(
  contentEdits.includes('"If-None-Match": editFeedValidator.etag'),
  "the edit-event poll replays its validator for a bodyless 304",
);

if (failures.length) {
  console.error(`\ntest-cache-headers: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("\ntest-cache-headers: all assertions hold");
