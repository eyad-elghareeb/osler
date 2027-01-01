#!/usr/bin/env node
/**
 * App-shell precaching: `npm run test:precache`.
 *
 * `precache.ts` decides what is available offline, and every failure shows up
 * as a blank page on a cold offline load rather than an error: a route shell
 * warmed without its chunks, a chunk list cut short by the per-route cap, or a
 * `PAGES_WARMED` sent before the worker acked (which let a timed fallback retire
 * the last populated cache generation).
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

// `precache.ts` reaches the content manifests through a RELATIVE dynamic
// import, which esbuild cannot alias, and that graph drags the whole content
// layer in. The source is copied into `out/` with only that import rewritten,
// so everything else stays the real module. `out/` is gitignored.
mkdirSync("out", { recursive: true });
writeFileSync("out/.stub-content-url.mjs",
  'export const manifestUrl = (folder) => `/osler-content/${folder}/manifest.json`;\n'
  + 'export const localManifestUrl = (folder) => `/osler-content/${folder}/manifest.local.json`;\n');
const original = readFileSync("src/lib/osler/precache.ts", "utf-8");
// Every sibling import becomes an `@/` import (the copy lives in `out/`, so a
// relative path would resolve against the wrong directory); the one import the
// test replaces is held out first.
const source = original
  .replace('await import("./content-url")', 'await import("__STUB_CONTENT_URL__")')
  .replace(/(from |import\()"\.\/([a-z0-9-]+)"/g, '$1"@/lib/osler/$2"')
  .replace('__STUB_CONTENT_URL__', './.stub-content-url.mjs');
if (source === original) throw new Error("the copy was not rewritten at all");
writeFileSync("out/.precache-src.ts", source);

runNpx([
  "esbuild", "out/.precache-src.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src", "--outfile=out/.precache.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  CORE_STATIC_ASSETS, isSitePrecached, onPrecacheComplete, startBackgroundPrecaching,
} = requireBundle("../out/.precache.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// --- the core list ---------------------------------------------------------
ok(Array.isArray(CORE_STATIC_ASSETS) && CORE_STATIC_ASSETS.length > 0, "there is a core asset list");
for (const asset of CORE_STATIC_ASSETS) {
  ok(asset.startsWith("/"), `${asset}: is an absolute path`);
  ok(existsSync(`public${asset}`), `${asset}: exists in public/`);
}
eq(new Set(CORE_STATIC_ASSETS).size, CORE_STATIC_ASSETS.length, "the core list has no duplicates");

// --- a fake browser --------------------------------------------------------
const posted = [];
const swListeners = new Map();
const controller = { postMessage: (message) => posted.push(message) };
const makeNavigator = (controllerValue, extra = {}) => ({
  serviceWorker: {
    controller: controllerValue,
    addEventListener: (type, fn) => { swListeners.set(fn, type); },
    removeEventListener: (type, fn) => { swListeners.delete(fn); },
  },
  ...extra,
});
const setNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
const fireSw = (type, data) => {
  for (const [fn, kind] of [...swListeners.entries()]) if (kind === type) fn({ data });
};

let fetched = [];
let htmlFor = (route) => `<html><script src="/_next/static/chunks/${route.replace(/[^a-z]/gi, "") || "root"}.js"></script></html>`;
const installWindow = () => {
  const win = {
    location: { origin: "https://osler.example", pathname: "/qbank/" },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    localStorage: { getItem: () => null, setItem: () => undefined },
  };
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
};
installWindow();
globalThis.fetch = (route) => {
  fetched.push(route);
  return Promise.resolve({ ok: true, text: () => Promise.resolve(htmlFor(route)) });
};
globalThis.performance = { getEntriesByType: () => [] };
globalThis.requestIdleCallback = undefined;

// --- without a worker controller nothing happens --------------------------
setNavigator(makeNavigator(null));
eq(isSitePrecached(), false, "a fresh session is not precached");
await startBackgroundPrecaching();
eq(posted, [], "with no controller nothing is sent to the worker");
eq(fetched, [], "and no route shell is fetched");

// --- with a controller -----------------------------------------------------
posted.length = 0;
fetched.length = 0;
setNavigator(makeNavigator(controller));
const seen = [];
const unsubscribe = onPrecacheComplete((completed) => seen.push(completed));
await startBackgroundPrecaching();

const message = posted[0];
ok(message && message.type === "PRECACHE_APP_SHELL", "the shell message is posted");
const urls = message.urls;
eq(new Set(urls).size, urls.length, "the URL list has no duplicates");
for (const asset of CORE_STATIC_ASSETS) ok(urls.includes(asset), `${asset}: is warmed`);
for (const route of ["/", "/qbank/", "/settings/", "/study-tracker/", "/pdfs/"]) ok(urls.includes(route), `${route}: the route shell is warmed`);
// The instance config is baked in and stripped from the export: warming it
// only ever fetched a 404 on a deployed instance.
ok(!urls.includes("/osler.config.json"), "the stripped instance config is not warmed");
ok(urls.includes("/qbank"), "and the trailing-slash-free form");
ok(urls.includes("/qbank/index.txt"), "with its RSC payload");
ok(urls.includes("/osler-content/content-version.json"), "the content version is warmed");
ok(urls.some((u) => u.startsWith("/_next/static/")), "the chunks the shells reference are warmed");
ok(fetched.length >= 13, "every app route shell was fetched to discover its chunks");

// Anti-stampede: while this sweep's ack is outstanding, another mount point
// asking for precaching must not post a second full sweep.
await startBackgroundPrecaching();
eq(posted.filter((m) => m.type === "PRECACHE_APP_SHELL").length, 1, "no second sweep while an ack is outstanding");

// PAGES_WARMED must wait for the worker's ack: sending it early let a fallback
// retire the last populated cache generation.
eq(posted.filter((m) => m.type === "PAGES_WARMED"), [], "PAGES_WARMED is not sent before the ack");
fireSw("message", { type: "SOMETHING_ELSE" });
eq(posted.filter((m) => m.type === "PAGES_WARMED"), [], "and not for an unrelated message");
// An ack reporting failures is not completion: the worker fetched what it
// could, but "precached" over missing shells is the blank-offline-page lie
// this gate exists to prevent. PAGES_WARMED still goes out (the worker
// guards generation retirement itself); completion does not flip.
fireSw("message", { type: "APP_SHELL_PRECACHED", count: 3, failed: 2, total: 5 });
eq(posted.filter((m) => m.type === "PAGES_WARMED").length, 1, "a failed ack still triggers PAGES_WARMED");
eq(isSitePrecached(), false, "but the session does not read as precached");
eq(seen, [], "and the completion listener is not told");

// Anti-stampede: a failed ack cools down non-force retries instead of
// refetching the whole URL list on the next mount.
posted.length = 0;
await startBackgroundPrecaching();
eq(posted, [], "a non-force retry right after a failed ack is cooled down");

// The next sweep can complete: force one and ack it clean.
posted.length = 0;
await startBackgroundPrecaching({ force: true });
ok(posted.some((m) => m.type === "PRECACHE_APP_SHELL"), "a forced sweep runs after a failed ack");
const sweepMessage = posted.find((m) => m.type === "PRECACHE_APP_SHELL");
ok(typeof sweepMessage.sweepId === "string", "the sweep carries an id for its ack");
// A stale ack from an earlier sweep must neither complete this one nor
// consume its listener (the stacked-listener race).
fireSw("message", { type: "APP_SHELL_PRECACHED", count: 5, failed: 0, total: 5, sweepId: "sweep-stale" });
eq(posted.filter((m) => m.type === "PAGES_WARMED").length, 0, "a stale sweep ack is ignored");
eq(isSitePrecached(), false, "and does not complete the current sweep");
// Skipped (deliberately never stored, e.g. the no-store content-version
// stamp) does not veto a clean sweep: it can never land, so requiring it
// would make readiness unreachable.
fireSw("message", { type: "APP_SHELL_PRECACHED", count: 4, failed: 0, skipped: 1, total: 5, sweepId: sweepMessage.sweepId });
eq(posted.filter((m) => m.type === "PAGES_WARMED").length, 1, "the clean ack triggers PAGES_WARMED");
eq(isSitePrecached(), true, "and the session reads as precached");
eq(seen, [true], "the completion listener is told");

// --- idempotence -----------------------------------------------------------
posted.length = 0;
fetched.length = 0;
await startBackgroundPrecaching();
eq(posted, [], "a second call in the same session does nothing");
eq(fetched, [], "and fetches nothing");

await startBackgroundPrecaching({ force: true });
ok(posted.some((m) => m.type === "PRECACHE_APP_SHELL"), "a forced call sweeps again");

// --- a route that fails to fetch ------------------------------------------
posted.length = 0;
fetched.length = 0;
globalThis.fetch = (route) => {
  fetched.push(route);
  if (route === "/settings/") return Promise.reject(new Error("offline"));
  return Promise.resolve({ ok: true, text: () => Promise.resolve(htmlFor(route)) });
};
await startBackgroundPrecaching({ force: true });
ok(posted.some((m) => m.type === "PRECACHE_APP_SHELL"), "one failing route shell does not abort the sweep");
ok(posted[0].urls.includes("/settings/"), "and its shell is still warmed");

unsubscribe();

// --- worker-side semantics (source pins; no SW harness exists) ------------
// The ack must distinguish deliberately-never-stored from failed, or the
// no-store content-version stamp makes a clean sweep impossible.
const swSource = readFileSync("src/sw.ts", "utf-8");
ok(swSource.includes("skipped++"), "worker counts never-store answers as skipped, not failed");
ok(swSource.includes("appShellSweepChain"), "worker serializes app-shell sweeps across tabs");
ok(swSource.includes("contentCacheGeneration"), "clear bumps a generation pre-clear downloads cannot repopulate past");
ok(swSource.includes("setInterval(onQueued, 20000)"), "queued pack downloads heartbeat against the silence watchdog");
ok(swSource.includes('type: "CONTENT_CACHE_CLEARED", ok'), "clear always acks, with its outcome");

if (failures.length) {
  console.error(`test:precache - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:precache - ok");
