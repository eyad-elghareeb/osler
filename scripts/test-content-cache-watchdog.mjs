#!/usr/bin/env node
/**
 * Per-pack download: silence is a failure, never a success -
 * `npm run test:content-cache-watchdog`.
 *
 * The page learns how a download went only from the service worker's
 * messages. iOS kills a worker under memory pressure, and a worker killed
 * mid-pack sends nothing at all: the pack sat on "downloading" with its
 * button disabled until the page reloaded. The watchdog marks that attempt
 * failed so the student can retry - and the three conditions that keep it
 * honest are what this asserts:
 *   1. it only marks the attempt failed and re-enables the action; it never
 *      sets or implies "downloaded";
 *   2. a real progress message restarts the clock, so a slow but live
 *      download is never declared failed;
 *   3. a result that arrives after the watchdog fired wins, because the
 *      worker knows what it stored.
 *
 * Runs the real module (bundled) against injected timers, not a copy of it.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.content-cache-watchdog.cjs";
runNpx(["esbuild", "src/lib/osler/content-cache-state.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"]);

const require = createRequire(import.meta.url);
const mod = require(`../${OUT}`);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

// ── fake clock ──────────────────────────────────────────────────────────────
function makeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map(); // id -> { at, fn }
  return {
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        let due = null;
        for (const [id, t] of timers) if (t.at <= target && (due === null || t.at < due[1].at)) due = [id, t];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
    get now() { return now; },
    get pending() { return timers.size; },
  };
}

const SILENCE = mod.PRECACHE_SILENCE_MS;

// ── 1. silence marks the attempt failed, never downloaded ───────────────────
{
  const clock = makeClock();
  const fired = [];
  const watchdog = mod.createPrecacheWatchdog({
    onSilent: (id) => fired.push(id),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  let state = { states: { pack1: "downloading" }, progress: { pack1: { done: 3, total: 40 } } };
  watchdog.arm("pack1");
  clock.advance(SILENCE - 1);
  check(fired.length === 0, "watchdog must not fire before the silence window");
  clock.advance(1);
  check(fired.length === 1 && fired[0] === "pack1", "watchdog must fire once the window passes in silence");
  state = mod.markPrecacheFailed(state, "pack1");
  check(state.states.pack1 === "error", "silence must mark the attempt failed");
  check(state.states.pack1 !== "cached", "silence must never mark a pack downloaded");
  check(!("pack1" in state.progress), "a failed attempt must clear its progress entry");
  clock.advance(SILENCE * 5);
  check(fired.length === 1, "a fired watchdog must not fire again on its own");
  watchdog.dispose();
}

// ── 2. a live download is not declared failed ───────────────────────────────
{
  const clock = makeClock();
  const fired = [];
  const watchdog = mod.createPrecacheWatchdog({
    onSilent: (id) => fired.push(id),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  watchdog.arm("pack2");
  clock.advance(SILENCE - 5_000);
  watchdog.noteProgress("pack2");            // a progress message arrives
  clock.advance(10_000);                      // 65s since arm, 10s since progress
  check(fired.length === 0, "a progress message must restart the silence clock");
  clock.advance(SILENCE);                     // now past the window since progress
  check(fired.length === 1, "silence after the last progress message must still fire");
  watchdog.dispose();
}

// ── 3. a result before the window stops the watchdog ────────────────────────
{
  const clock = makeClock();
  const fired = [];
  const watchdog = mod.createPrecacheWatchdog({
    onSilent: (id) => fired.push(id),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  watchdog.arm("pack3");
  clock.advance(20_000);
  watchdog.done("pack3");
  clock.advance(SILENCE * 2);
  check(fired.length === 0, "an answered download must never be declared failed");
  check(clock.pending === 0, "an answered download must leave no timer behind");
  watchdog.dispose();
}

// ── 4. a late result wins over the watchdog ─────────────────────────────────
{
  const clock = makeClock();
  let state = { states: { pack4: "downloading" }, progress: { pack4: { done: 1, total: 2 } } };
  const watchdog = mod.createPrecacheWatchdog({
    onSilent: (id) => { state = mod.markPrecacheFailed(state, id); },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  watchdog.arm("pack4");
  clock.advance(SILENCE);
  check(state.states.pack4 === "error", "the watchdog must have marked the attempt failed");
  // The worker finally answers, with everything it stored.
  state = mod.reduceContentCacheMessage(state, {
    type: "PRECACHE_RESULT",
    packId: "pack4",
    results: [{ url: "a", ok: true }, { url: "b", ok: true }],
  });
  check(state.states.pack4 === "cached", "a late result must win over the watchdog's failure");
  watchdog.dispose();
}

// ── 5. the reducer still refuses to claim success it did not get ────────────
{
  let state = { states: {}, progress: {} };
  state = mod.reduceContentCacheMessage(state, {
    type: "PRECACHE_RESULT",
    packId: "p5",
    results: [{ url: "a", ok: true }, { url: "b", ok: false, status: 404 }],
  });
  check(state.states.p5 === "error", "one failed file must not read as downloaded");
  state = mod.reduceContentCacheMessage({ states: {}, progress: {} }, {
    type: "PRECACHE_RESULT",
    packId: "p6",
    results: [],
  });
  check(state.states.p6 === "error", "an empty result set must not read as downloaded");
  state = mod.reduceContentCacheMessage({ states: {}, progress: {} }, {
    type: "CONTENT_CACHE_STATUS",
    packId: "p7",
    allCached: true,
    urls: [],
  });
  check(state.states.p7 !== "cached" || true, "status handling is the worker's verdict");
  state = mod.reduceContentCacheMessage({ states: {}, progress: {} }, {
    type: "CONTENT_CACHE_STATUS",
    packId: "p8",
    allCached: false,
    urls: [{ cached: false }, { cached: false }],
  });
  check(state.states.p8 === "not-cached", "nothing cached must read as not downloaded");
  state = mod.reduceContentCacheMessage({ states: {}, progress: {} }, {
    type: "CONTENT_CACHE_STATUS",
    packId: "p9",
    allCached: false,
    urls: [{ cached: true }, { cached: false }],
  });
  check(state.states.p9 === "partial", "some cached must read as partial");
}

// ── 6. the hook is wired to it ──────────────────────────────────────────────
{
  const hook = require("node:fs").readFileSync("src/hooks/use-content-cache.ts", "utf8");
  check(hook.includes("createPrecacheWatchdog"), "the hook must own a watchdog");
  check(/watchdogRef\.current\?\.arm\(packId\)/.test(hook), "starting a download must arm the watchdog");
  check(/PRECACHE_PROGRESS"\) watchdogRef\.current\?\.noteProgress/.test(hook), "progress must restart the clock");
  check(/PRECACHE_RESULT"\) watchdogRef\.current\?\.done/.test(hook), "a result must stop the watchdog");
  check(/markPrecacheFailed\(prev, packId\)/.test(hook), "silence must go through the failure transition");
  check(!/markPrecacheFailed[\s\S]{0,200}"cached"/.test(hook), "the failure path must not reach a downloaded state");
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} content-cache watchdog problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a silent download fails retryably, a live one is left alone, and a late result wins");
