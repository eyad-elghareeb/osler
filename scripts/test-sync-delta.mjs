#!/usr/bin/env node
/**
 * Delta push for the heavy sync kinds: `npm run test:sync-delta`.
 *
 * Drives the real `src/lib/osler/sync-baseline.ts` (hash/diff/plan/ack
 * rules + IndexedDB persistence), the real storage export/merge paths
 * the delta selection reads (session tombstones, note conflict copies,
 * flashcard counter maxima, tombstone/edit stamps stepping past a
 * faster clock's future stamp for notes, highlights, sessions,
 * folders, qbank progress, flashcards and tracker records), and the
 * real annotations store (cold-cache
 * warm, identity-migration tombstone) against the in-memory IndexedDB.
 * The cloud loop's wiring around the pure module is pinned structurally
 * at the end; the worker side of a delta body is covered by
 * sync-push-response.test.ts in the worker suite.
 *
 * The bar is data-loss safety: every case that cannot prove the server
 * holds a record must plan a full push or a reconcile pull, never an
 * empty delta.
 */
const CLAIM = "runs: the real sync-baseline, storage and annotations modules, bundled with esbuild against the in-memory IndexedDB, over delta plan and ack cases";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { installFakeIndexedDb } from "./lib/fake-idb.mjs";

const fake = installFakeIndexedDb();
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".sync-delta-build";

async function build(entry, outfile) {
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: path.join(DIR, outfile),
    logLevel: "silent",
  });
  return require(path.resolve(DIR, outfile));
}

let B = null;
let storageMod = null;
let annotationsMod = null;
let gateMod = null;
let annotationsGenMod = null;
try {
  B = await build("src/lib/osler/sync-baseline.ts", "sync-baseline.cjs");
  storageMod = await build("src/lib/osler/storage.ts", "storage.cjs");
  annotationsMod = await build("src/lib/osler/annotations-store.ts", "annotations-store.cjs");
  gateMod = await build("src/lib/osler/account-conflict.ts", "account-conflict.cjs");
  // One bundle for the annotations store + the cache registry, so the
  // generation guard test drives the same module instances a wipe does.
  await esbuild.build({
    stdin: {
      contents:
        'export { annotationsStore } from "./src/lib/osler/annotations-store.ts";' +
        'export { localCacheRegistry } from "./src/lib/osler/local-store.ts";',
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: path.join(DIR, "annotations-gen.cjs"),
    logLevel: "silent",
  });
  annotationsGenMod = require(path.resolve(DIR, "annotations-gen.cjs"));
} catch (e) {
  console.log("  FAIL modules missing or unbuildable:", String(e.message).split("\n")[0]);
  fs.rmSync(DIR, { recursive: true, force: true });
  process.exit(1);
}

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};
const sorted = (ids) => [...ids].sort();

const ID_A = { accountId: "user-a", apiUrl: "https://api.example.test" };
const ID_B = { accountId: "user-b", apiUrl: "https://api.example.test" };
const note = (id, updatedAt, body = "text") => ({ id, title: id, body, updatedAt });

/* ── hash + merge time ─────────────────────────────────────────────── */

ok(B.hashRecord({ a: 1 }) === B.hashRecord({ a: 1 }), "same record, same hash");
ok(B.hashRecord({ a: 1 }) !== B.hashRecord({ a: 2 }), "changed record, changed hash");
ok(
  B.hashRecord({ a: 1, b: 2 }) !== B.hashRecord({ b: 2, a: 1 }),
  "key order degrades to false-dirty, never false-clean",
);
eq(B.mergeTimeFor("qbank", { timestamp: 42 }), 42, "qbank merge time is timestamp");
eq(B.mergeTimeFor("flashcards", { lastReviewed: 42 }), 42, "flashcards merge time is lastReviewed");
eq(B.mergeTimeFor("notes", { updatedAt: 42 }), 42, "notes merge time is updatedAt");
eq(B.mergeTimeFor("annotations", { updatedAt: 42 }), 42, "annotations merge time is updatedAt");
eq(
  B.mergeTimeFor("sessions", { startedAt: 10, completedAt: 20 }),
  20,
  "sessions merge time is completedAt",
);
eq(
  B.mergeTimeFor("sessions", { startedAt: 10, completedAt: 20, updatedAt: 30 }),
  30,
  "sessions post-completion edit stamp outranks completedAt",
);
eq(B.mergeTimeFor("notes", { updatedAt: "junk" }), 0, "non-numeric merge time coerces to 0");
eq(B.HEAVY_SYNC_KINDS, ["annotations", "qbank", "sessions", "notes", "flashcards"], "delta allowlist is exactly the five heavy kinds");
ok(!B.isHeavySyncKind("settings") && !B.isHeavySyncKind("tracker") && !B.isHeavySyncKind("bookmarks"), "settings/tracker/bookmarks never delta");

/* ── first push: no baseline means full, baseline only after ack ───── */

const localNotes = { n1: note("n1", 1000), n2: note("n2", 1000) };
eq(B.planKindPush(localNotes, null).mode, "full", "no baseline (fresh) plans a full push");
eq(
  B.planKindPush(localNotes, null).reason,
  "first",
  "no baseline is a first push, not a ghost",
);
// Upgraded client with existing data and no baseline: same full push.
eq(B.planKindPush(localNotes, B.validateBaseline({ junk: true }, ID_A, "notes")).mode, "full", "corrupt baseline plans a full push");

const noAck = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: null, mode: "full",
  sentRecords: localNotes, ackUpdatedAt: undefined, hasError: false,
});
eq(noAck.baseline, null, "absent updatedAt ack establishes no baseline");
ok(!noAck.clean, "absent ack is not clean");
const errAck = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: null, mode: "full",
  sentRecords: localNotes, ackUpdatedAt: 5000, hasError: true,
});
eq(errAck.baseline, null, "per-kind error establishes no baseline even with a token");
const established = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: null, mode: "full",
  sentRecords: localNotes, ackUpdatedAt: 5000, hasError: false, serverKnown: true,
});
ok(established.clean, "acknowledged full push is clean");
eq(established.baseline.serverUpdatedAt, 5000, "baseline token is the ack token");
eq(sorted(Object.keys(established.baseline.entries)), ["n1", "n2"], "baseline entries are the sent records");

/* ── delta selection: only changed, tombstones included ────────────── */

const pulled = B.baselineFromPull(ID_A, "notes", {
  n1: note("n1", 1000),
  n2: note("n2", 1000),
  n3: note("n3", 1000),
}, 5000);
const editedLocal = {
  n1: note("n1", 1000),
  n2: note("n2", 2000, "edited"),
  n3: { id: "n3", title: "", body: "", updatedAt: 2000, deletedAt: 2000 },
  n4: note("n4", 2000, "new"),
};
const deltaPlan = B.planKindPush(editedLocal, pulled);
eq(deltaPlan.mode, "delta", "valid baseline plans a delta");
eq(sorted(Object.keys(deltaPlan.records)), ["n2", "n3", "n4"], "delta carries edited + tombstone + new, not the untouched record");
eq(deltaPlan.since, 5000, "delta OCC token is the persisted baseline token");

const cleanPlan = B.planKindPush({ n1: note("n1", 1000), n2: note("n2", 1000), n3: note("n3", 1000) }, pulled);
eq(cleanPlan.mode, "clean", "empty diff against a valid baseline is clean (skip the PUT)");

/* ── ghost state never plans an empty delta ────────────────────────── */

eq(
  B.planKindPush({ n1: note("n1", 1000) }, pulled).mode,
  "full",
  "baseline ids missing locally plan a full push (ghost)",
);
eq(B.planKindPush({ n1: note("n1", 1000) }, pulled).reason, "ghost", "missing baseline ids are ghost state");
eq(B.planKindPush({}, pulled).mode, "reconcile", "empty export against a non-empty baseline reconciles (notes ghost guard)");
const zeroToken = { ...pulled, serverUpdatedAt: 0 };
eq(B.planKindPush(editedLocal, zeroToken).mode, "full", "zero server token with entries plans a full push");
const emptyBaseline = B.baselineFromPull(ID_A, "notes", {}, 0);
eq(B.planKindPush({}, emptyBaseline).mode, "clean", "proven-empty both sides is clean");
eq(B.planKindPush(localNotes, emptyBaseline).mode, "full", "local records against an empty baseline push full");
eq(
  B.validateBaseline(pulled, ID_B, "notes"),
  null,
  "another account's baseline does not validate for this account",
);
eq(
  B.validateBaseline(pulled, { accountId: "user-a", apiUrl: "https://other.example.test" }, "notes"),
  null,
  "another instance's baseline does not validate",
);
eq(B.validateBaseline({ ...pulled, v: 2 }, ID_A, "notes"), null, "unknown baseline version is corrupt");
eq(
  B.validateBaseline({ ...pulled, entries: { n1: { hash: "9:x", mergeTime: 1 } } }, ID_A, "notes"),
  null,
  "unknown hash version is corrupt",
);

/* ── ack rule: older-than-baseline sends are never marked clean ────── */

const priorNotes = B.baselineFromPull(ID_A, "notes", { n1: note("n1", 2000, "server") }, 5000);
const olderSend = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: priorNotes, mode: "delta",
  sentRecords: { n1: note("n1", 1000, "stale local") }, ackUpdatedAt: 6000, hasError: false,
});
ok(!olderSend.clean, "older-than-baseline send is not clean despite HTTP 200 + ack");
eq(olderSend.uncleanIds, ["n1"], "the dropped record is named unclean");
eq(
  olderSend.baseline.entries.n1.hash,
  priorNotes.entries.n1.hash,
  "the baseline keeps the server copy's entry, not the dropped send",
);
const olderFull = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: priorNotes, mode: "full",
  sentRecords: { n1: note("n1", 1000, "stale local"), n2: note("n2", 3000) },
  ackUpdatedAt: 6000, hasError: false, serverKnown: true,
});
ok(!olderFull.clean, "full push with an older record is not clean");
eq(
  olderFull.baseline.entries.n1.hash,
  priorNotes.entries.n1.hash,
  "full-push establishment carries the server entry over for the dropped record",
);
ok(Boolean(olderFull.baseline.entries.n2), "the proven record still baselines");

const rollbackAck = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: priorNotes, mode: "delta",
  sentRecords: { n2: note("n2", 3000) }, ackUpdatedAt: 4000, hasError: false,
});
eq(rollbackAck.baseline, null, "an ack token behind the baseline proves nothing (rollback)");

