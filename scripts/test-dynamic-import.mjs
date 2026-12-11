#!/usr/bin/env node
/**
 * Resilient dynamic imports: `npm run test:dynamic-import`.
 *
 * `resilientImport` wraps every code-split surface. A stale-deploy chunk race
 * or a first-visit offline gap otherwise turns a tap into a full-page error, so
 * the module retries once after nudging the service worker. The wrong shapes are
 * silent in different ways: retrying a real bug hides it behind a second wait,
 * rethrowing the retry's error loses the real cause, and a service-worker
 * failure that skips the retry leaves the stale chunk unrecovered.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/dynamic-import.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.dynamic-import.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { resilientImport } = requireBundle("../out/.dynamic-import.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// Capture the waits instead of serving them.
const realSetTimeout = globalThis.setTimeout;
let waits = [];
globalThis.setTimeout = (fn, ms) => { waits.push(ms); fn(); return 0; };

const setNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
const reset = () => { waits = []; };

let swCalls = null;
const serviceWorker = (registration) => {
  swCalls = { registrations: 0, updates: 0 };
  return {
    getRegistration: () => { swCalls.registrations += 1; return Promise.resolve(registration); },
  };
};
const registration = { update: () => { swCalls.updates += 1; return Promise.resolve(); } };

// --- the happy path --------------------------------------------------------
reset();
setNavigator({ onLine: true });
let calls = 0;
eq(await resilientImport(() => { calls += 1; return Promise.resolve("mod"); }), "mod", "a successful load passes its value through");
eq(calls, 1, "with a single attempt");
eq(waits, [], "and no wait");

// --- one failure, then success --------------------------------------------
reset();
setNavigator({ onLine: true });
calls = 0;
const recovered = await resilientImport(() => {
  calls += 1;
  return calls === 1 ? Promise.reject(new Error("chunk gone")) : Promise.resolve("second try");
});
eq(recovered, "second try", "a failed load is retried once");
eq(calls, 2, "which is two attempts");
eq(waits, [300], "without a service worker the retry waits a short beat");

// --- both attempts fail ----------------------------------------------------
reset();
setNavigator({ onLine: true });
calls = 0;
let thrown = null;
try {
  await resilientImport(() => {
    calls += 1;
    return Promise.reject(new Error(calls === 1 ? "first cause" : "second cause"));
  });
} catch (error) { thrown = error; }
ok(thrown && thrown.message === "first cause", "the caller gets the FIRST error, not the retry's");
eq(calls, 2, "after two attempts");

// --- with a service worker ------------------------------------------------
reset();
const sw = serviceWorker(registration);
setNavigator({ onLine: true, serviceWorker: sw });
calls = 0;
eq(await resilientImport(() => {
  calls += 1;
  return calls === 1 ? Promise.reject(new Error("stale")) : Promise.resolve("fresh");
}), "fresh", "the retry succeeds behind a service worker");
eq(swCalls.registrations, 1, "the registration is read");
eq(swCalls.updates, 1, "and the worker is nudged to update");
eq(waits, [1500], "the retry waits for the update round trip");

// An offline navigator shortens the wait: the update round trip cannot succeed,
// but the chunk is still re-requested once.
reset();
const offlineSw = serviceWorker(registration);
setNavigator({ onLine: false, serviceWorker: offlineSw });
calls = 0;
eq(await resilientImport(() => {
  calls += 1;
  return calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve("warm cache");
}), "warm cache", "the retry still happens while the browser reports offline");
eq(waits, [300], "with the shorter wait");
eq(swCalls.updates, 1, "and the worker still nudged");

// No registration at all: still wait, still retry.
reset();
swCalls = null;
setNavigator({ onLine: true, serviceWorker: { getRegistration: () => Promise.resolve(undefined) } });
calls = 0;
eq(await resilientImport(() => {
  calls += 1;
  return calls === 1 ? Promise.reject(new Error("no reg")) : Promise.resolve("ok");
}), "ok", "a missing registration does not stop the retry");
eq(waits, [1500], "and the full wait still applies");

// A worker update that throws must not skip the retry.
reset();
setNavigator({
  onLine: true,
  serviceWorker: { getRegistration: () => Promise.resolve({ update: () => Promise.reject(new Error("update failed")) }) },
});
calls = 0;
eq(await resilientImport(() => {
  calls += 1;
  return calls === 1 ? Promise.reject(new Error("stale")) : Promise.resolve("recovered");
}), "recovered", "a failed worker update still falls through to the retry");

// --- no navigator at all ---------------------------------------------------
reset();
Object.defineProperty(globalThis, "navigator", { value: undefined, configurable: true, writable: true });
delete globalThis.navigator;
calls = 0;
eq(await resilientImport(() => {
  calls += 1;
  return calls === 1 ? Promise.reject(new Error("ssr")) : Promise.resolve("retried");
}), "retried", "without a navigator the retry still runs");
eq(waits, [300], "with the short wait");

// --- offline without a service worker --------------------------------------
reset();
setNavigator({ onLine: false });
calls = 0;
eq(await resilientImport(() => {
  calls += 1;
  return calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve("retried");
}), "retried", "offline without a worker still retries");
eq(waits, [], "and skips the wait entirely");

globalThis.setTimeout = realSetTimeout;

if (failures.length) {
  console.error(`test:dynamic-import - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:dynamic-import - ok");
