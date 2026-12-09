#!/usr/bin/env node
/**
 * Video resume positions: `npm run test:video-progress`.
 *
 * `videoProgress` had no test. It is the kind that syncs newest-`updatedAt`-wins
 * (the worker merges `videoProgress` by that field), so the stamp is not a
 * detail: it decides which copy of a position survives on every device. These
 * assertions pin the behaviour, including the case that used to lose - a save
 * and a clear landing in the same millisecond.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { installFakeIdbCache } from "./lib/fake-idb-cache.mjs";

const fake = installFakeIdbCache();

const OUT = "out/.video-progress.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/storage.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

// A controllable clock: every record is stamped with Date.now(), and the test
// needs to place two operations inside one millisecond on purpose.
let clock = 5_000_000;
Date.now = () => clock;
const advance = (ms = 1000) => {
  clock += ms;
};

const { videoProgress, VIDEO_PROGRESS_EVENT } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* ── save / get / all / state ─────────────────────────────────────────── */
await videoProgress.save("vid-1", 42.7, 600);
const saved = videoProgress.get("vid-1");
eq(saved?.t, 42, "the position is stored floored to whole seconds");
eq(saved?.d, 600, "the media duration is kept");
eq(saved?.updatedAt, clock, "the record is stamped with the save time");
eq(Object.keys(videoProgress.all()), ["vid-1"], "all() lists the resumable video");
eq(videoProgress.get("vid-unknown"), null, "an unknown video has no position");

/* ── clear writes a tombstone, not a delete ───────────────────────────── */
advance();
await videoProgress.clear("vid-1");
eq(videoProgress.get("vid-1"), null, "a cleared position is not resumable");
eq(Object.keys(videoProgress.all()), [], "all() drops cleared videos");
const tomb = videoProgress.state()["vid-1"];
ok(tomb?.deletedAt === clock, "clear() leaves a tombstone stamped now");
eq(tomb?.t, 0, "the tombstone carries no position");
ok(Object.keys(videoProgress.state()).length === 1, "state() keeps tombstones for sync");

/* ── a finished video can be started again ────────────────────────────── */
advance();
await videoProgress.save("vid-1", 3);
eq(videoProgress.get("vid-1")?.t, 3, "a new position replaces the tombstone");
eq(videoProgress.state()["vid-1"]?.deletedAt, undefined, "the revived record carries no tombstone");

/* ── same-millisecond ordering (the monotonic stamp) ──────────────────── */
// save() and clear() both used Date.now(), and a merge takes the newest
// updatedAt, so a clear landing in the same millisecond as the position it
// clears could lose on another device. Nothing advances the clock here.
await videoProgress.save("vid-2", 100);
const beforeClear = videoProgress.state()["vid-2"].updatedAt;
await videoProgress.clear("vid-2");
const afterClear = videoProgress.state()["vid-2"];
ok(afterClear.deletedAt > beforeClear, "a clear in the same millisecond still outranks the save");
eq(videoProgress.get("vid-2"), null, "the same-millisecond clear reads as cleared");

await videoProgress.save("vid-2", 250);
const afterResave = videoProgress.state()["vid-2"];
ok(afterResave.updatedAt > afterClear.updatedAt, "a save in the same millisecond outranks the tombstone");
eq(videoProgress.get("vid-2")?.t, 250, "the same-millisecond save reads as resumable");
eq(afterResave.deletedAt, undefined, "the revived record carries no tombstone");

/* ── save() rejects what it cannot store ──────────────────────────────── */
eq(await videoProgress.save("vid-3", -5), undefined, "a negative position is refused");
eq(videoProgress.get("vid-3"), null, "nothing is stored for a negative position");
eq(await videoProgress.save("vid-3", Number.NaN), undefined, "a NaN position is refused");
eq(await videoProgress.save("__proto__", 10), undefined, "an unsafe id is refused");
ok(!Object.keys(videoProgress.state()).includes("__proto__"), "an unsafe id stores nothing");
await videoProgress.save("vid-3", 0);
eq(videoProgress.get("vid-3"), null, "a zero position is treated as a clear");

/* ── change events, and the silent tick ───────────────────────────────── */
fake.events.length = 0;
advance();
await videoProgress.save("vid-4", 10);
eq(fake.events, [VIDEO_PROGRESS_EVENT], "a save dispatches the change event");
fake.events.length = 0;
advance();
await videoProgress.save("vid-4", 15, 600, { silent: true });
eq(fake.events, [], "a silent tick persists without dispatching");
eq(videoProgress.get("vid-4")?.t, 15, "the silent tick still updates the position");

/* ── merge is newest-updatedAt-wins, ties to the incoming record ──────── */
const current = videoProgress.state()["vid-4"];
eq(await videoProgress.merge({ "vid-4": { ...current, t: 1, updatedAt: current.updatedAt - 1000 } }), false, "an older remote position changes nothing");
eq(videoProgress.get("vid-4")?.t, 15, "the local position survives an older remote copy");
eq(await videoProgress.merge({ "vid-4": { t: 99, updatedAt: current.updatedAt + 5000 } }), true, "a newer remote position is taken");
eq(videoProgress.get("vid-4")?.t, 99, "the newer remote position wins");
eq(await videoProgress.merge({ "vid-4": { t: 7, updatedAt: current.updatedAt + 5000 } }), true, "a tie goes to the incoming record");
eq(videoProgress.get("vid-4")?.t, 7, "the incoming tie is stored");
eq(await videoProgress.merge({ "vid-5": { t: 0, updatedAt: clock, deletedAt: clock } }), true, "a remote tombstone is taken");
eq(videoProgress.get("vid-5"), null, "a remote tombstone clears the position");
eq(await videoProgress.merge({ "vid-6": { t: "nope", updatedAt: clock } }), false, "a malformed remote record is ignored");
eq(await videoProgress.merge({ ["__proto__"]: { t: 1, updatedAt: clock } }), false, "an unsafe remote key is ignored");

if (failures.length) {
  console.error(`test:video-progress FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:video-progress ok: positions, tombstones, same-millisecond ordering and merge hold");