const emptyFullAck = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: null, mode: "full",
  sentRecords: {}, ackUpdatedAt: 5000, hasError: false,
});
eq(emptyFullAck.baseline, null, "empty full push acked with a live token baselines nothing");
ok(!emptyFullAck.clean, "empty full push against a live server is not clean");

/* flashcards counter-merge: equal lastReviewed, differing content */
const priorCards = B.baselineFromPull(ID_A, "flashcards", {
  "deck:card": { ease: 2.5, interval: 3, dueDate: 9, lastReviewed: 2000, reviewCount: 5, correctCount: 3 },
}, 5000);
const counterSend = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "flashcards", prior: priorCards, mode: "delta",
  sentRecords: { "deck:card": { ease: 2.5, interval: 3, dueDate: 9, lastReviewed: 2000, reviewCount: 3, correctCount: 1 } },
  ackUpdatedAt: 6000, hasError: false,
});
ok(!counterSend.clean, "flashcard counter-merge divergence is not marked clean");
const newerReview = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "flashcards", prior: priorCards, mode: "delta",
  sentRecords: { "deck:card": { ease: 2.6, interval: 6, dueDate: 12, lastReviewed: 3000, reviewCount: 6, correctCount: 4 } },
  ackUpdatedAt: 6000, hasError: false,
});
ok(newerReview.clean, "a genuinely newer review baselines clean");

/* ── ghost-partial + establishment into an unknown server ──────────── */

// Baseline knows n1..n3 on the server; the local export lost n2/n3
// (ghost-partial) and edited n1. The full push is acked, but the union
// merge kept n2/n3 server-side: the baseline must carry them and owe a
// pull, never claim the sent subset is the whole server state.
const ghostAdvance = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: pulled, mode: "full",
  sentRecords: { n1: note("n1", 2000, "edited") },
  ackUpdatedAt: 6000, hasError: false, serverKnown: true,
});
ok(!ghostAdvance.clean, "ghost-partial full push is not clean");
ok(ghostAdvance.forcePull, "ghost-partial full push forces a reconcile pull");
eq(
  sorted(Object.keys(ghostAdvance.baseline.entries)),
  ["n1", "n2", "n3"],
  "ghost-partial baseline carries the unsent server entries",
);
eq(
  ghostAdvance.baseline.entries.n2.hash,
  pulled.entries.n2.hash,
  "carried ghost entries keep the server copy's hash",
);
// The forced pull merges n2/n3 back; baseline from that pull is exact
// and the kind is clean again — convergence, not a loop.
const ghostRecovered = B.baselineFromPull(ID_A, "notes", {
  n1: note("n1", 2000, "edited"), n2: note("n2", 1000), n3: note("n3", 1000),
}, 6000);
eq(
  B.planKindPush(
    { n1: note("n1", 2000, "edited"), n2: note("n2", 1000), n3: note("n3", 1000) },
    ghostRecovered,
  ).mode,
  "clean",
  "after the forced pull the ghost kind converges clean",
);

// Establishment into an unknown server state (failed HEAD, failed
// pull, cross-tab first push without OCC): the ack may cover server
// records the push never carried, so nothing baselines and a pull is
// owed. The same push with a proven-empty server establishes clean.
const unknownEstablish = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: null, mode: "full",
  sentRecords: localNotes, ackUpdatedAt: 5000, hasError: false, serverKnown: false,
});
eq(unknownEstablish.baseline, null, "full push into an unknown server establishes no baseline");
ok(!unknownEstablish.clean && unknownEstablish.forcePull, "unknown-server establishment forces a pull");
const unknownAdvance = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: pulled, mode: "full",
  sentRecords: editedLocal, ackUpdatedAt: 6000, hasError: false, serverKnown: false,
});
eq(unknownAdvance.baseline, null, "full push past an unproven server state advances no baseline");
ok(unknownAdvance.forcePull, "unproven full push forces a pull (prior stays at its old token)");

// Ack token 0 with records sent proves nothing was stored.
const zeroAck = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: null, mode: "full",
  sentRecords: localNotes, ackUpdatedAt: 0, hasError: false, serverKnown: true,
});
eq(zeroAck.baseline, null, "ack token 0 with sent records baselines nothing");
ok(!zeroAck.clean && zeroAck.forcePull, "ack token 0 with sent records is unclean and pulls");

// An ack token that did not move proves the merge took nothing new.
const unmovedAck = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: priorNotes, mode: "delta",
  sentRecords: { n1: note("n1", 3000, "newer edit") }, ackUpdatedAt: 5000, hasError: false,
});
ok(!unmovedAck.clean, "an unmoved ack token does not prove a changed record stored");
eq(
  unmovedAck.baseline.entries.n1.hash,
  priorNotes.entries.n1.hash,
  "unmoved ack keeps the prior entry",
);

/* ── sessions ack: both edit time and old-worker rank must clear ───── */

const session = (over) => ({
  id: "s1", startedAt: 100, completedAt: 200, answers: {}, ...over,
});
// Server holds a flag toggle (completedAt 200, updatedAt 900). This
// device deleted the session at 500: the tombstone clears the old
// worker's completedAt rank but not the toggle's edit time, so the
// ack must not mark the deletion clean — the toggle was later.
const toggleBaseline = B.baselineFromPull(ID_A, "sessions", {
  s1: session({ updatedAt: 900, flagged: { q1: true } }),
}, 5000);
const earlyDelete = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "sessions", prior: toggleBaseline, mode: "delta",
  sentRecords: { s1: session({ completedAt: 500, updatedAt: 500, deletedAt: 500 }) },
  ackUpdatedAt: 6000, hasError: false,
});
ok(!earlyDelete.clean, "tombstone older than the server toggle's edit is not ack-clean");
ok(earlyDelete.forcePull, "the losing tombstone forces a pull to converge on the toggle");
// A deletion after the toggle clears both times and baselines clean.
const lateDelete = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "sessions", prior: toggleBaseline, mode: "delta",
  sentRecords: { s1: session({ completedAt: 1000, updatedAt: 1000, deletedAt: 1000 }) },
  ackUpdatedAt: 6000, hasError: false,
});
ok(lateDelete.clean, "tombstone newer than the toggle on both times is ack-clean");
// Reverse: server holds the tombstone (delete at 500); this device
// sends the toggle (edit 900, completedAt 200). An old worker ranks
// completedAt and drops it, so the ack must not claim acceptance.
const tombstoneBaseline = B.baselineFromPull(ID_A, "sessions", {
  s1: session({ completedAt: 500, updatedAt: 500, deletedAt: 500 }),
}, 5000);
const toggleSend = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "sessions", prior: tombstoneBaseline, mode: "delta",
  sentRecords: { s1: session({ updatedAt: 900, flagged: { q1: true } }) },
  ackUpdatedAt: 6000, hasError: false,
});
ok(!toggleSend.clean, "toggle that an old worker would drop is not ack-clean");
ok(toggleSend.forcePull, "the unproven toggle forces a pull");
// A legacy baseline entry without workerTime reads conservatively and
// still validates (old data fixture).
const legacyBaseline = B.validateBaseline({
  v: 1, accountId: ID_A.accountId, apiUrl: ID_A.apiUrl, kind: "sessions",
  serverUpdatedAt: 5000,
  entries: { s1: { hash: B.hashRecord(session({ updatedAt: 900 })), mergeTime: 900 } },
}, ID_A, "sessions");
ok(legacyBaseline !== null, "a pre-workerTime baseline entry still validates");
eq(B.workerTimeFor("sessions", session({ updatedAt: 900 })), 200, "worker time is completedAt, ignoring the edit stamp");
eq(B.mergeTimeFor("sessions", session({ updatedAt: 900 })), 900, "merge time includes the edit stamp");

/* ── unsafe ids never dirty forever or set prototypes ──────────────── */

const poisonedLocal = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"n1":'
  + JSON.stringify(note("n1", 1000)) + "}");
const poisonedPlan = B.planKindPush(
  poisonedLocal,
  B.baselineFromPull(ID_A, "notes", { n1: note("n1", 1000) }, 5000),
);
eq(poisonedPlan.mode, "clean", "unsafe ids are skipped by the diff, not forever-dirty");
eq({}.polluted, undefined, "diffing a __proto__ id does not pollute Object.prototype");
eq(
  Object.keys(B.entriesForRecords("notes", poisonedLocal)),
  ["n1"],
  "unsafe ids get no baseline entry",
);

/* ── failure retains the delta; mid-flight edits stay dirty ────────── */

const failedAdvance = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: pulled, mode: "delta",
  sentRecords: deltaPlan.records, ackUpdatedAt: 6000, hasError: true,
});
eq(failedAdvance.baseline, null, "per-kind error advances nothing");
eq(
  sorted(B.planKindPush(editedLocal, pulled).diff.changedIds),
  ["n2", "n3", "n4"],
  "the same delta is retained after a failed push",
);

const sentSnapshot = { n1: note("n1", 1000), n2: note("n2", 2000, "sent") };
const afterSend = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "notes", prior: null, mode: "full",
  sentRecords: sentSnapshot, ackUpdatedAt: 5000, hasError: false, serverKnown: true,
}).baseline;
const midFlightLocal = { n1: note("n1", 1000), n2: note("n2", 3000, "edited mid-flight") };
eq(
  B.planKindPush(midFlightLocal, afterSend).diff.changedIds,
  ["n2"],
  "a record edited mid-flight hashes differently and stays dirty",
);

/* ── pull baseline: exactly the remote records ─────────────────────── */

const pullBaseline = B.baselineFromPull(ID_A, "notes", { n1: note("n1", 1000) }, 5000);
eq(Object.keys(pullBaseline.entries), ["n1"], "pull baseline entries are exactly the remote records");
eq(
  B.planKindPush({ n1: note("n1", 1000) }, pullBaseline).mode,
  "clean",
  "a pure pulled record is never re-pushed",
);
eq(
  B.planKindPush({ n1: note("n1", 1000), local: note("local", 1000) }, pullBaseline).diff.changedIds,
  ["local"],
  "a local-only record has no baseline entry and stays dirty",
);

/* ── persistence: reload, account isolation, cross-tab, clear ──────── */

