#!/usr/bin/env node
/**
 * QBank peer stats: `npm run test:question-stats`.
 *
 * Every finished quiz session reports each answered MCQ to the worker, which
 * aggregates the anonymous "how did others answer this" counters. The contract
 * (see the module header) is narrow and unforgiving:
 *
 *  - one POST per pack per finished session, split so no batch exceeds the
 *    worker's 250-answer cap (a 413 loses the WHOLE report);
 *  - a flush is best-effort: offline or rate-limited must never throw into the
 *    quiz flow;
 *  - a flush that changed something drops that pack's read cache and bumps the
 *    epoch, so the review right after a session shows the user's own answer.
 *
 * Those are the parts a refactor can break silently — the quiz still works, the
 * peer numbers are just wrong or stale — so they are pinned here against a
 * stubbed fetch.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.question-stats.cjs";
// The cloud transport is replaced by a recording stub: this test is about the
// buffer, the 250-answer split and the cache invalidation, not about the app
// config bootstrap the real module needs before it can reach the worker.
execFileSync(
  "npx",
  [
    "esbuild", "src/lib/osler/question-stats.ts", "--bundle", "--platform=node", "--format=cjs",
    "--alias:@=./src", "--alias:@/lib/osler/cloud=./scripts/fixtures/cloud-stats-stub.mjs",
    `--outfile=${OUT}`, "--log-level=error",
  ],
  { stdio: "inherit" },
);

// A browser-ish surface: the module binds pagehide/visibilitychange listeners
// and keeps a guest contributor id in localStorage.
const store = new Map();
globalThis.window = {
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  },
  addEventListener: () => {},
};
globalThis.document = { addEventListener: () => {}, visibilityState: "visible" };
// The module graph reaches storage.ts -> idb-cache, which opens IndexedDB at
// import time. A promise that never settles keeps the cache layer inert.
globalThis.indexedDB = { open: () => new Promise(() => {}) };

const {
  queueChoiceStat,
  flushQuestionStats,
  getPackStats,
  subscribeStatsEpoch,
  getContributorId,
} = createRequire(import.meta.url)(`../${OUT}`);

const __statsStub = globalThis.__statsStub;

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const posts = () => __statsStub.posts();
const gets = () => __statsStub.gets();
const reset = () => __statsStub.reset();

// --- input validation: nothing malformed reaches the buffer ---------------
for (const [choice, options, label] of [[-1, 4, "negative choice"], [1.5, 4, "fractional choice"], [0, 0, "no options"]]) {
  queueChoiceStat("pack-1", `q-${label}`, choice, options);
}
queueChoiceStat("", "q-x", 0, 4);
queueChoiceStat("pack-1", "", 0, 4);
await flushQuestionStats();
eq(posts().length, 0, "malformed choices are dropped, so nothing is posted");

// --- batching: the worker refuses more than 250 answers per POST ----------
reset();
for (let i = 0; i < 251; i++) queueChoiceStat("pack-big", `q${i}`, 1, 4);
await flushQuestionStats();
eq(posts().length, 2, "251 answers split into two posts");
eq(posts()[0]?.answers.length, 250, "first post carries the 250-answer cap");
eq(posts()[1]?.answers.length, 1, "the remainder goes in a second post");
eq(posts()[0]?.uid, "pack-big", "post names the pack");
eq(typeof posts()[0]?.aid, "string", "post carries the contributor id");
eq(posts()[0]?.aid, getContributorId(), "the guest contributor id is stable");

// --- dedupe: a retaken question counts once, last choice wins -------------
reset();
queueChoiceStat("pack-1", "q1", 0, 4);
queueChoiceStat("pack-1", "q1", 3, 4);
await flushQuestionStats();
eq(posts().length, 1, "one post per pack");
eq(posts()[0]?.answers, [["q1", 3, 4]], "the latest choice for a question is the one reported");

// --- options count is clamped ---------------------------------------------
reset();
queueChoiceStat("pack-1", "q1", 0, 40);
await flushQuestionStats();
eq(posts()[0]?.answers, [["q1", 0, 12]], "an impossible option count is clamped");

// --- buffer cap: a runaway loop cannot grow unbounded ---------------------
reset();
for (let i = 0; i < 600; i++) queueChoiceStat("pack-cap", `q${i}`, 0, 4);
await flushQuestionStats();
eq(posts().reduce((n, p) => n + p.answers.length, 0), 500, "the per-pack buffer stops at 500 answers");

// --- best-effort: a failed flush never throws into the quiz flow ----------
reset();
let epochs = 0;
const unsubscribe = subscribeStatsEpoch(() => { epochs += 1; });
__statsStub.state.failNext = 1;
queueChoiceStat("pack-fail", "q1", 0, 4);
let threw = null;
try { await flushQuestionStats(); } catch (err) { threw = err; }
eq(threw, null, "a failed report does not throw");
eq(epochs, 0, "a failed report does not bump the epoch");
reset();
queueChoiceStat("pack-fail", "q2", 1, 4);
await flushQuestionStats();
eq(posts().length, 1, "the buffer is usable again after a failure");
eq(epochs, 1, "a successful flush bumps the epoch once");
unsubscribe();
eq(posts()[0]?.answers, [["q2", 1, 4]], "only the new answer is reported");

// --- empty buffer: no request at all --------------------------------------
reset();
await flushQuestionStats();
eq(__statsStub.calls.length, 0, "an empty buffer posts nothing");

// --- read cache: served once, then dropped by a flush ---------------------
reset();
await getPackStats("pack-cache");
await getPackStats("pack-cache");
eq(gets().length, 1, "the second read is served from the cache");
queueChoiceStat("pack-cache", "q1", 0, 4);
await flushQuestionStats();
await getPackStats("pack-cache");
eq(gets().length, 2, "a flush drops that pack's cached stats so the review refetches");
await getPackStats("pack-other");
eq(gets().length, 3, "another pack still fetches its own stats");

// --- a failed read is null, not a throw -----------------------------------
__statsStub.state.failNext = 1;
eq(await getPackStats("pack-down"), null, "an unreachable stats endpoint reads as no peer data");

if (failures.length) {
  console.error(`test:question-stats - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:question-stats - ok");
