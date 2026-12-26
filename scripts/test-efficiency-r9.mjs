/**
 * Efficiency round 9, client half: write aggregation cadences and the
 * search answer cache.
 *
 * Measured before: a sync push writes 5 D1 rows per changed kind
 * (21 for qbank+sessions+tracker) and ran at most every 20s while
 * studying; exam autosave pushed changed answers every 20s (a
 * 200-student two-hour hall ≈ 72,000 row writes); every debounced
 * search keystroke — including backspacing back to a query just
 * asked — was a fresh Worker request. The cadences below aggregate
 * to 45s with freshness bypasses (realtime poke, tab-hide flush,
 * exam deadline approach), and repeat searches answer from a
 * one-minute cache.
 *
 * Run: npm run test:efficiency-r9
 */
const CLAIM = "runs: the real exam-autosave-cadence, sync-schedule and search-cache modules over cadence, bypass and eviction cases, and reads cloud.ts, the exam runner and search-remote.ts for the wiring";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".efficiency-r9-build";

await esbuild.build({
  entryPoints: [
    "src/lib/osler/exam-autosave-cadence.ts",
    "src/lib/osler/sync-schedule.ts",
    "src/lib/osler/search-cache.ts",
  ],
  bundle: true,
  format: "cjs",
  platform: "node",
  outdir: BUILD_DIR,
  logLevel: "silent",
});
const { examPushIntervalMs } = require(path.resolve(BUILD_DIR, "exam-autosave-cadence.js"));
const { syncDelayMs, SYNC_MIN_INTERVAL_MS } = require(path.resolve(BUILD_DIR, "sync-schedule.js"));
const { SearchCache } = require(path.resolve(BUILD_DIR, "search-cache.js"));
fs.rmSync(BUILD_DIR, { recursive: true, force: true });

let failures = 0;
function check(name, actual, expected) {
  if (actual === expected) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}: expected ${expected}, got ${actual}`);
  }
}

console.log(`  ${CLAIM}`);
console.log("exam autosave cadence");
const now = 1_000_000;
check("steady state aggregates to 45s", examPushIntervalMs(now + 3_600_000, now), 45_000);
check("unknown deadline aggregates", examPushIntervalMs(undefined, now), 45_000);
check("last two minutes tighten to 15s", examPushIntervalMs(now + 119_000, now), 15_000);
check("past deadline stays tight", examPushIntervalMs(now - 1_000, now), 15_000);

console.log("sync schedule");
check("minimum interval is 45s", SYNC_MIN_INTERVAL_MS, 45_000);
check("fresh cycle waits the remainder", syncDelayMs({ now: 10_000, lastSyncAt: 0 }), 35_000);
check("interval elapsed runs now", syncDelayMs({ now: 45_000, lastSyncAt: 0 }), 0);
check("realtime poke pulls at once", syncDelayMs({ now: 10_000, lastSyncAt: 0, pokeKinds: ["qbank"] }), 0);
check("tab-hide flush pushes at once", syncDelayMs({ now: 10_000, lastSyncAt: 0, flush: true }), 0);
check("empty poke list does not bypass", syncDelayMs({ now: 10_000, lastSyncAt: 0, pokeKinds: [] }), 35_000);
check("settings-only dirt waits five minutes", syncDelayMs({ now: 60_000, lastSyncAt: 0, dirtyKinds: ["settings"] }), 240_000);
check("settings plus study dirt uses the normal interval", syncDelayMs({ now: 60_000, lastSyncAt: 0, dirtyKinds: ["settings", "qbank"] }), 0);

console.log("search cache");
const cache = new SearchCache(60_000, 3);
cache.set("potassium", "A", 0);
check("repeat query hits", cache.get("potassium", 30_000), "A");
check("expired entry misses", cache.get("potassium", 60_000), undefined);
cache.set("a", 1, 0);
cache.set("b", 2, 0);
cache.set("c", 3, 0);
check("a hit refreshes recency", cache.get("a", 1_000), 1);
cache.set("d", 4, 2_000);
check("oldest evicted past the bound", cache.get("b", 3_000), undefined);
check("recent entries kept", cache.get("a", 3_000), 1);

console.log("wiring");
const cloud = fs.readFileSync("src/lib/osler/cloud.ts", "utf8");
check("cloud sync uses the schedule decision", cloud.includes("syncDelayMs("), true);
check("tab-hide flush is wired", cloud.includes("{ flush: true }"), true);
const studio = fs.readFileSync("src/components/osler/qbank-studio/index.tsx", "utf8");
check("exam runner uses the cadence", studio.includes("examPushIntervalMs("), true);
const remote = fs.readFileSync("src/lib/osler/search-remote.ts", "utf8");
check("remote search caches answers", remote.includes("searchCache.get("), true);
check("cache key carries the credential", remote.includes("contentRequestHeaders()"), true);

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("efficiency-r9 client checks passed");