await B.saveBaseline(pulled);
const loadedA = await B.loadBaseline(ID_A, "notes");
eq(loadedA.baseline.serverUpdatedAt, 5000, "baseline persists in IndexedDB");
eq(loadedA.corrupt, false, "a stored baseline validates on load");

// Simulated reload: a fresh module instance over the same IndexedDB.
delete require.cache[path.resolve(DIR, "sync-baseline.cjs")];
const B2 = require(path.resolve(DIR, "sync-baseline.cjs"));
const reloaded = await B2.loadBaseline(ID_A, "notes");
eq(reloaded.baseline.entries, pulled.entries, "persisted baseline survives a simulated reload");
eq(
  B2.planKindPush(editedLocal, reloaded.baseline).since,
  5000,
  "post-reload delta carries the persisted OCC token",
);

// Account switch isolation: A's dirty delta is invisible to B; B's first
// push is full; A's baseline is untouched by B's.
eq((await B.loadBaseline(ID_B, "notes")).baseline, null, "account B has no baseline from account A");
eq(B.planKindPush(editedLocal, (await B.loadBaseline(ID_B, "notes")).baseline).mode, "full", "account B's first push is full");
await B.saveBaseline(B.baselineFromPull(ID_B, "notes", { other: note("other", 1000) }, 7000));
eq((await B.loadBaseline(ID_A, "notes")).baseline.serverUpdatedAt, 5000, "account A's baseline is untouched by B's");
eq((await B.loadBaseline(ID_B, "notes")).baseline.serverUpdatedAt, 7000, "account B's baseline is its own");

// Cross-tab: refusing to overwrite a newer baseline.
const newer = { ...pulled, serverUpdatedAt: 9000 };
eq(await B.saveBaseline(newer), "saved", "a newer baseline saves");
eq(await B.saveBaseline(pulled), "refused-newer", "an older baseline refuses to overwrite a newer one");
eq((await B.loadBaseline(ID_A, "notes")).baseline.serverUpdatedAt, 9000, "the newer baseline survived");
eq(await B.saveBaseline(pulled, { allowRegress: true }), "saved", "a proven rollback may regress the baseline");

// Corrupt row under the key reads as corrupt, plans full.
const dbRecord = fake.records.get("osler-db-v1");
const baselineRows = dbRecord.stores.get("syncBaseline").rows;
baselineRows.set(B.baselineKey(ID_A, "qbank"), {
  key: B.baselineKey(ID_A, "qbank"),
  value: { v: 1, accountId: "user-a", apiUrl: ID_A.apiUrl, kind: "qbank", serverUpdatedAt: "soon", entries: {} },
});
const corruptLoad = await B.loadBaseline(ID_A, "qbank");
eq(corruptLoad.baseline, null, "a corrupt stored baseline loads as none");
eq(corruptLoad.corrupt, true, "corruption is reported, not silently trusted");

await B.clearAllBaselines();
eq((await B.loadBaseline(ID_A, "notes")).baseline, null, "clearAllBaselines (logout) drops every baseline");
eq((await B.loadBaseline(ID_B, "notes")).baseline, null, "clearAllBaselines drops other accounts too");

// A save in flight across a clear (logout racing a push completion)
// must not resurrect the previous account's baseline afterwards.
const racingSave = B.saveBaseline(pulled);
const racingClear = B.clearAllBaselines();
eq(await racingSave, "cleared", "a save racing a clear is abandoned, not landed");
await racingClear;
eq((await B.loadBaseline(ID_A, "notes")).baseline, null, "the cleared baseline does not resurrect");

/* ── persistently failing baseline store: the loop still converges ── */

// Simulate the sync loop against a baseline store that refuses every
// read and write (the store is gone): first full push acked clean but
// unpersistable, forced pull refresh likewise, then edits. Before the
// session-memory fallback this looped pull/full/409 forever and never
// went clean; now each cycle proves clean against the memory copy.
{
  const record = fake.records.get("osler-db-v1");
  const baselineStore = record.stores.get("syncBaseline");
  record.stores.delete("syncBaseline");
  try {
    const local = { n1: note("n1", 1000), n2: note("n2", 1000) };
    eq(
      B.planKindPush(local, (await B.loadBaseline(ID_A, "notes")).baseline).mode,
      "full",
      "failing store: first cycle plans a full push",
    );
    const firstAck = B.advanceBaselineAfterPush({
      identity: ID_A, kind: "notes", prior: null, mode: "full",
      sentRecords: local, ackUpdatedAt: 5000, hasError: false, serverKnown: true,
    });
    ok(firstAck.clean, "failing store: the ack itself proves the records");
    eq(await B.saveBaseline(firstAck.baseline), "error", "failing store: the save reports the refusal");
    const sessionBaseline = (await B.loadBaseline(ID_A, "notes")).baseline;
    eq(sessionBaseline?.serverUpdatedAt, 5000, "the unpersistable baseline is kept for the session");
    eq(
      B.planKindPush(local, sessionBaseline).mode,
      "clean",
      "the next cycle proves clean instead of pull/full-push looping",
    );
    // An edit deltas against the session baseline with its OCC token.
    const edited = { n1: note("n1", 2000, "edited"), n2: note("n2", 1000) };
    const delta = B.planKindPush(edited, sessionBaseline);
    eq(delta.mode, "delta", "an edit deltas against the session baseline");
    eq(delta.since, 5000, "the delta OCC token is the session baseline token");
    eq(Object.keys(delta.records), ["n1"], "the delta carries only the edit");
    const deltaAck = B.advanceBaselineAfterPush({
      identity: ID_A, kind: "notes", prior: sessionBaseline, mode: "delta",
      sentRecords: delta.records, ackUpdatedAt: 6000, hasError: false,
    });
    ok(deltaAck.clean, "the delta ack is clean");
    eq(await B.saveBaseline(deltaAck.baseline), "error", "the delta baseline save also refuses");
    eq(
      B.planKindPush(edited, (await B.loadBaseline(ID_A, "notes")).baseline).mode,
      "clean",
      "the edited kind converges clean on the advanced session baseline",
    );
    // A pull refresh against the failing store likewise stands in:
    // pulled records prove clean, a local-only record stays dirty.
    const serverRecords = { n1: note("n1", 2000, "edited"), n2: note("n2", 1000), n3: note("n3", 3000, "remote") };
    eq(
      await B.saveBaseline(B.baselineFromPull(ID_A, "notes", serverRecords, 7000)),
      "error",
      "the pull-refresh save refuses too",
    );
    const pullBaseline = (await B.loadBaseline(ID_A, "notes")).baseline;
    eq(pullBaseline?.serverUpdatedAt, 7000, "the pull baseline is kept for the session");
    eq(B.planKindPush(serverRecords, pullBaseline).mode, "clean", "pulled records prove clean");
    eq(
      B.planKindPush({ ...serverRecords, local: note("local", 4000) }, pullBaseline).diff.changedIds,
      ["local"],
      "a local-only record stays dirty against the session pull baseline",
    );
    // Logout/wipe clear drops the memory copy even with the store down.
    await B.clearAllBaselines();
    eq((await B.loadBaseline(ID_A, "notes")).baseline, null, "clear drops the session baseline");
  } finally {
    record.stores.set("syncBaseline", baselineStore);
  }
  // A sibling tab's persisted newer baseline beats a stale memory copy,
  // and a proven-rollback (allowRegress) save is not won back by memory.
  record.stores.delete("syncBaseline");
  try {
    eq(
      await B.saveBaseline(B.baselineFromPull(ID_A, "notes", { n1: note("n1", 1000) }, 6000)),
      "error",
      "memory copy stashed while the store is down",
    );
  } finally {
    record.stores.set("syncBaseline", baselineStore);
  }
  baselineStore.rows.set(B.baselineKey(ID_A, "notes"), {
    key: B.baselineKey(ID_A, "notes"),
    value: B.baselineFromPull(ID_A, "notes", { n1: note("n1", 1000), n2: note("n2", 1000) }, 9000),
  });
  eq(
    (await B.loadBaseline(ID_A, "notes")).baseline.serverUpdatedAt,
    9000,
    "a persisted sibling baseline newer than memory wins the load",
  );
  eq(
    await B.saveBaseline(B.baselineFromPull(ID_A, "notes", { n1: note("n1", 1000) }, 1000), { allowRegress: true }),
    "saved",
    "a proven rollback saves over the newer row",
  );
  eq(
    (await B.loadBaseline(ID_A, "notes")).baseline.serverUpdatedAt,
    1000,
    "the regressed baseline is not won back by the stale memory copy",
  );
  await B.clearAllBaselines();
}

/* ── real storage: session tombstones + version bump ───────────────── */

const { storage, sessions, notes } = storageMod;
await storage.ensureCacheHydrated();

const sessionRecord = {
  id: "sess-1", packUid: "cardio", packTitle: "Cardio", engine: "bank", mode: "tutor",
  totalQuestions: 10, answeredCount: 10, correctCount: 8, incorrectCount: 2, flaggedCount: 0,
  startedAt: 1000, completedAt: 2000, answers: {}, revealed: {}, flagged: {},
  current: 10, examTimeRemaining: 0,
};
sessions.save(sessionRecord);
const savedOnce = sessions.get("sess-1");
ok(savedOnce.updatedAt >= 2000, "sessions.save stamps updatedAt");
sessions.save({ ...sessionRecord });
eq(sessions.get("sess-1").updatedAt, savedOnce.updatedAt, "identical re-save does not bump the version");
sessions.save({ ...sessionRecord, ratings: { 0: "easy" } });
const editedSession = sessions.get("sess-1");
ok(editedSession.updatedAt > savedOnce.updatedAt, "post-completion edit bumps the version stamp");
eq(editedSession.completedAt, 2000, "post-completion edit does not move completedAt");

// Another device's older edit (same completedAt, lower stamp) loses the
// pull; a newer stamp wins it. This is the convergence the bump buys.
await storage.mergeCloudSnapshot({
  sessions: { records: { "sess-1": { ...sessionRecord, ratings: { 0: "hard" }, updatedAt: editedSession.updatedAt - 1 } } },
});
eq(sessions.get("sess-1").ratings[0], "easy", "pull rejects an older-stamped session edit");
await storage.mergeCloudSnapshot({
  sessions: { records: { "sess-1": { ...sessionRecord, ratings: { 0: "hard" }, updatedAt: editedSession.updatedAt + 1000 } } },
});
eq(sessions.get("sess-1").ratings[0], "hard", "pull accepts a newer-stamped session edit");

