#!/usr/bin/env node
/**
 * Grading a whole written pack: `npm run test:bulk-grade`.
 *
 * The failure this pins is a silent mismatch - 19 answers in, 19 verdicts back,
 * landing on the wrong questions. So the assertions are about identity and
 * failure, not about the request being well formed:
 *
 *  - a verdict is matched by the question's own id, even when the model
 *    reorders the reply;
 *  - an id that was not asked for is ignored, never applied;
 *  - a question with no verdict stays ungraded with a reason, never inferred;
 *  - one failing chunk costs its own items and the pack carries on;
 *  - a verdict is handed over the moment it is validated, so stopping keeps
 *    what landed.
 */
const CLAIM = "runs: the bulk grading engine over stubbed model replies";

import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.bulk-grade.cjs";
runNpx([
  "esbuild",
  "src/lib/osler/bulk-grade.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  `--outfile=${OUT}`,
  "--log-level=error",
]);

const { BULK_CHUNK_SIZE, chunkItems, buildBulkPrompt, matchBulkResponse, gradePack } =
  createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const item = (id) => ({ id, question: `Q ${id}`, modelAnswer: `A ${id}`, userAnswer: `S ${id}`, rubric: ["c1", "c2"] });

// --- chunking --------------------------------------------------------------
eq(BULK_CHUNK_SIZE, 10, "ten answers per request");
eq(chunkItems([1, 2, 3], 2), [[1, 2], [3]], "a short last chunk");
eq(chunkItems([], 5), [], "nothing to grade, nothing to send");
eq(chunkItems([1, 2, 3], 0).length, 3, "a zero size cannot loop forever");
const nineteen = Array.from({ length: 19 }, (_, i) => i);
eq(chunkItems(nineteen).map((c) => c.length), [10, 9], "19 answers are two requests, not nineteen");

// --- the prompt carries every id -------------------------------------------
const prompt = buildBulkPrompt([item("q1"), item("q2")]);
eq(prompt.includes("id=q1") && prompt.includes("id=q2"), true, "each answer is labelled with its own id");
eq(prompt.includes("S q1") && prompt.includes("S q2"), true, "each answer carries its own text");
// Criteria carry their 0-based bracketed index: that is what the model echoes
// back and what the verdict card looks up, so 1..N numbering shifted ticks.
eq(prompt.includes("[0] c1") && prompt.includes("[1] c2"), true, "criteria are labelled with 0-based indices");
eq(prompt.includes("1. c1"), false, "criteria are not numbered from 1");

// --- matching: by id, never by position ------------------------------------
const requested = [item("q1"), item("q2"), item("q3")];
const reordered = [
  { id: "q3", score: 90, rubric: [{ index: 0, met: true }] },
  { id: "q1", score: 20 },
];
const matched = matchBulkResponse(requested, reordered, "test", "fast");
eq(matched.verdicts.map((v) => [v.id, v.evaluation.score]), [["q3", 90], ["q1", 20]], "verdicts land on their own ids when the reply is reordered");
eq(matched.missing, [{ id: "q2", reason: "no verdict returned for this question" }], "the unanswered question is named, not inferred");
eq(matched.verdicts.find((v) => v.id === "q1").evaluation.passed, false, "the verdict's own score decides pass");

// An id nobody asked for is ignored, and said so.
const stranger = matchBulkResponse([item("q1")], [{ id: "q9", score: 100 }], "test", "fast");
eq(stranger.verdicts, [], "a verdict for a question that was not asked is never applied");
eq(stranger.missing, [{ id: "q1", reason: "no verdict returned for this question" }], "and the question it did not answer stays ungraded");
eq(stranger.ignored, ["q9"], "the stranger is reported");

// A duplicate id: first wins, the second is ignored rather than overwriting.
const dup = matchBulkResponse([item("q1")], [{ id: "q1", score: 10 }, { id: "q1", score: 90 }], "test", "fast");
eq(dup.verdicts.map((v) => v.evaluation.score), [10], "a duplicated id does not overwrite the first verdict");
eq(dup.ignored, ["q1"], "the duplicate is reported");

// A row with no id cannot be placed at all.
const noId = matchBulkResponse([item("q1")], [{ score: 70 }], "test", "fast");
eq(noId.verdicts, [], "a verdict with no id is not applied to anything");
eq(noId.ignored, ["(no id)"], "and is reported as unplaceable");

// A non-array reply is no verdicts rather than a crash.
const garbage = matchBulkResponse(requested, { nope: true }, "test", "fast");
eq(garbage.verdicts, [], "a reply that is not an array yields no verdicts");
eq(garbage.missing.length, 3, "and every question is reported ungraded");

