#!/usr/bin/env node
/**
 * Screen wake lock: `npm run test:wake-lock`.
 *
 * `src/lib/osler/native/wake-lock.ts` keeps the screen awake while a lecture
 * plays. Every failure here is silent: a leaked lock drains the battery after
 * the player closes, a lock released too eagerly lets the screen sleep
 * mid-video, and a lock requested while the tab is hidden is refused by the
 * browser, so a viewer who switches tabs comes back to a sleeping screen.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/native/wake-lock.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.wake-lock.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const {
  acquireWakeLock, releaseWakeLock, isWakeLockActive, isWakeLockSupported, subscribeWakeLockState,
} = requireBundle("../out/.wake-lock.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };
const flush = () => new Promise((resolve) => setImmediate(resolve));

// --- the environment -------------------------------------------------------
const listeners = new Map();
let requests = 0;
let nextRequest = null;
const makeSentinel = () => {
  const sentinel = { released: false, release: async () => { sentinel.released = true; } };
  return sentinel;
};
let sentinels = [];
const doc = {
  visibilityState: "visible",
  addEventListener: (type, fn) => { listeners.set(fn, type); },
  removeEventListener: (fn) => { listeners.delete(fn); },
};
const fireVisibility = () => {
  for (const [fn, type] of [...listeners.entries()]) if (type === "visibilitychange") fn();
};
const nav = {
  wakeLock: {
    request: async (kind) => {
      requests += 1;
      eq(kind, "screen", "the lock is always requested for the screen");
      if (nextRequest) return nextRequest();
      const sentinel = makeSentinel();
      sentinels.push(sentinel);
      return sentinel;
    },
  },
};
globalThis.document = doc;
Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });

const reset = async () => {
  await releaseWakeLock();
  listeners.clear();
  requests = 0;
  sentinels = [];
  nextRequest = null;
  doc.visibilityState = "visible";
};

// --- support ---------------------------------------------------------------
Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
eq(isWakeLockSupported(), false, "a browser without the API is reported unsupported");
eq(await acquireWakeLock(), null, "and acquiring returns nothing");
Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });
eq(isWakeLockSupported(), true, "a browser with the API is supported");

// --- the simple path -------------------------------------------------------
await reset();
const handle = await acquireWakeLock();
ok(handle && handle.sentinel, "a visible document gets a lock");
eq(requests, 1, "one request was made");
eq(isWakeLockActive(), true, "and the lock reads as active");
await handle.release();
eq(sentinels[0].released, true, "releasing the handle releases the sentinel");
eq(isWakeLockActive(), false, "and the lock reads as inactive");

// --- a second acquire replaces the first ----------------------------------
await reset();
const first = await acquireWakeLock();
const second = await acquireWakeLock();
eq(first.sentinel.released, true, "a second acquire releases the first lock rather than leaking it");
eq(isWakeLockActive(), true, "leaving the second one active");
eq(requests, 2, "after two requests");
await second.release();

// --- the refusal paths -----------------------------------------------------
await reset();
nextRequest = () => { const error = new Error("denied"); error.name = "NotAllowedError"; throw error; };
eq(await acquireWakeLock(), null, "a refused request resolves to nothing rather than throwing");
nextRequest = () => { const error = new Error("unsupported"); error.name = "NotSupportedError"; throw error; };
eq(await acquireWakeLock(), null, "and so does an unsupported one");
nextRequest = () => { const error = new Error("boom"); error.name = "OtherError"; throw error; };
let threw = null;
try {
  await acquireWakeLock();
} catch (error) {
  threw = error;
}
ok(threw && threw.name === "OtherError", "while an unexpected error is passed to the caller");

// --- hidden document -------------------------------------------------------
await reset();
doc.visibilityState = "hidden";
eq(await acquireWakeLock(), null, "a hidden document cannot hold a lock");
eq(requests, 0, "so no request is made");
doc.visibilityState = "visible";
fireVisibility();
await flush();
eq(requests, 1, "and the pending request is made once the tab is visible again");
eq(isWakeLockActive(), true, "which leaves the lock active");
await releaseWakeLock();

// A request remembered while hidden must be dropped if the caller releases
// before the tab comes back, or it would re-lock a screen nobody is watching.
await reset();
doc.visibilityState = "hidden";
const stillWanted = () => true;
eq(await acquireWakeLock(stillWanted), null, "the hidden request is remembered");
await releaseWakeLock();
doc.visibilityState = "visible";
fireVisibility();
await flush();
eq(requests, 0, "releasing while hidden cancels the remembered request");

// --- visibility round trip -------------------------------------------------
await reset();
let wanted = true;
const roundTrip = await acquireWakeLock(() => wanted);
eq(roundTrip.sentinel.released, false, "the lock is held");
// The browser auto-releases the sentinel when the tab is backgrounded.
doc.visibilityState = "hidden";
sentinels[0].released = true;
doc.visibilityState = "visible";
fireVisibility();
await flush();
eq(requests, 2, "coming back to a released lock requests a new one");
eq(isWakeLockActive(), true, "and the state reads active again");

// Two quick hide/show transitions must not start two re-acquire requests:
// the second sentinel would be orphaned and never released.
await reset();
const raced = await acquireWakeLock();
eq(raced.sentinel.released, false, "the lock is held before the race");
sentinels[0].released = true;
fireVisibility();
fireVisibility();
await flush();
eq(requests, 2, "a doubled visibility change re-acquires once, not twice");
eq(sentinels.length, 2, "leaving no orphaned sentinel");
await releaseWakeLock();

// The predicate decides: when it says the lock is no longer wanted, the
// visibility round trip releases instead of re-acquiring.
wanted = false;
sentinels[sentinels.length - 1].released = true;
doc.visibilityState = "hidden";
doc.visibilityState = "visible";
fireVisibility();
await flush();
eq(isWakeLockActive(), false, "a predicate that says no releases the lock instead of re-acquiring");
await releaseWakeLock();

// --- state listeners -------------------------------------------------------
await reset();
const seen = [];
const unsubscribe = subscribeWakeLockState((active) => seen.push(active));
eq(seen, [false], "a new subscriber is told the current state immediately");
const live = await acquireWakeLock();
eq(seen, [false, false, true], "and is told when the lock is taken (the acquire first clears the previous state, so the false is reported twice)");
await live.release();
eq(seen, [false, false, true, false], "and when it is released");
unsubscribe();
await acquireWakeLock();
eq(seen, [false, false, true, false], "after unsubscribing it hears nothing more");
await releaseWakeLock();

// --- a request that resolves after a release ------------------------------
await reset();
let resolveRequest = null;
nextRequest = () => new Promise((resolve) => { resolveRequest = resolve; });
const stale = acquireWakeLock();
await flush();
await releaseWakeLock();
const lateSentinel = makeSentinel();
resolveRequest(lateSentinel);
eq(await stale, null, "an acquire that lands after a release resolves to nothing");
eq(lateSentinel.released, true, "and its sentinel is released rather than leaked");
eq(isWakeLockActive(), false, "leaving no lock held");

if (failures.length) {
  console.error(`test:wake-lock - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:wake-lock - ok");