sessions.saveActive({ id: "__active__", startedAt: 5000 });
sessions.delete("sess-1");
eq(sessions.list().some((s) => s.id === "sess-1"), false, "deleted session leaves the live list");
ok(sessions.listSync().some((s) => s.id === "sess-1" && s.deletedAt), "listSync carries the tombstone");
const sessionExport = storage.exportSyncSnapshot(["sessions"]).sessions.records;
ok(sessionExport["sess-1"]?.deletedAt, "session tombstone exports for sync (deletion propagates)");
ok(!("__active__" in sessionExport), "the active session never exports");

/* ── real storage: pull-merge transforms stay dirty, pure pulls clean ─ */

const localNote = await notes.save({
  id: "note-1", title: "Local", body: "local words", tags: [], createdAt: 1000, updatedAt: 1000,
});
const remoteNote = { ...localNote, title: "Remote", body: "remote words", updatedAt: localNote.updatedAt + 1000 };
const pureRemoteNote = { id: "note-2", title: "Pure", body: "pulled", tags: [], createdAt: 1000, updatedAt: 1000 };
await storage.mergeCloudSnapshot({
  notes: { records: { "note-1": remoteNote, "note-2": pureRemoteNote } },
  flashcards: {
    records: {
      "deck:card": { ease: 2.5, interval: 3, dueDate: 9, lastReviewed: 1000, reviewCount: 5, correctCount: 3 },
      "deck:pure": { ease: 2.5, interval: 3, dueDate: 9, lastReviewed: 1000, reviewCount: 1, correctCount: 1 },
    },
  },
});
// Local counters move ahead, then a newer remote review arrives: the
// merge keeps the local counter maxima over the remote schedule.
await storage.mergeCloudSnapshot({
  flashcards: {
    records: {
      "deck:card": { ease: 2.6, interval: 6, dueDate: 12, lastReviewed: 2000, reviewCount: 2, correctCount: 1 },
    },
  },
});
const notesBaseline = B.baselineFromPull(ID_A, "notes", { "note-1": remoteNote, "note-2": pureRemoteNote }, 5000);
const notesExport = storage.exportSyncSnapshot(["notes"]).notes.records;
const notesDiff = B.diffAgainstBaseline(notesExport, notesBaseline);
eq(
  notesDiff.changedIds,
  [`note-1::conflict::${localNote.updatedAt}`],
  "note conflict copy stays dirty after pull; pure pulled notes are clean",
);
const cardsBaseline = B.baselineFromPull(ID_A, "flashcards", {
  "deck:card": { ease: 2.6, interval: 6, dueDate: 12, lastReviewed: 2000, reviewCount: 2, correctCount: 1 },
  "deck:pure": { ease: 2.5, interval: 3, dueDate: 9, lastReviewed: 1000, reviewCount: 1, correctCount: 1 },
}, 5000);
const cardsExport = storage.exportSyncSnapshot(["flashcards"]).flashcards.records;
eq(
  B.diffAgainstBaseline(cardsExport, cardsBaseline).changedIds,
  ["deck:card"],
  "flashcard counter-max transform stays dirty after pull; pure pulled cards are clean",
);
eq(cardsExport["deck:card"].reviewCount, 5, "counter maximum survived the pull merge");

/* ── baseline excluded from local snapshots ────────────────────────── */

await B.saveBaseline(pulled);
const snapshot = await storage.snapshotLocal();
ok(!("syncBaseline" in snapshot.stores), "snapshotLocal excludes the baseline store");
await storage.restoreLocal({
  stores: {
    syncBaseline: [{ key: B.baselineKey(ID_A, "notes"), value: pulled }],
  },
  ls: {},
});
// Inspect the live fake database directly: the separately bundled
// modules cache separate IDB connections, so a load through the baseline
// bundle would read the pre-wipe database object the wipe replaced.
const liveBaselineRows = fake.records.get("osler-db-v1").stores.get("syncBaseline").rows;
eq(
  liveBaselineRows.size,
  0,
  "restoreLocal never restores a baseline (invalidated with the wipe)",
);

/* ── annotations: cold cache warm + identity tombstone ─────────────── */

const { annotationsStore } = annotationsMod;
// Seed straight into IndexedDB, bypassing the store's cache: this is a
// device that never opened the reader.
const annotationRows = dbRecord.stores.get("annotations").rows;
const legacyId = "https://osler.test/v1/content/pdf/cardio/ch3.pdf#ink#1";
annotationRows.set(legacyId, {
  key: legacyId,
  value: {
    schema: 1, id: legacyId,
    source: { path: "https://osler.test/v1/content/pdf/cardio/ch3.pdf", kind: "pdf" },
    kind: "ink", anchor: { kind: "ink", page: 1, strokes: [] },
    note: "", createdAt: 1000, updatedAt: 1000,
  },
});
const coldId = "cardio/ch4.pdf#ink#1";
annotationRows.set(coldId, {
  key: coldId,
  value: {
    schema: 1, id: coldId,
    source: { path: "cardio/ch4.pdf", kind: "pdf" },
    kind: "ink", anchor: { kind: "ink", page: 1, strokes: [] },
    note: "", createdAt: 1000, updatedAt: 1000,
  },
});
eq(annotationsStore.exportRecords(), {}, "cold annotations cache exports empty (the ghost the warm prevents)");
await annotationsStore.ready();
const warmed = annotationsStore.exportRecords();
ok(Boolean(warmed[coldId]), "annotationsStore.ready() warms the cache before export");
ok(Boolean(warmed["cardio/ch3.pdf#ink#1"]), "identity migration moves the record onto its file path");
ok(
  Boolean(warmed[legacyId]?.deletedAt),
  "identity migration leaves a tombstone for the old id (no hard delete)",
);
ok(
  warmed[legacyId].updatedAt > 1000,
  "the old-id tombstone outranks the live record other devices hold",
);

/* ── tombstone clock skew: a mutation outranks the stamp it replaces ── */

