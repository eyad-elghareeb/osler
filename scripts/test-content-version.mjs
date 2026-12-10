#!/usr/bin/env node
/**
 * Content freshness tracker: `npm run test:content-version`.
 *
 * The poll that decides whether newly published content appears without a hard
 * refresh. Three behaviours matter and all of them are invisible until they go
 * wrong:
 *
 *  - a version CHANGE notifies listeners and is persisted, so cache-busted
 *    manifest URLs and live views move together;
 *  - a FAILED check keeps the last known version. Falling back to the bundled
 *    document rolled the cache-buster backwards and cleared every content
 *    cache, which is the regression this module's comments describe;
 *  - the cadence backs off while nothing changes and unforced checks are
 *    throttled, so a focus event cannot become a request.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://api.osler.test";

const OUT = "out/.content-version.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/content-version.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const realSetTimeout = globalThis.setTimeout;
const tick = () => new Promise((resolve) => realSetTimeout(resolve, 0));
// A controllable clock: the module throttles on Date.now(), so the cadence can
// only be exercised by moving time forward with the poll timer.
let clock = 1_000_000;
Date.now = () => clock;

// --- browser surface ------------------------------------------------------
const store = new Map();
const timers = [];
const events = [];
globalThis.setTimeout = (fn, delay) => {
  timers.push({ fn, delay });
  return timers.length;
};
globalThis.window = {
  addEventListener: () => {},
  dispatchEvent: (event) => events.push(event?.type ?? "unknown"),
};
globalThis.document = { addEventListener: () => {}, visibilityState: "visible" };
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
};

// --- fetch surface --------------------------------------------------------
let versionDoc = { version: "v1" };
let failNext = 0;
const fetched = [];
globalThis.fetch = async (url) => {
  fetched.push(String(url));
  if (failNext > 0) {
    failNext -= 1;
    throw new Error("stub: offline");
  }
  return { ok: true, status: 200, json: async () => versionDoc };
};

const {
  refreshContentVersion,
  currentContentVersion,
  onContentVersionChange,
  startContentVersionSync,
  invalidateContentVersion,
} = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- a change is detected, notified and persisted -------------------------
const seen = [];
onContentVersionChange((version) => seen.push(version));
eq(currentContentVersion(), null, "no version before the first check");
eq(await refreshContentVersion(true), true, "the first check learns a version");
eq(currentContentVersion(), "v1", "the version is held");
eq(seen, ["v1"], "listeners are notified with the new version");
eq(events.includes("osler-content-invalidated"), true, "the invalidation event fires");
eq(store.get("osler-content-version:api.osler.test"), "v1", "the version is persisted under the source-scoped key");

// --- the same version is not a change ------------------------------------
const fetchesBefore = fetched.length;
eq(await refreshContentVersion(true), false, "an unchanged check reports no change");
eq(fetched.length, fetchesBefore + 1, "a forced check still asks the worker");
eq(seen, ["v1"], "listeners are not notified again");

// --- unforced checks are throttled ---------------------------------------
const throttledFrom = fetched.length;
eq(await refreshContentVersion(), false, "an unforced check inside the gap is skipped");
eq(fetched.length, throttledFrom, "and makes no request");

// --- a failed check keeps the last known version -------------------------
failNext = 1;
eq(await refreshContentVersion(true), false, "a failed check reports no change");
eq(currentContentVersion(), "v1", "a failure never clears the known version");
eq(seen, ["v1"], "a failure does not notify");
eq(store.get("osler-content-version:api.osler.test"), "v1", "the stored version survives a failure");

// --- a version document without a version string -------------------------
versionDoc = {};
eq(await refreshContentVersion(true), true, "losing the version string counts as a change");
eq(currentContentVersion(), null, "the version is unknown again");
eq(seen.at(-1), null, "listeners hear the unknown version");
versionDoc = { version: "v3" };
eq(await refreshContentVersion(true), true, "a version returns");
eq(currentContentVersion(), "v3", "the returned version is held");

// --- the throttle survives an unknown version ----------------------------
// Regression: gating the throttle on a known version turned every focus event
// into a request while the version document carried no version string.
versionDoc = {};
await refreshContentVersion(true);
const unknownFrom = fetched.length;
await refreshContentVersion();
eq(fetched.length, unknownFrom, "an unforced check is throttled even with no known version");
versionDoc = { version: "v4" };
invalidateContentVersion();
await tick();
eq(currentContentVersion(), "v4", "an admin invalidation forces an immediate check");

// --- the cadence ladder ---------------------------------------------------
versionDoc = { version: "v4" };
store.set("osler-content-version:api.osler.test", "v4");
startContentVersionSync();
await tick();
await tick();
eq(timers.length >= 1, true, "start schedules a poll");
eq(timers[0].delay, 180_000, "the first poll uses the base interval");
// Drive unchanged cycles and watch the delay grow, then cap.
const delays = [timers[0].delay];
for (let cycle = 0; cycle < 6; cycle++) {
  const next = timers.at(-1);
  clock += next.delay;
  next.fn();
  await tick();
  await tick();
  delays.push(timers.at(-1).delay);
}
eq(delays[1], 270_000, "one unchanged check backs off by 1.5x");
eq(Math.max(...delays), 900_000, "the cadence caps at the maximum interval");
eq(delays.at(-1), 900_000, "later cycles stay at the cap");

if (failures.length) {
  console.error(`test:content-version - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:content-version - ok");
