#!/usr/bin/env node
/**
 * Video watch state: `npm run test:video-watch`.
 *
 * The module was extracted verbatim out of storage.ts (which re-exports it), so
 * this test holds its behaviour still. The rules are the interesting part: both
 * counters are grow-only, so a mark and an unmark converge across devices no
 * matter which order they arrive in, an unmark leaves a tombstone instead of
 * deleting the row, and re-marking revives the video.
 *
 * Runs the real module against a fake IndexedDB, so a broken cache or IDB write
 * path shows up here rather than in a device-only bug.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { installFakeIdbCache } from "./lib/fake-idb-cache.mjs";

const fake = installFakeIdbCache();

const OUT = "out/.video-watch.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/video-watch.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

// A controllable clock: every counter is a `Date.now()` stamp and an entry is
// live only when `a > d`, so the test has to step time between operations that
// must order. Waiting on real milliseconds would make the suite flaky.
let clock = 1_000_000;
Date.now = () => clock;
const advance = (ms = 5) => {
  clock += ms;
};

const { videoWatch, VIDEO_WATCH_EVENT } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* ── mark / isWatched / live / state ──────────────────────────────────── */
eq(await videoWatch.mark("vid-1"), true, "mark reports a change");
eq(videoWatch.isWatched("vid-1"), true, "a marked video reads as watched");
eq(videoWatch.live(), ["vid-1"], "live() lists the marked video");
const first = videoWatch.state()["vid-1"];
ok(typeof first?.a === "number" && first.a > 0, "state() carries a numeric added counter");
ok(first?.d === undefined, "a fresh mark carries no tombstone");

/* ── marking twice is a no-op: no counter bump, no extra event ─────────── */
fake.events.length = 0;
eq(await videoWatch.mark("vid-1"), false, "a second mark reports no change");
eq(videoWatch.state()["vid-1"], first, "the added counter is unchanged");
eq(fake.events, [], "an idempotent mark dispatches nothing");

/* ── unmark tombstones the row instead of deleting it ─────────────────── */
advance();
eq(await videoWatch.unmark("vid-1"), true, "unmark reports a change");
eq(videoWatch.isWatched("vid-1"), false, "an unmarked video reads as not watched");
eq(videoWatch.live(), [], "live() drops the unmarked video");
const tomb = videoWatch.state()["vid-1"];
ok(typeof tomb?.d === "number" && tomb.d > 0, "unmark leaves a deleted counter (the tombstone)");
eq(tomb?.a, first.a, "the added counter survives the unmark so a re-add can outrank it");
eq(fake.events, [VIDEO_WATCH_EVENT], "unmark dispatches the change event");
eq(await videoWatch.unmark("vid-1"), false, "a second unmark reports no change");

/* ── the row is in IndexedDB, not only in the memory cache ────────────── */
const stored = fake.rows("osler-db-v1", "videoWatch").get("vid-1");
ok(!!stored && stored.value.d === tomb.d, "the tombstone is persisted to the videoWatch store");

/* ── a re-mark revives the video ──────────────────────────────────────── */
advance();
eq(await videoWatch.mark("vid-1"), true, "a re-mark after an unmark reports a change");
const revived = videoWatch.state()["vid-1"];
ok(revived.a > (revived.d ?? 0), "the re-mark outranks the tombstone");
eq(videoWatch.live(), ["vid-1"], "the revived video is live again");

/* ── toggle reports the new state ─────────────────────────────────────── */
advance();
eq(await videoWatch.toggle("vid-1"), false, "toggle off reports not watched");
eq(videoWatch.isWatched("vid-1"), false, "toggle off unmarks the video");
advance();
eq(await videoWatch.toggle("vid-1"), true, "toggle on reports watched");
eq(videoWatch.isWatched("vid-1"), true, "toggle on marks the video");

/* ── same-millisecond ordering (the counter monotonicity fix) ─────────── */
// Both counters are wall-clock stamps and an entry is live only when a > d, so
// a mark that lands in the same millisecond as the unmark it should outrank
// used to read as unwatched. Nothing advances the clock in this block.
await videoWatch.mark("vid-same");
const markedSame = videoWatch.state()["vid-same"];
await videoWatch.unmark("vid-same");
const unmarkedSame = videoWatch.state()["vid-same"];
ok(unmarkedSame.d > markedSame.a, "an unmark in the same millisecond still outranks the mark");
eq(videoWatch.isWatched("vid-same"), false, "the same-millisecond unmark reads as not watched");
await videoWatch.mark("vid-same");
const remarkedSame = videoWatch.state()["vid-same"];
ok(remarkedSame.a > unmarkedSame.d, "a re-mark in the same millisecond still outranks the unmark");
eq(videoWatch.isWatched("vid-same"), true, "the same-millisecond re-mark reads as watched");

/* ── unsafe import keys never reach the store ─────────────────────────── */
const before = Object.keys(videoWatch.state()).length;
eq(await videoWatch.mark("__proto__"), false, "an unsafe id is rejected");
eq(await videoWatch.unmark("__proto__"), false, "an unsafe id is rejected on unmark");
eq(Object.keys(videoWatch.state()).length, before, "an unsafe id adds no row");

/* ── merge is a per-field max that converges ──────────────────────────── */
await videoWatch.mark("vid-2");
const local2 = videoWatch.state()["vid-2"];
eq(await videoWatch.merge({ "vid-2": { a: local2.a - 1000 } }), false, "an older remote mark changes nothing");
eq(await videoWatch.merge({ "vid-2": { a: local2.a + 1000 } }), true, "a newer remote mark is taken");
eq(videoWatch.isWatched("vid-2"), true, "the merged video is watched");
eq(await videoWatch.merge({ "vid-2": { a: 1, d: clock + 60_000 } }), true, "a remote unmark is taken");
eq(videoWatch.isWatched("vid-2"), false, "a remote unmark outranks a local mark");
eq(await videoWatch.merge({ "vid-2": { a: 1, d: 1 } }), false, "an older remote unmark cannot clear the tombstone");
eq(videoWatch.isWatched("vid-2"), false, "the tombstone still outranks the older remote doc");
eq(await videoWatch.merge({ ["__proto__"]: { a: 9 } }), false, "a remote doc with an unsafe key changes nothing");
eq(await videoWatch.merge({ "vid-3": { a: 5 } }), true, "a new remote row is added");
ok(videoWatch.isWatched("vid-3"), "the added remote row is watched");
eq(await videoWatch.merge({ "vid-3": { a: 5 } }), false, "re-merging the same doc changes nothing");

if (failures.length) {
  console.error(`test:video-watch FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:video-watch ok: mark/unmark/toggle, tombstones, revive, unsafe ids and merge convergence hold");