// A record stamped by a device whose clock runs ahead must still be
// deletable and editable from a device whose clock is behind it (or in
// the same millisecond): a plain Date.now() stamp loses the merge, so
// the deletion resurrects and the edit reverts on the next pull. Each
// case seeds the future-stamped record the way a pull/import would,
// acts on it locally, then merges the old record back and checks the
// local action survived. Bookmarks/video already step their counters
// past the stamp they must outrank; this pins the same rule for notes,
// highlights (article + annotation marks), sessions, note folders,
// qbank progress, flashcard reviews and tracker records.
{
  const { articleHighlights, flashcardReview, noteFolders, tracker } = storageMod;
  const future = Date.now() + 60_000;
  const skewNote = (id, at, extra = {}) => ({
    id, title: id, body: "fast clock", tags: [], createdAt: at - 1000, updatedAt: at, ...extra,
  });
  const noteById = (id) => notes.listSync().find((n) => n.id === id);

  // Notes: delete, edit, bulk delete, bulk move and revive.
  await storage.mergeCloudSnapshot({ notes: { records: { "skew-del": skewNote("skew-del", future) } } });
  await notes.delete("skew-del");
  ok(noteById("skew-del")?.deletedAt > future, "note tombstone steps past a future-stamped live note");
  eq(noteById("skew-del")?.updatedAt, noteById("skew-del")?.deletedAt, "note tombstone ranks by its deletedAt stamp");
  await storage.mergeCloudSnapshot({ notes: { records: { "skew-del": skewNote("skew-del", future) } } });
  eq(await notes.get("skew-del"), null, "merging the future live note back does not resurrect the deletion");

  await storage.mergeCloudSnapshot({ notes: { records: { "skew-edit": skewNote("skew-edit", future) } } });
  const editedNote = await notes.save({ ...skewNote("skew-edit", future), body: "edited here" });
  ok(editedNote.updatedAt > future, "note edit steps past the future stamp it replaces");
  await storage.mergeCloudSnapshot({ notes: { records: { "skew-edit": skewNote("skew-edit", future) } } });
  eq((await notes.get("skew-edit"))?.body, "edited here", "merging the old future note back does not revert the edit");

  await storage.mergeCloudSnapshot({
    notes: { records: { "skew-bulk-1": skewNote("skew-bulk-1", future), "skew-bulk-2": skewNote("skew-bulk-2", future + 5) } },
  });
  await notes.deleteMany(["skew-bulk-1", "skew-bulk-2"]);
  ok(noteById("skew-bulk-1")?.deletedAt > future, "bulk note tombstone steps past its future stamp");
  ok(noteById("skew-bulk-2")?.deletedAt > future + 5, "each bulk tombstone steps past its own record, not a shared now");

  await storage.mergeCloudSnapshot({ notes: { records: { "skew-move": skewNote("skew-move", future) } } });
  await notes.saveMany([{ ...skewNote("skew-move", future), folderId: "somewhere" }]);
  ok(noteById("skew-move")?.updatedAt > future, "bulk note move steps past the future stamp it replaces");

  await storage.mergeCloudSnapshot({
    notes: { records: { "skew-revive": skewNote("skew-revive", future, { body: "", deletedAt: future }) } },
  });
  const revivedNote = await notes.save({ ...skewNote("skew-revive", future), body: "back again" });
  ok(revivedNote.updatedAt > future, "reviving a future-stamped note tombstone steps past it");
  eq((await notes.get("skew-revive"))?.body, "back again", "the revived note reads live");

  // Folders: delete (with re-homed child + member note), rename, revive.
  const skewFolder = (id, at, extra = {}) => ({
    id, name: id, parentId: null, createdAt: at - 1000, updatedAt: at, ...extra,
  });
  await storage.importData({
    osler_note_folders: [
      skewFolder("skew-parent", future),
      skewFolder("skew-kid", future + 7, { parentId: "skew-parent" }),
      skewFolder("skew-rename", future),
      skewFolder("skew-folder-revive", future, { deletedAt: future }),
    ],
  });
  await storage.mergeCloudSnapshot({
    notes: { records: { "skew-member": skewNote("skew-member", future + 9, { folderId: "skew-parent" }) } },
  });
  await noteFolders.delete("skew-parent");
  const folderById = (id) => noteFolders.listSync().find((f) => f.id === id);
  ok(folderById("skew-parent")?.deletedAt > future, "folder tombstone steps past a future-stamped live folder");
  eq(folderById("skew-kid")?.parentId, null, "deleting a folder re-homes its child");
  ok(folderById("skew-kid")?.updatedAt > future + 7, "the re-homed child steps past its own future stamp");
  eq(noteById("skew-member")?.folderId, null, "deleting a folder unfiles its member notes");
  ok(noteById("skew-member")?.updatedAt > future + 9, "the unfiled member note steps past its own future stamp");
  await storage.importData({ osler_note_folders: [skewFolder("skew-parent", future)] });
  eq(await noteFolders.get("skew-parent"), null, "importing the future live folder back does not resurrect it");

  const renamed = await noteFolders.save({ ...skewFolder("skew-rename", future), name: "renamed here" });
  ok(renamed.updatedAt > future, "folder rename steps past the future stamp it replaces");
  await storage.importData({ osler_note_folders: [skewFolder("skew-rename", future)] });
  eq((await noteFolders.get("skew-rename"))?.name, "renamed here", "importing the old future folder back does not revert the rename");

  const revivedFolder = await noteFolders.save(skewFolder("skew-folder-revive", future));
  ok(revivedFolder.updatedAt > future, "reviving a future-stamped folder tombstone steps past it");
  ok(Boolean(await noteFolders.get("skew-folder-revive")), "the revived folder reads live");

  // Article highlights: remove one, clear all. The live item ranks by
  // its createdAt, so the tombstone must step past that, not past now.
  const skewHl = (id, at) => ({
    id, color: "#f2b01e", text: "marked", target: "body", ranges: [],
    createdAt: new Date(at).toISOString(),
  });
  await storage.mergeCloudSnapshot({
    articleHighlights: { records: { "skew.md": [skewHl("hl-skew-1", future)] } },
  });
  eq(articleHighlights.get("skew.md").length, 1, "future-stamped highlight pulls in live");
  articleHighlights.save("skew.md", []);
  const hlTombstone = storage.exportArticleHighlights()["skew.md"]?.find((h) => h.id === "hl-skew-1");
  ok(hlTombstone?.deletedAt > future, "highlight tombstone steps past the future createdAt it removes");
  await storage.mergeCloudSnapshot({
    articleHighlights: { records: { "skew.md": [skewHl("hl-skew-1", future)] } },
  });
  eq(articleHighlights.get("skew.md").length, 0, "merging the future live highlight back does not resurrect it");

  await storage.mergeCloudSnapshot({
    articleHighlights: { records: { "skew-clear.md": [skewHl("hl-skew-2", future)] } },
  });
  articleHighlights.clear("skew-clear.md");
  const clearedTombstone = storage.exportArticleHighlights()["skew-clear.md"]?.find((h) => h.id === "hl-skew-2");
  ok(clearedTombstone?.deletedAt > future, "clearing highlights tombstones past each future createdAt");

  // Sessions: delete and post-completion edit (already stepped; pin it).
  const skewSession = {
    ...sessionRecord, id: "sess-skew", startedAt: future - 1000, completedAt: future, updatedAt: future,
  };
  await storage.mergeCloudSnapshot({ sessions: { records: { "sess-skew": skewSession } } });
  sessions.delete("sess-skew");
  const sessionTombstone = sessions.listSync().find((s) => s.id === "sess-skew");
  ok(sessionTombstone?.deletedAt > future, "session tombstone steps past a future-stamped session");
  await storage.mergeCloudSnapshot({ sessions: { records: { "sess-skew": skewSession } } });
  eq(sessions.get("sess-skew"), null, "merging the future live session back does not resurrect it");

  const skewSessionEdit = { ...sessionRecord, id: "sess-skew-edit", startedAt: future - 1000, completedAt: future, updatedAt: future };
  await storage.mergeCloudSnapshot({ sessions: { records: { "sess-skew-edit": skewSessionEdit } } });
  sessions.save({ ...skewSessionEdit, ratings: { 0: "easy" } });
  ok(sessions.get("sess-skew-edit")?.updatedAt > future, "session edit steps past the future stamp it replaces");

  // Annotation marks (highlight/ink/note records): remove and note edit.
  const skewMark = (id, at, extra = {}) => ({
    schema: 1, id, source: { path: "cardio/skew.pdf", kind: "pdf" },
    kind: "highlight", anchor: { kind: "rects", page: 1, rects: [1, 2, 3, 4] },
    color: "#f2b01e", note: "", createdAt: at - 1000, updatedAt: at, ...extra,
  });
  await annotationsStore.mergeRecords({ "skew-mark": skewMark("skew-mark", future) });
  await annotationsStore.remove("skew-mark");
  ok(
    annotationsStore.exportRecords()["skew-mark"]?.deletedAt > future,
    "annotation tombstone steps past a future-stamped mark",
  );
  await annotationsStore.mergeRecords({ "skew-mark": skewMark("skew-mark", future) });
  ok(
    Boolean(annotationsStore.exportRecords()["skew-mark"]?.deletedAt),
    "merging the future live mark back does not resurrect it",
  );

  await annotationsStore.mergeRecords({ "skew-mark-note": skewMark("skew-mark-note", future) });
  const notedMark = await annotationsStore.updateNote("skew-mark-note", "words here");
  ok(notedMark?.updatedAt > future, "annotation note edit steps past the future stamp it replaces");

  await annotationsStore.mergeRecords({
    "skew-mark-revive": skewMark("skew-mark-revive", future, { deletedAt: future }),
  });
  const revivedMark = await annotationsStore.save({
    id: "skew-mark-revive", kind: "highlight",
    source: { path: "cardio/skew.pdf", kind: "pdf" },
    anchor: { kind: "rects", page: 1, rects: [1, 2, 3, 4] }, color: "#f2b01e",
  });
  ok(revivedMark.updatedAt > future, "re-saving a mark over its future tombstone steps past it");
  ok(
    !annotationsStore.exportRecords()["skew-mark-revive"]?.deletedAt,
    "the re-saved mark reads live",
  );

  // QBank progress: re-answer, unflag, revive over a reset tombstone,
  // then a full clear. Merges rank by `timestamp`.
  const skewAnswer = (qid, at, extra = {}) => ({
    uid: "skew-pack", qid, engine: "quiz", selected: 1, correct: true,
    flagged: false, timestamp: at, attempts: 1, correctCount: 1,
    firstAttemptCorrect: true, firstAttemptAt: at - 1000, ...extra,
  });
  await storage.mergeCloudSnapshot({ qbank: { records: { "skew-pack:q1": skewAnswer("q1", future) } } });
  storage.recordAnswer("skew-pack", "q1", "quiz", { selected: 2, correct: false });
  ok(storage.getRecord("skew-pack", "q1")?.timestamp > future, "re-answer steps past the future stamp it replaces");
  await storage.mergeCloudSnapshot({ qbank: { records: { "skew-pack:q1": skewAnswer("q1", future) } } });
  eq(
    [storage.getRecord("skew-pack", "q1")?.correct, storage.getRecord("skew-pack", "q1")?.selected],
    [false, 2],
    "merging the old future answer back does not revert the re-answer",
  );

  await storage.mergeCloudSnapshot({
    qbank: { records: { "skew-pack:q2": skewAnswer("q2", future, { flagged: true, everFlagged: future }) } },
  });
  storage.setFlagged("skew-pack", "q2", "quiz", false);
  ok(storage.getRecord("skew-pack", "q2")?.timestamp > future, "unflag steps past the future stamp it replaces");
  await storage.mergeCloudSnapshot({
    qbank: { records: { "skew-pack:q2": skewAnswer("q2", future, { flagged: true, everFlagged: future }) } },
  });
  eq(storage.getRecord("skew-pack", "q2")?.flagged, false, "merging the old future flag back does not re-flag");

  await storage.mergeCloudSnapshot({
    qbank: { records: { "skew-pack:q3": skewAnswer("q3", future, { deletedAt: future }) } },
  });
  eq(storage.getRecord("skew-pack", "q3"), null, "future progress tombstone pulls in deleted");
  storage.recordAnswer("skew-pack", "q3", "quiz", { selected: 0, correct: true });
  ok(storage.getRecord("skew-pack", "q3")?.timestamp > future, "answering over a future reset tombstone steps past it");
  await storage.mergeCloudSnapshot({
    qbank: { records: { "skew-pack:q3": skewAnswer("q3", future, { deletedAt: future }) } },
  });
  ok(Boolean(storage.getRecord("skew-pack", "q3")), "merging the future reset tombstone back does not re-delete the answer");

  await storage.mergeCloudSnapshot({
    qbank: { records: { "skew-pack:q4": skewAnswer("q4", future), "skew-pack:q5": skewAnswer("q5", future + 5) } },
  });
  await storage.clearAll();
  const clearedProgress = storage.exportProgressRecords();
  ok(clearedProgress["skew-pack:q4"]?.deletedAt > future, "progress clear tombstone steps past its future stamp");
  ok(
    clearedProgress["skew-pack:q5"]?.deletedAt > future + 5,
    "each progress clear tombstone steps past its own record, not a shared now",
  );
  await storage.mergeCloudSnapshot({
    qbank: { records: { "skew-pack:q4": skewAnswer("q4", future), "skew-pack:q5": skewAnswer("q5", future + 5) } },
  });
  eq(
    [storage.getRecord("skew-pack", "q4"), storage.getRecord("skew-pack", "q5")],
    [null, null],
    "merging the future live answers back does not resurrect cleared progress",
  );

  // Flashcard reviews: review, undo (restore + first-review tombstone),
  // deck reset and full reset. Merges rank by `lastReviewed`. The review
  // case stamps a month ahead so the due date can prove it stays anchored
  // to real now instead of inheriting the stepped version stamp.
  const farFuture = Date.now() + 30 * 86_400_000;
  const skewCard = (at, extra = {}) => ({
    ease: 2.5, interval: 3, dueDate: at, lastReviewed: at,
    reviewCount: 5, correctCount: 3, reps: 5, lapses: 2, relearnStep: 0, ...extra,
  });
  await storage.mergeCloudSnapshot({ flashcards: { records: { "deck-skew:c1": skewCard(farFuture) } } });
  const reviewed = flashcardReview.recordReview("deck-skew", "c1", "good");
  ok(reviewed.record.lastReviewed > farFuture, "flashcard review steps past the future stamp it replaces");
  ok(reviewed.record.dueDate < farFuture, "the due date stays anchored to real now, not the stepped stamp");
  await storage.mergeCloudSnapshot({ flashcards: { records: { "deck-skew:c1": skewCard(farFuture) } } });
  eq(
    flashcardReview.getAll()["deck-skew:c1"]?.interval,
    reviewed.record.interval,
    "merging the old future card back does not revert the review schedule",
  );

  await storage.mergeCloudSnapshot({ flashcards: { records: { "deck-skew:c2": skewCard(future) } } });
  const undone = flashcardReview.recordReview("deck-skew", "c2", "good");
  flashcardReview.revertReview("deck-skew", "c2", undone.previous);
  const restoredCard = flashcardReview.getAll()["deck-skew:c2"];
  ok(restoredCard?.lastReviewed > undone.record.lastReviewed, "undo stamps past the review it replaces");
  eq(restoredCard?.interval, undone.previous.interval, "undo restores the previous schedule");
  await storage.mergeCloudSnapshot({ flashcards: { records: { "deck-skew:c2": undone.record } } });
  eq(
    flashcardReview.getAll()["deck-skew:c2"]?.interval,
    undone.previous.interval,
    "merging the undone review back does not undo the undo",
  );

  // Same undo on an ordinary clock: the restored record is older than
  // the review it replaces, so verbatim restore loses to a synced copy
  // of that review on the next pull even with no skew at all.
  await storage.mergeCloudSnapshot({
    flashcards: { records: { "deck-skew:c2b": skewCard(Date.now() - 10_000) } },
  });
  const undonePlain = flashcardReview.recordReview("deck-skew", "c2b", "good");
  flashcardReview.revertReview("deck-skew", "c2b", undonePlain.previous);
  ok(
    flashcardReview.getAll()["deck-skew:c2b"]?.lastReviewed > undonePlain.record.lastReviewed,
    "undo stamps past the review it replaces on an ordinary clock too",
  );
  await storage.mergeCloudSnapshot({ flashcards: { records: { "deck-skew:c2b": undonePlain.record } } });
  eq(
    flashcardReview.getAll()["deck-skew:c2b"]?.interval,
    undonePlain.previous.interval,
    "merging a synced copy of the undone review back does not undo the undo",
  );

  const firstReview = flashcardReview.recordReview("deck-skew", "c3", "good");
  flashcardReview.revertReview("deck-skew", "c3", firstReview.previous);
  const firstTombstone = flashcardReview.getAll()["deck-skew:c3"];
  ok(firstTombstone?.deletedAt > firstReview.record.lastReviewed, "undoing a first review tombstones past that review");
  await storage.mergeCloudSnapshot({ flashcards: { records: { "deck-skew:c3": firstReview.record } } });
  ok(
    Boolean(flashcardReview.getAll()["deck-skew:c3"]?.deletedAt),
    "merging the undone first review back does not resurrect it",
  );

  await storage.mergeCloudSnapshot({
    flashcards: { records: { "deck-skew2:c4": skewCard(future), "deck-skew2:c5": skewCard(future + 5) } },
  });
  await flashcardReview.clearDeck("deck-skew2", ["c4", "c5"]);
  ok(flashcardReview.getAll()["deck-skew2:c4"]?.deletedAt > future, "deck reset tombstone steps past its future stamp");
  ok(
    flashcardReview.getAll()["deck-skew2:c5"]?.deletedAt > future + 5,
    "each deck reset tombstone steps past its own card, not a shared now",
  );
  await storage.mergeCloudSnapshot({
    flashcards: { records: { "deck-skew2:c4": skewCard(future), "deck-skew2:c5": skewCard(future + 5) } },
  });
  ok(
    Boolean(flashcardReview.getAll()["deck-skew2:c4"]?.deletedAt) &&
      Boolean(flashcardReview.getAll()["deck-skew2:c5"]?.deletedAt),
    "merging the future live cards back does not resurrect a reset deck",
  );

  await storage.mergeCloudSnapshot({ flashcards: { records: { "deck-skew3:c6": skewCard(future) } } });
  await flashcardReview.clearAll();
  ok(flashcardReview.getAll()["deck-skew3:c6"]?.deletedAt > future, "full flashcard reset steps past each future stamp");

  // Tracker records: edit and board+card delete through the put seam the
  // store mutators stamp with plain now. Merges rank by `updatedAt`.
  const skewBoard = {
    id: "bd-skew", type: "board", title: "fast clock", subjects: [], fields: [],
    prefs: { groupBy: "status", view: "kanban" }, createdAt: future - 1000, updatedAt: future,
  };
  const skewItem = (id, at, extra = {}) => ({
    id, type: "item", boardId: "bd-skew", title: "fast clock", status: "not_started",
    subjectId: null, fieldValues: {}, dueDate: null, todos: [], links: [], notes: "",
    createdAt: at - 1000, updatedAt: at, ...extra,
  });
  await storage.mergeCloudSnapshot({
    tracker: { records: { "bd-skew": skewBoard, "it-skew": skewItem("it-skew", future), "it-skew-del": skewItem("it-skew-del", future + 5) } },
  });
  await tracker.put({ ...tracker.record("it-skew"), title: "edited here", updatedAt: Date.now() });
  ok(tracker.record("it-skew")?.updatedAt > future, "tracker edit steps past the future stamp it replaces");
  eq(
    tracker.takeDirty()["it-skew"],
    tracker.record("it-skew")?.updatedAt,
    "the dirty queue carries the stepped tracker stamp",
  );
  await storage.mergeCloudSnapshot({ tracker: { records: { "it-skew": skewItem("it-skew", future) } } });
  eq(tracker.record("it-skew")?.title, "edited here", "merging the old future card back does not revert the edit");

  await tracker.putMany([
    { ...tracker.record("bd-skew"), deletedAt: Date.now(), updatedAt: Date.now() },
    { ...tracker.record("it-skew-del"), deletedAt: Date.now(), updatedAt: Date.now() },
  ]);
  ok(tracker.record("bd-skew")?.deletedAt > future, "tracker board tombstone steps past its future stamp");
  ok(
    tracker.record("it-skew-del")?.deletedAt > future + 5,
    "each tracker tombstone steps past its own record, not a shared now",
  );
  await storage.mergeCloudSnapshot({
    tracker: { records: { "bd-skew": skewBoard, "it-skew-del": skewItem("it-skew-del", future + 5) } },
  });
  ok(
    tracker.record("bd-skew")?.deletedAt != null && tracker.record("it-skew-del")?.deletedAt != null,
    "merging the future live board/card back does not resurrect the deletion",
  );

  await tracker.put(skewItem("it-skew-new", 1000, { boardId: "bd-other", title: "brand new" }));
  eq(tracker.record("it-skew-new")?.updatedAt, 1000, "a brand-new tracker record keeps the stamp it was created with");
}

