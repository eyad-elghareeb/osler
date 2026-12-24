#!/usr/bin/env node
/**
 * Content-edit alerts: `npm run test:content-edits`.
 *
 * `src/lib/osler/content-edits.ts` decides whether a student hears that a
 * question they answered was edited after they answered it. Every failure mode
 * here is silent: a wrong comparison means either a student is told their answer
 * changed when it did not (noise they cannot turn off), or - worse - a pack is
 * republished with a corrected answer and the student who learned the wrong one
 * is never told. It had no test.
 *
 * The version comparison is the load-bearing part: the worker stamps
 * `content_version` with `String(Date.now())`, so the numeric comparison is
 * exact, but a non-numeric stamp must fall back to plain inequality rather than
 * comparing NaN. Legacy records predate the stamp entirely and are judged by
 * wall clock with a five-minute skew margin.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/content-edits.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.content-edits.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { answeredBeforeEdit, selectAnsweredChanges, fetchContentEditEvents, WILDCARD_QID } =
  requireBundle("../out/.content-edits.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const T = 1_700_000_000_000;
const event = (over = {}) => ({
  id: 1,
  packUid: "pack-1",
  packTitle: "Pack",
  category: "qbank",
  contentVersion: "2000",
  questions: [{ qid: "q1", stem: "stem", changes: [] }],
  changedTotal: 1,
  createdAt: T,
  ...over,
});
const record = (over = {}) => ({ qid: "q1", timestamp: 0, attempts: 1, ...over });

// --- answeredBeforeEdit: version stamps -----------------------------------
eq(answeredBeforeEdit(record({ answeredVersion: "1000" }), event({ contentVersion: "2000" })), true, "answered on an older version is before the edit");
eq(answeredBeforeEdit(record({ answeredVersion: "2000" }), event({ contentVersion: "2000" })), false, "answered on the same version is not before the edit");
eq(answeredBeforeEdit(record({ answeredVersion: "3000" }), event({ contentVersion: "2000" })), false, "answered on a newer version is not before the edit");
eq(answeredBeforeEdit(record({ answeredVersion: "2026-12-01" }), event({ contentVersion: "2026-12-02" })), true, "a non-numeric stamp falls back to inequality");
eq(answeredBeforeEdit(record({ answeredVersion: "2026-12-02" }), event({ contentVersion: "2026-12-02" })), false, "a matching non-numeric stamp is not an edit");

// --- answeredBeforeEdit: what does not count as an answer ------------------
eq(answeredBeforeEdit(null, event()), false, "no record is not an answer");
eq(answeredBeforeEdit(undefined, event()), false, "an undefined record is not an answer");
eq(answeredBeforeEdit(record({ attempts: 0, answeredVersion: "1" }), event()), false, "a flag-only record (attempts 0) is not an answer");
eq(answeredBeforeEdit(record({ attempts: undefined, answeredVersion: "1" }), event()), false, "a record with no attempts field is not an answer");

// --- answeredBeforeEdit: legacy records, judged by wall clock -------------
const legacy = (timestamp) => record({ timestamp, answeredVersion: undefined });
eq(answeredBeforeEdit(legacy(T - 3_600_000), event()), true, "a legacy answer an hour before the edit is before it");
eq(answeredBeforeEdit(legacy(T - 360_000), event()), true, "a legacy answer six minutes before the edit is before it");
eq(answeredBeforeEdit(legacy(T - 300_000), event()), false, "exactly five minutes before the edit is inside the skew margin");
eq(answeredBeforeEdit(legacy(T - 60_000), event()), false, "a legacy answer a minute before the edit is inside the skew margin");
eq(answeredBeforeEdit(legacy(T + 1000), event()), false, "a legacy answer after the edit is not before it");

// --- selectAnsweredChanges ------------------------------------------------
const getFrom = (map) => (uid, qid) => map[qid] ?? null;
const q = (qid) => ({ qid, stem: "", changes: [] });

const twoQuestions = event({ questions: [q("q1"), q("q2")], changedTotal: 2 });
eq(
  selectAnsweredChanges(twoQuestions, getFrom({ q1: record({ answeredVersion: "1000" }) }), () => []).map((x) => x.qid),
  ["q1"],
  "only the question answered before the edit is selected",
);
eq(
  selectAnsweredChanges(twoQuestions, getFrom({ q1: record({ answeredVersion: "9000" }) }), () => []).map((x) => x.qid),
  [],
  "an answer given after the edit selects nothing",
);
eq(
  selectAnsweredChanges(twoQuestions, getFrom({}), () => []).map((x) => x.qid),
  [],
  "unanswered questions select nothing",
);

// The wildcard marker: the server sent only "*", so the client expands it from
// the student's own records for that pack, newest first, and claims nothing
// about the diff.
const wildcard = event({ questions: [q(WILDCARD_QID)] });
const wildcardRecords = [
  { qid: "q9", timestamp: 0, attempts: 1, answeredVersion: "1000" },
  { qid: "q8", timestamp: 0, attempts: 1, answeredVersion: "3000" },
  { qid: "q7", timestamp: 0, attempts: 0, answeredVersion: "1000" },
];
eq(selectAnsweredChanges(wildcard, getFrom({}), () => wildcardRecords).map((x) => x.qid), ["q9"], "the wildcard expands to the student's answered-before records");
eq(selectAnsweredChanges(wildcard, getFrom({}), () => wildcardRecords)[0].changes, [], "a wildcard expansion carries no diff");
eq(selectAnsweredChanges(wildcard, getFrom({}), () => wildcardRecords)[0].stem, "", "a wildcard expansion carries no stem");

const listedAndWildcard = event({ questions: [q("q1"), q(WILDCARD_QID)], changedTotal: 2 });
eq(
  selectAnsweredChanges(listedAndWildcard, getFrom({ q1: record({ answeredVersion: "1000" }) }), () => [record({ qid: "q1", answeredVersion: "1000" })]).map((x) => x.qid),
  ["q1"],
  "a question listed explicitly is not repeated by the wildcard",
);

const manyRecords = Array.from({ length: 400 }, (_, i) => ({ qid: `w${i}`, timestamp: 0, attempts: 1, answeredVersion: "1000" }));
eq(selectAnsweredChanges(wildcard, getFrom({}), () => manyRecords).length, 250, "the wildcard expansion is capped at 250 questions");

// --- fetchContentEditEvents: transport and defensive parsing --------------
const json = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
});

eq(await fetchContentEditEvents(null, 5), null, "no worker origin means no feed");
globalThis.fetch = undefined;
eq(await fetchContentEditEvents("https://worker.test", 5), null, "no fetch implementation returns null instead of throwing");

globalThis.fetch = async () => json({}, 304);
eq(await fetchContentEditEvents("https://worker.test", 42), { events: [], latestId: 42 }, "a 304 leaves the cursor where it was");

globalThis.fetch = async () => json({ error: "nope" }, 500);
eq(await fetchContentEditEvents("https://worker.test", 42), null, "a failed request returns null so the cursor is kept");

globalThis.fetch = async () => { throw new Error("offline"); };
eq(await fetchContentEditEvents("https://worker.test", 42), null, "a throwing fetch returns null");

globalThis.fetch = async () => json({ events: "nope" });
eq(await fetchContentEditEvents("https://worker.test", 42), null, "a body without an events array is rejected");

globalThis.fetch = async () => json({
  latestId: 9,
  events: [
    { id: 9, pack_uid: "pack-1", pack_title: "Pack", category: "qbank", content_version: "2000", changes_json: JSON.stringify([{ qid: "q1", stem: "s", changes: [{ field: "correct", before: "A", after: "B" }] }]), changed_total: 1, created_at: T },
    { id: 10, pack_title: "no pack uid" },
    { id: 11, pack_uid: "pack-2", changes_json: "not json" },
  ],
});
const feed = await fetchContentEditEvents("https://worker.test/", 0);
eq(feed.events.map((e) => e.id), [9, 11], "rows without a pack uid are dropped, a broken changes_json is tolerated");
eq(feed.latestId, 9, "the latest id is passed through");
eq(feed.events[0].questions[0].changes[0].field, "correct", "a change keeps its field");
eq(feed.events[1].questions, [], "unparseable changes fall back to an empty list");

// The validator from a 200 is replayed on the next poll of the same
// cursor, so the common nothing-new poll answers a bodyless 304.
let seenValidator = null;
globalThis.fetch = async (url, init) => {
  if (seenValidator === null) {
    seenValidator = init?.headers?.["If-None-Match"] ?? "";
    return json({ latestId: 9, events: [] }, 200, { etag: 'W/"feed-9"' });
  }
  seenValidator = init?.headers?.["If-None-Match"] ?? "";
  return json({}, 304);
};
eq(await fetchContentEditEvents("https://worker.test", 9), { events: [], latestId: 9 }, "first poll of a cursor reads the body");
eq(seenValidator, "", "no validator is sent before one was issued for this cursor");
eq(await fetchContentEditEvents("https://worker.test", 9), { events: [], latestId: 9 }, "the repeat poll 304s");
eq(seenValidator, 'W/"feed-9"', "the issued validator is replayed verbatim");

if (failures.length) {
  console.error(`test:content-edits - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:content-edits - ok");