// --- the orchestrator: chunking, isolation, write-through ------------------
const asked = [];
const reply = (text) => ({ ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) });

let fetchCalls = 0;
globalThis.fetch = async (_url, init) => {
  fetchCalls++;
  // The direct branch posts the Gemini body itself; the proxy branch would wrap
  // it as {endpoint, model, body}.
  const body = JSON.parse(init.body);
  const text = (body.contents ?? body.body.contents)[0].parts[0].text;
  const ids = [...text.matchAll(/id=(\S+)/g)].map((m) => m[1]);
  asked.push(ids);
  // The second chunk answers badly on purpose: a truncated array.
  if (ids.includes("q12")) return reply('{"oops": true}');
  return reply(JSON.stringify(ids.map((id, i) => ({ id, score: 60 + i }))));
};

// A key typed on this device, so the transport takes its direct branch and the
// stubbed fetch above is what answers. (With no session and no key the transport
// returns its own 400 before any request is made, which would test the guard
// rather than the grading.)
const store = new Map();
globalThis.window = globalThis;
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, v),
  removeItem: (k) => store.delete(k),
};
store.set("osler_gemini_api_key", "test-key");

const landed = [];
const progress = [];
const items = Array.from({ length: 19 }, (_, i) => item(`q${i + 1}`));
const result = await gradePack({
  items,
  mode: "fast",
  onVerdict: (v) => landed.push(v.id),
  onProgress: (s) => progress.push({ done: s.done, total: s.total }),
});

eq(fetchCalls, 2, "19 answers are graded in two requests");
eq(asked.map((ids) => ids.length), [10, 9], "the chunks are ten and nine");
eq(landed.length, 10, "the first chunk's ten verdicts landed and the bad chunk's did not");
eq(landed.slice(0, 3), ["q1", "q2", "q3"], "verdicts are handed over in the order they were validated");
eq(result.graded, 10, "the result counts only what was graded");
eq(result.total, 19, "and knows how many it was given");
eq(result.misses.length, 9, "the failed chunk's nine are reported ungraded");
eq(result.misses[0].id, "q11", "the first of them is named");
eq(/could not be graded/.test(result.misses[0].reason), true, "with a reason");
eq(progress.at(-1), { done: 10, total: 19 }, "progress ends where the pack actually is");

// Stopping keeps what landed and marks the rest as stopped, not as failures.
let abort = false;
landed.length = 0;
fetchCalls = 0;
globalThis.fetch = async (_url, init) => {
  fetchCalls++;
  abort = true; // stop after the first chunk
  const body = JSON.parse(init.body);
  const text = (body.contents ?? body.body.contents)[0].parts[0].text;
  const ids = [...text.matchAll(/id=(\S+)/g)].map((m) => m[1]);
  return reply(JSON.stringify(ids.map((id) => ({ id, score: 80 }))));
};
const stopped = await gradePack({
  items,
  mode: "fast",
  signal: { get aborted() { return abort; }, addEventListener() {}, removeEventListener() {} },
  onVerdict: (v) => landed.push(v.id),
});
eq(fetchCalls, 1, "stopping after the first chunk sends no second request");
eq(landed.length, 10, "what landed before the stop is kept");
eq(stopped.misses.every((m) => /stopped/.test(m.reason)), true, "the rest are reported as stopped, not as failures");

// Decisions mode: one /decisions call per answer, never the text chunk path.
{
  const urls = [];
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          answers: {
            c0: { type: "noul", noul: 0.9 },
            c1: { type: "noul", noul: 0.7 },
            score: { type: "score", score: 3 },
          },
        }),
    };
  };
  const landedDecisions = [];
  const decisions = await gradePack({
    items: [item("d1"), item("d2"), item("d3")],
    mode: "decisions",
    onVerdict: (v) => landedDecisions.push([v.id, v.evaluation.score, v.evaluation.source]),
  });
  eq(urls.length, 3, "decisions bulk is one call per answer");
  eq(urls.every((u) => u.endsWith("/v1beta/decisions")), true, "and every call is the decisions endpoint");
  eq(decisions.graded, 3, "all three graded");
  eq(landedDecisions.map((row) => row[1]).sort(), [80, 80, 80], "rubric-mean mark per answer");
  eq(landedDecisions.every((row) => /Decisions/.test(row[2])), true, "source names Decisions, not the text model");
}

if (failures.length) {
  console.error(`test:bulk-grade - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:bulk-grade - ok");