/* ── account-conflict gate: guest and differing marker both block ──── */

eq(gateMod.accountConflictGate(null, "user-b"), "pending-check", "guest (no marker) has not cleared the conflict check");
ok(gateMod.syncBlockedByAccountConflict(null, "user-b"), "guest data blocks sync until the check clears");
eq(gateMod.accountConflictGate("user-a", "user-b"), "conflict", "a different account's marker is an unresolved conflict");
ok(gateMod.syncBlockedByAccountConflict("user-a", "user-b"), "a differing marker blocks pushes and merge-pulls");
eq(gateMod.accountConflictGate("user-b", "user-b"), "clear", "the marker naming this account clears the gate");
ok(!gateMod.syncBlockedByAccountConflict("user-b", "user-b"), "a cleared gate lets sync run");

// Mid-flight re-check (ticket flush, settings pull): work captured
// under one identity proceeds only while that identity is still
// signed in and its gate is still clear.
ok(
  gateMod.capturedIdentityMayProceed({ capturedUserId: "user-a", currentUserId: "user-a", marker: "user-a" }),
  "same identity + clear gate may proceed",
);
ok(
  !gateMod.capturedIdentityMayProceed({ capturedUserId: "user-a", currentUserId: "user-a", marker: "user-b" }),
  "same identity but the gate closed mid-flight may not proceed",
);
ok(
  !gateMod.capturedIdentityMayProceed({ capturedUserId: "user-a", currentUserId: "user-b", marker: "user-b" }),
  "an account switch mid-flight aborts even when the new gate is clear",
);
ok(
  !gateMod.capturedIdentityMayProceed({ capturedUserId: "user-a", currentUserId: null, marker: "user-a" }),
  "a sign-out mid-flight aborts account work",
);
ok(
  !gateMod.capturedIdentityMayProceed({ capturedUserId: null, currentUserId: "user-a", marker: "user-a" }),
  "a guest signing in mid-flight aborts guest work",
);
ok(
  gateMod.capturedIdentityMayProceed({ capturedUserId: null, currentUserId: null, marker: "user-a" }),
  "a guest who stays a guest may proceed (no gate)",
);

// Marker-never-written paths must not deadlock the gate: a refused
// marker write is a retry (check) or a kept prompt (resolution),
// never a clearance, and the marker is only written when the check
// actually clears.
let markerWrites = 0;
eq(
  gateMod.settleConflictCheck({ conflict: true, writeMarker: () => { markerWrites++; return true; } }),
  "prompt",
  "a real conflict prompts",
);
eq(markerWrites, 0, "the marker is not written while a conflict is owed");
eq(
  gateMod.settleConflictCheck({ conflict: false, writeMarker: () => { markerWrites++; return true; } }),
  "cleared",
  "no conflict + landed marker clears the gate",
);
eq(
  gateMod.settleConflictCheck({ conflict: false, writeMarker: () => false }),
  "retry-check",
  "no conflict + refused marker write retries the check instead of clearing",
);
eq(gateMod.settleConflictResolution(() => true), "cleared", "a resolution with a landed marker clears");
eq(
  gateMod.settleConflictResolution(() => false),
  "keep-prompt",
  "a resolution with a refused marker write keeps the prompt up",
);
eq(gateMod.CONFLICT_CHECK_RETRY_MS, 30_000, "the unsettled-check retry cadence is 30s");
ok(new gateMod.AccountMarkerWriteError() instanceof Error, "marker-write failure is a typed error for the dialog");

