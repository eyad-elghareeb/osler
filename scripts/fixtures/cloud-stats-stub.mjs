/**
 * Test double for `@/lib/osler/cloud`, used by scripts/test-question-stats.mjs.
 *
 * The real module bootstraps the app config, the cloud session and a token
 * before it will talk to the worker, which is irrelevant to the buffering,
 * batching and cache-invalidation rules under test. This records the calls
 * `question-stats.ts` makes and lets the test decide what each one returns.
 */
const calls = [];
const state = { failNext: 0, stats: {} };

const api = {
  calls,
  state,
  reset() {
    calls.length = 0;
    state.failNext = 0;
    state.stats = {};
  },
  posts() {
    return calls.filter((c) => c.kind === "report");
  },
  gets() {
    return calls.filter((c) => c.kind === "fetch");
  },
};

// The test requires the esbuild bundle, not this file, so the recorded calls
// are published on the shared global for it to read.
globalThis.__statsStub = api;

export async function reportQuestionStats(uid, aid, answers) {
  calls.push({ kind: "report", uid, aid, answers });
  if (state.failNext > 0) {
    state.failNext -= 1;
    throw new Error("stub: report failed");
  }
}

export async function fetchQuestionStats(uid) {
  calls.push({ kind: "fetch", uid });
  if (state.failNext > 0) {
    state.failNext -= 1;
    throw new Error("stub: fetch failed");
  }
  return state.stats;
}