// The real claim path: guest-scoped settings move only after the gate
// clears, and claiming never writes the marker itself.
const localStore = fake.localStorage;
localStore.removeItem("osler-last-cloud-user-id");
storageMod.setActiveAccountScope("user-b");
await storageMod.settings.set("support-ticket-receipts::account:guest", "receipt-1");
await storageMod.claimGuestScopedSettings(["support-ticket-receipts"]);
eq(
  await storageMod.settings.get("support-ticket-receipts::account:guest"),
  "receipt-1",
  "guest settings are not claimed before the conflict check clears",
);
eq(localStore.getItem("osler-last-cloud-user-id"), null, "claiming does not write the conflict marker");
localStore.setItem("osler-last-cloud-user-id", "user-a");
await storageMod.claimGuestScopedSettings(["support-ticket-receipts"]);
eq(
  await storageMod.settings.get("support-ticket-receipts::account:user:user-b"),
  null,
  "guest settings are not claimed into a different account during a conflict",
);
localStore.setItem("osler-last-cloud-user-id", "user-b");
await storageMod.claimGuestScopedSettings(["support-ticket-receipts"]);
eq(
  await storageMod.settings.get("support-ticket-receipts::account:user:user-b"),
  "receipt-1",
  "guest settings claim once the gate clears (guest-upgrade flow preserved)",
);
storageMod.setActiveAccountScope(null);

/* ── equal-timestamp divergence converges, never ping-pongs ────────── */

// Old-client session edit: same completedAt, no updatedAt stamp. The
// worker accepted it on the equal-ts tie-break; the pull must too, or
// the baseline refreshes to the edit and the scan re-pushes stale.
const eqSessionLocal = { ...sessionRecord, id: "sess-eq", ratings: { 0: "easy" } };
delete eqSessionLocal.updatedAt;
await storage.mergeCloudSnapshot({ sessions: { records: { "sess-eq": eqSessionLocal } } });
const eqSessionRemote = { ...eqSessionLocal, ratings: { 0: "hard" } };
await storage.mergeCloudSnapshot({ sessions: { records: { "sess-eq": eqSessionRemote } } });
eq(sessions.get("sess-eq").ratings[0], "hard", "equal-version remote session edit wins the pull");
const eqSessionBaseline = B.baselineFromPull(ID_A, "sessions", { "sess-eq": eqSessionRemote }, 6000);
eq(
  B.diffAgainstBaseline(
    { "sess-eq": storage.exportSyncSnapshot(["sessions"]).sessions.records["sess-eq"] },
    eqSessionBaseline,
  ).changedIds,
  [],
  "the accepted equal-ts edit is clean against its baseline (no re-push)",
);

// Flashcards at equal lastReviewed: incoming schedule, counter maxima,
// then one unclean ack + pull converges instead of looping.
await storage.mergeCloudSnapshot({
  flashcards: {
    records: {
      "deck:eq": { ease: 2.5, interval: 3, dueDate: 9, lastReviewed: 1000, reviewCount: 5, correctCount: 3 },
    },
  },
});
const eqCardRemote = { ease: 2.6, interval: 6, dueDate: 12, lastReviewed: 1000, reviewCount: 2, correctCount: 1 };
await storage.mergeCloudSnapshot({ flashcards: { records: { "deck:eq": eqCardRemote } } });
const eqCardLocal = storage.exportSyncSnapshot(["flashcards"]).flashcards.records["deck:eq"];
eq(eqCardLocal.ease, 2.6, "equal-lastReviewed remote schedule wins the pull");
eq(eqCardLocal.reviewCount, 5, "equal-lastReviewed counters still max-merge");
const eqCardBaseline = B.baselineFromPull(ID_A, "flashcards", { "deck:eq": eqCardRemote }, 6000);
const eqCardAdvance = B.advanceBaselineAfterPush({
  identity: ID_A, kind: "flashcards", prior: eqCardBaseline, mode: "delta",
  sentRecords: { "deck:eq": eqCardLocal }, ackUpdatedAt: 7000, hasError: false,
});
ok(!eqCardAdvance.clean && eqCardAdvance.forcePull, "counter-merged card stays unclean until the pull proves it");
const eqCardRecovered = B.baselineFromPull(ID_A, "flashcards", { "deck:eq": eqCardLocal }, 7000);
eq(
  B.diffAgainstBaseline({ "deck:eq": eqCardLocal }, eqCardRecovered).changedIds,
  [],
  "after the forced pull the equal-ts card converges clean",
);

// Annotations at equal updatedAt: incoming wins when content differs.
await annotationsStore.mergeRecords({
  "eq-ink": {
    schema: 1, id: "eq-ink", source: { path: "cardio/ch9.pdf", kind: "pdf" },
    kind: "note", anchor: { kind: "note", page: 1 }, note: "local",
    createdAt: 1000, updatedAt: 1000,
  },
});
await annotationsStore.mergeRecords({
  "eq-ink": {
    schema: 1, id: "eq-ink", source: { path: "cardio/ch9.pdf", kind: "pdf" },
    kind: "note", anchor: { kind: "note", page: 1 }, note: "remote",
    createdAt: 1000, updatedAt: 1000,
  },
});
eq(
  annotationsStore.exportRecords()["eq-ink"]?.note,
  "remote",
  "equal-updatedAt remote annotation wins the merge",
);

/* ── annotations generation guard: wipe mid-load resurrects nothing ── */

{
  const genStore = annotationsGenMod.annotationsStore;
  const rows = fake.records.get("osler-db-v1").stores.get("annotations").rows;
  const genLegacyId = "https://osler.test/v1/content/pdf/cardio/ch7.pdf#ink#1";
  rows.set(genLegacyId, {
    key: genLegacyId,
    value: {
      schema: 1, id: genLegacyId,
      source: { path: "https://osler.test/v1/content/pdf/cardio/ch7.pdf", kind: "pdf" },
      kind: "ink", anchor: { kind: "ink", page: 1, strokes: [] },
      note: "", createdAt: 1000, updatedAt: 1000,
    },
  });
  // Start the load (which would migrate + tombstone), then wipe before
  // it resumes: no migration write may land and the cache stays empty.
  const loading = genStore.ready();
  annotationsGenMod.localCacheRegistry.resetAll();
  await loading;
  eq(genStore.exportRecords(), {}, "a load racing a wipe does not refill the cache");
  ok(!rows.has("cardio/ch7.pdf#ink#1"), "a load racing a wipe writes no migrated record");
  ok(!rows.get(genLegacyId)?.value?.deletedAt, "a load racing a wipe writes no tombstone");
  // A merge racing a wipe likewise writes nothing.
  const merging = genStore.mergeRecords({
    "gen-ink": {
      schema: 1, id: "gen-ink", source: { path: "cardio/ch8.pdf", kind: "pdf" },
      kind: "note", anchor: { kind: "note", page: 1 }, note: "x",
      createdAt: 1000, updatedAt: 1000,
    },
  });
  annotationsGenMod.localCacheRegistry.resetAll();
  eq(await merging, false, "a merge racing a wipe reports no change");
  ok(!rows.has("gen-ink"), "a merge racing a wipe writes nothing");
  eq(genStore.exportRecords(), {}, "a merge racing a wipe does not refill the cache");
}

/* ── settings merge: mayProceed re-check at the writes ─────────────── */

// The settings pull checks identity after its fetch, but
// mergeCloudSnapshot awaits other sections before the settings loop
// writes the unscoped keys — that await is a switch window. The
// mayProceed callback must be consulted at the settings writes, not
// on entry: flip it after the merge has started (while it is parked
// on its first await) and the previous account's settings must not
// land.
{
  let identityCurrent = true;
  const merging = storage.mergeCloudSnapshot(
    { settings: { records: { "cloud-sync-enabled": "false" } } },
    { mayProceed: () => identityCurrent },
  );
  identityCurrent = false;
  await merging;
  eq(
    await storageMod.settings.get("cloud-sync-enabled"),
    null,
    "an account switch during the merge's awaits keeps the previous account's settings out",
  );
  identityCurrent = true;
  await storage.mergeCloudSnapshot(
    { settings: { records: { "cloud-sync-enabled": "false" } } },
    { mayProceed: () => identityCurrent },
  );
  eq(
    await storageMod.settings.get("cloud-sync-enabled"),
    "false",
    "the settings merge lands while the captured identity is still current",
  );
  // Callers that pass no callback (full-snapshot merges for the live
  // session) are unaffected.
  await storage.mergeCloudSnapshot({
    settings: { records: { "cloud-sync-enabled": "true" } },
  });
  eq(
    await storageMod.settings.get("cloud-sync-enabled"),
    "true",
    "a merge without mayProceed still applies settings",
  );
}

/* ── daily goal range at the sync/import/export boundaries ─────────── */

// The goal range (5..500) lives at the storage boundary, but the merge
// used to spread the incoming value straight into the cache and store:
// a goal synced from an older device that saved 1000 showed 1000 on
// every screen the range was meant to protect, and re-exported as 1000.
{
  const goalKey = storageMod.DAILY_GOAL_SETTINGS_KEY;
  await storage.mergeCloudSnapshot({ settings: { records: { [goalKey]: { target: 1000 } } } });
  eq(storageMod.dailyGoal.getSync(), { target: 500 }, "a synced goal above the range lands clamped");
  eq(await storageMod.settings.get(goalKey), { target: 500 }, "and is stored clamped, not only displayed clamped");
  eq(storage.exportSyncedSettings()[goalKey], { target: 500 }, "and re-exports clamped");

  await storage.mergeCloudSnapshot({ settings: { records: { [goalKey]: { target: 1 } } } });
  eq(storageMod.dailyGoal.getSync(), { target: 5 }, "a synced goal below the range lands clamped");

  await storage.mergeCloudSnapshot({ settings: { records: { [goalKey]: { target: "1000" } } } });
  eq(storageMod.dailyGoal.getSync(), { target: 50 }, "a synced goal that is not a number reads as the default");

  // A backup import fills only missing keys, and normalises what it fills.
  await storageMod.settings.delete(goalKey);
  await storage.importData({ osler_settings: { [goalKey]: { target: 1000 } } });
  eq(storageMod.dailyGoal.getSync(), { target: 500 }, "an imported goal above the range lands clamped");
  eq(await storageMod.settings.get(goalKey), { target: 500 }, "and is stored clamped");

  // The same import fills other missing settings and never overwrites
  // a value this device already holds.
  await storage.importData({
    osler_settings: { "reviewer-r5-import-probe": "from-backup", [goalKey]: { target: 20 } },
  });
  eq(
    await storageMod.settings.get("reviewer-r5-import-probe"),
    "from-backup",
    "a backup import fills a missing setting",
  );
  eq(storageMod.dailyGoal.getSync(), { target: 500 }, "and does not overwrite a setting already held");

  // An out-of-range value already in the store (older build) must not
  // propagate to the next device through the export.
  await storageMod.settings.set(goalKey, { target: 1000 });
  eq(storage.exportSyncedSettings()[goalKey], { target: 500 }, "export normalises a stored out-of-range goal");
  eq(storageMod.dailyGoal.getSync(), { target: 500 }, "and no screen reads the stored 1000 back");
}

/* ── cloud wiring (structural) ─────────────────────────────────────── */

const cloud = fs.readFileSync("src/lib/osler/cloud.ts", "utf8");
const idbCache = fs.readFileSync("src/lib/osler/idb-cache.ts", "utf8");
ok(idbCache.includes("const DB_VERSION = 12"), "IndexedDB version bumped to 12 for the baseline store");
ok(
  /storeNames = Array\.from\(db\.objectStoreNames\)\.filter\(\s*\(name\) => name !== SYNC_BASELINE_STORE/.test(idbCache),
  "hydration excludes the baseline store",
);
ok(
  (cloud.match(/await annotationsStore\.ready\(\)/g) ?? []).length >= 3,
  "runSync, pushAllToCloud and mergeNow all warm annotations before export",
);
ok(
  cloud.includes("syncBlockedByAccountConflict") &&
    cloud.includes("!syncBlockedByConflict && (forceReconcile") &&
    cloud.includes("!syncBlockedByConflict && poked.length > 0"),
  "pushes AND merge-pulls block while the account-conflict gate is closed",
);
const storageSrc = fs.readFileSync("src/lib/osler/storage.ts", "utf8");
ok(
  !storageSrc.includes('writeLocal("osler-last-cloud-user-id", currentUserId)'),
  "claimGuestScopedSettings never writes the conflict marker",
);
ok(
  /trackerTake &&\s*payload\.tracker &&\s*!pushedResult\.errors\?\.tracker/.test(cloud),
  "tracker dirty queue clears only on an unrefused, acknowledged tracker push",
);
ok(
  cloud.includes("const acked =") && cloud.includes('typeof ack === "number"'),
  "dirty kinds clear only with a numeric updatedAt ack",
);
ok(
  !cloud.includes("exportSyncSnapshot(activeKinds);\n  await request"),
  "pushAllToCloud no longer fire-and-forgets without baselining",
);
// Every unsettled-check path in the session provider (remote unknown,
// local summary throwing, stale-session refetch failing, marker write
// refused) schedules the shared re-check, and every marker write goes
// through the settle helpers that check its result.
const sessionContext = fs.readFileSync("src/lib/osler/session-context.tsx", "utf8");
ok(
  (sessionContext.match(/scheduleConflictRecheck\(\)/g) ?? []).length >= 6,
  "all unsettled conflict-check paths schedule the shared re-check",
);
ok(
  (sessionContext.match(/settleConflictCheck\(\{/g) ?? []).length === 2 &&
    (sessionContext.match(/settleConflictResolution\(/g) ?? []).length === 1,
  "both checks and the resolution settle through the marker-write helpers",
);
// The changelog's "syncs nothing until the choice" also covers the
// saved Gemini key and queued support tickets: both gate on the same
// marker, Gemini re-checks identity after its fetch, and the session
// provider runs both when the gate clears.
const geminiSync = cloud.slice(
  cloud.indexOf("export async function syncGeminiKeyFromCloud"),
  cloud.indexOf("export async function pullSettingsFromCloud"),
);
ok(
  (geminiSync.match(/syncBlockedByAccountConflict/g) ?? []).length === 2 &&
    geminiSync.includes("current.user.id !== session.user.id"),
  "Gemini key sync gates before the fetch and re-checks identity/gate before applying",
);
const supportSrc = fs.readFileSync("src/lib/osler/support.ts", "utf8");
const flushTickets = supportSrc.slice(
  supportSrc.indexOf("export async function flushPendingTickets"),
  supportSrc.indexOf("async function refreshGuestReceiptStatuses"),
);
ok(
  flushTickets.includes("capturedIdentityMayProceed") &&
    flushTickets.includes("flushDueTickets({") &&
    supportSrc.indexOf("if (!input.mayProceed()) return { delivered, persisted: false };") !==
      supportSrc.lastIndexOf("if (!input.mayProceed()) return { delivered, persisted: false };"),
  "ticket flush captures identity and re-checks it per delivery and before the receipt write",
);
ok(
  sessionContext.includes("await flushPendingTickets();") &&
    sessionContext.includes("void syncGeminiKeyFromCloud();"),
  "held-back ticket flush and Gemini key sync run when the gate clears",
);
ok(
  sessionContext.includes("await flushPendingTickets().catch(() => {});"),
  "a refused receipt write in the cleared chain cannot skip settings/Gemini/sync-now",
);
// Settings pull re-checks identity/gate after its fetch, before the
// merge — the cleared chain awaits a claim + ticket flush first, so
// the pre-fetch gate alone leaves a wide switch window.
const pullSettings = cloud.slice(
  cloud.indexOf("export async function pullSettingsFromCloud"),
  cloud.indexOf("export async function fetchRemoteDataSummary"),
);
ok(
  pullSettings.indexOf("syncBlockedByAccountConflict") <
    pullSettings.indexOf("/v1/sync?kinds=settings") &&
    pullSettings.indexOf("/v1/sync?kinds=settings") <
      pullSettings.indexOf("capturedIdentityMayProceed") &&
    pullSettings.indexOf("capturedIdentityMayProceed") <
      pullSettings.indexOf("await storage.mergeCloudSnapshot"),
  "settings pull gates before the fetch and re-checks identity/gate before merging",
);
// That pre-merge check is not enough on its own: mergeCloudSnapshot
// awaits other sections before its settings loop, so the pull hands
// the check in as mayProceed and the merge re-runs it synchronously
// at the unscoped settings writes. The callback must re-read the
// live session and marker on each invocation, not capture their
// values at definition time.
const mayProceedDef = pullSettings.slice(
  pullSettings.indexOf("const mayProceed"),
  pullSettings.indexOf("if (!mayProceed()) return;"),
);
ok(
  pullSettings.includes("mergeCloudSnapshot(remote, { mayProceed })") &&
    mayProceedDef.includes("capturedIdentityMayProceed") &&
    mayProceedDef.includes("readCloudSession()?.user.id") &&
    mayProceedDef.includes('readLocal("osler-last-cloud-user-id")'),
  "settings pull passes a live identity/gate re-check into the merge",
);
const settingsMergeAt = storageSrc.indexOf("const settingsRecords = snapshot.settings?.records;");
const settingsMerge = storageSrc.slice(
  settingsMergeAt,
  storageSrc.indexOf("exportSyncedSettings", settingsMergeAt),
);
const settingsCheckAt = settingsMerge.indexOf("if (opts?.mayProceed && !opts.mayProceed()) return;");
ok(
  settingsMerge.indexOf("const batch") < settingsCheckAt &&
    settingsCheckAt <
      settingsMerge.indexOf("for (const [key, incoming] of Object.entries(settingsRecords))") &&
    !settingsMerge
      .slice(settingsCheckAt, settingsMerge.indexOf('setCached("settings"'))
      .includes("await"),
  "settings merge re-checks mayProceed immediately before the batch loop, no await before setCached",
);
// Baseline saves re-check identity per kind inside both loops, not
// once before them (each save awaits; a mid-loop switch must not
// leave the previous account's hashes behind).
const refreshBaselines = cloud.slice(
  cloud.indexOf("async function refreshBaselinesFromPull"),
  cloud.indexOf("interface HeavyAckOutcome"),
);
const advanceBaselines = cloud.slice(
  cloud.indexOf("async function advanceBaselinesFromPush"),
  cloud.indexOf("async function pushSnapshotAndBaseline"),
);
ok(
  refreshBaselines.indexOf("for (const kind of HEAVY_SYNC_KINDS)") <
    refreshBaselines.indexOf("baselineIdentityStillCurrent(identity)") &&
    advanceBaselines.indexOf("for (const [kind, mode] of modes)") <
      advanceBaselines.indexOf("baselineIdentityStillCurrent(identity)"),
  "baseline refresh/advance re-check identity per kind, not once per loop",
);
// baselineIdentityStillCurrent reads the session, then awaits the
// cloud config: a switch + baseline clear in that gap would let the
// save capture the post-clear epoch and resurrect the previous
// account's hashes. Both loops therefore re-read the session
// synchronously immediately before saveBaseline, with no await
// between the re-check and the save capturing its epoch.
const syncRecheck = "readCloudSession()?.user.id !== identity.accountId";
const noAwaitBetween = (src, from, to) =>
  !src.slice(from, to).replace(/await\s*$/, "").includes("await");
const refreshSyncAt = refreshBaselines.indexOf(syncRecheck);
const refreshSaveAt = refreshBaselines.indexOf("await saveBaseline(");
const advanceSyncAt = advanceBaselines.indexOf(syncRecheck);
const advanceSaveAt = advanceBaselines.indexOf("await saveBaseline(");
ok(
  refreshBaselines.indexOf("baselineIdentityStillCurrent(identity)") < refreshSyncAt &&
    refreshSyncAt < refreshSaveAt &&
    noAwaitBetween(refreshBaselines, refreshSyncAt, refreshSaveAt) &&
    advanceBaselines.indexOf("baselineIdentityStillCurrent(identity)") < advanceSyncAt &&
    advanceSyncAt < advanceSaveAt &&
    noAwaitBetween(advanceBaselines, advanceSyncAt, advanceSaveAt) &&
    advanceBaselines.indexOf("forcePull = true", advanceSyncAt) < advanceSaveAt,
  "baseline saves re-read the session synchronously immediately before saveBaseline",
);
const sessionStore = fs.readFileSync("src/lib/osler/cloud/session-store.ts", "utf8");
ok(sessionStore.includes("clearAllBaselines"), "logout/account switch clears baselines");
ok(
  cloud.includes("baseline.serverUpdatedAt === 0") &&
    cloud.includes("Object.keys(baseline.entries).length === 0"),
  "a HEAD-proven-empty token-0 baseline OCC-0s its first push instead of owing a round trip",
);

fs.rmSync(DIR, { recursive: true, force: true });

if (failures.length) {
  console.error(`\nsync-delta: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("sync-delta: all assertions passed");
console.log(`  ${CLAIM}`);
