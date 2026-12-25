#!/usr/bin/env node
/**
 * The instance AI client - `npm run test:ai-instance`.
 *
 * The tutor chat now has two ways in: the instance's own `/v1/ai/chat`, and the
 * direct Gemini path it had before. This test covers the half that a screenshot
 * cannot: the wire. It loads `src/lib/osler/ai-instance-protocol.ts` directly
 * (Node strips the types), so what runs here is the same code the browser runs.
 *
 * What it proves:
 *   - an SSE stream split at every possible boundary still assembles the answer
 *   - `[DONE]`, keep-alives and malformed frames add nothing and break nothing
 *   - a mid-stream error frame surfaces instead of being swallowed
 *   - every refusal the route can send maps to a sentence, and the ones that
 *     lift on their own say when
 *   - the request body is the shape the route validates
 */
// Node 22 strips the types on import, so this loads the module the browser
// runs rather than a copy of it.
// The URL itself is the specifier: `new URL(...).pathname` is percent-encoded and
// carries a leading slash before the drive letter on Windows, and pathToFileURL
// around it only hides that. scripts/test-script-path-escape.mjs refuses the
// pattern, correctly.
const protocol = await import(new URL("../src/lib/osler/ai-instance-protocol.ts", import.meta.url).href);
const { deltaFromLine, errorFromLine, splitLines, formatResetTime, instanceErrorFromResponse, chatRequestBody, normalizeAiCatalog, modelsForKind, fundingSource, FALLBACK_AI_CATALOG } =
  protocol;

const failures = [];
const check = (ok, label) => {
  if (!ok) failures.push(label);
};
const eq = (actual, expected, label) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (!same) failures.push(`${label}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
};

/* ── 1. The stream, split anywhere ─────────────────────────────────────── */

const ANSWER = "A narrow pulse pressure is the clue.";
const frames = [
  'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}',
  ...ANSWER.match(/.{1,7}/g).map((piece) => `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}`),
  "data: [DONE]",
].map((line) => line + "\n");

const stream = frames.join("");

// Every split point, one character at a time and at each single boundary.
for (const size of [1, 2, 3, 7, 13, 64]) {
  let buffer = "";
  let text = "";
  for (let i = 0; i < stream.length; i += size) {
    const { lines, rest } = splitLines(buffer, stream.slice(i, i + size));
    buffer = rest;
    for (const line of lines) {
      const delta = deltaFromLine(line);
      if (delta) text += delta;
    }
  }
  const tail = deltaFromLine(buffer.trim());
  if (tail) text += tail;
  eq(text, ANSWER, `a stream read ${size} bytes at a time must assemble the answer`);
}

/* ── 2. Frames that add nothing, and one that must not be swallowed ────── */

eq(deltaFromLine("data: [DONE]"), null, "[DONE] adds no text");
eq(deltaFromLine(": keep-alive"), null, "a comment line adds no text");
eq(deltaFromLine("data: not json"), null, "a malformed frame is ignored, not fatal");
eq(deltaFromLine('data: {"choices":[]}'), null, "an empty choices array adds no text");
eq(deltaFromLine('data: {"choices":[{"delta":{"content":""}}]}'), null, "an empty delta adds no text");
check(
  errorFromLine('data: {"error":{"message":"provider went away"}}') === "provider went away",
  "a mid-stream error frame surfaces its message",
);
eq(errorFromLine('data: {"choices":[{"delta":{"content":"hi"}}]}'), null, "a normal frame is not an error");

/* ── 3. Reset times a student can use ─────────────────────────────────── */

const now = new Date("2026-12-15T18:00:00Z");
eq(formatResetTime("2026-12-16T00:00:00Z", now, "UTC"), "00:00", "a reset inside 24h reads as a clock time");
eq(formatResetTime("2026-12-16T00:00:00Z", now, "Africa/Cairo"), "02:00", "the clock time is the viewer's own");
check(
  formatResetTime("2027-01-01T00:00:00Z", now, "UTC").includes("1 Jan"),
  "a monthly reset names the day, not just an hour",
);
eq(formatResetTime("not a date", now, "UTC"), "", "an unparseable reset time renders nothing rather than NaN");

/* ── 4. Every refusal becomes a sentence ──────────────────────────────── */

const cases = [
  [{ status: 429, code: "ai_cap_reached", reason: "instance_day", resetsAt: "2026-12-16T00:00:00Z" }, "ai.instance.capDay"],
  [{ status: 429, code: "ai_cap_reached", reason: "instance_month", resetsAt: "2027-01-01T00:00:00Z" }, "ai.instance.capMonth"],
  [{ status: 429, code: "ai_cap_reached", reason: "student_day", resetsAt: "2026-12-16T00:00:00Z" }, "ai.instance.capStudentDay"],
  [{ status: 429, code: "ai_allowance_reached", reason: "tokens", allowance: { tokensPerDay: 20000 }, resetsAt: "2026-12-16T00:00:00Z" }, "ai.instance.allowanceTokens"],
  [{ status: 429, code: "ai_allowance_reached", reason: "spend", allowance: { usdPerDay: 0.5 }, resetsAt: "2026-12-16T00:00:00Z" }, "ai.instance.allowanceSpend"],
  [{ status: 403, code: "ai_off" }, "ai.instance.off"],
  [{ status: 409, code: "no_key" }, "ai.instance.noKey"],
  [{ status: 402, code: "key_out_of_credit" }, "ai.instance.outOfCredit"],
  [{ status: 429, code: "key_rate_limited" }, "ai.instance.rateLimited"],
  [{ status: 502, code: "key_invalid" }, "ai.instance.invalidKey"],
  [{ status: 502, code: "provider_error" }, "ai.instance.failed"],
  [{ status: 500, code: undefined }, "ai.instance.failed"],
];

for (const [body, expectedKey] of cases) {
  const mapped = instanceErrorFromResponse(body.status, body, now, "UTC");
  eq(mapped.key, expectedKey, `${body.code ?? "no code"} maps to ${expectedKey}`);
  check(!/\{\w+\}/.test(mapped.key), `${expectedKey} is a key, not a sentence with holes`);
}

// The cap sentences must carry the time, or they say nothing useful.
for (const reason of ["instance_day", "instance_month", "student_day"]) {
  const mapped = instanceErrorFromResponse(
    429,
    { code: "ai_cap_reached", reason, resetsAt: "2026-12-16T00:00:00Z" },
    now,
    "UTC",
  );
  check(mapped.params.time === "00:00", `the ${reason} sentence carries the reset time`);
}
const spend = instanceErrorFromResponse(
  429,
  { code: "ai_allowance_reached", reason: "spend", allowance: { usdPerDay: 0.5 }, resetsAt: "2026-12-16T00:00:00Z" },
  now,
  "UTC",
);
eq(spend.params.usd, "0.50", "the allowance sentence carries the dollar figure");

/* ── 5. The body the route validates ──────────────────────────────────── */

eq(
  chatRequestBody("tutor", [
    { role: "system", content: "You are a tutor." },
    { role: "user", content: "Why?" },
    { role: "assistant", content: "Because." },
    { role: "user", content: "And?" },
  ]),
  {
    feature: "tutor",
    stream: true,
    messages: [
      { role: "system", content: "You are a tutor." },
      { role: "user", content: "Why?" },
      { role: "assistant", content: "Because." },
      { role: "user", content: "And?" },
    ],
  },
  "the request body is feature + stream + OpenAI-shape messages",
);


/* ── 6. The catalog and who pays ──────────────────────────────────────── */

eq(normalizeAiCatalog(null), [], "a non-array catalog is no catalog");
eq(normalizeAiCatalog([]), [], "the no-binding answer (models: []) is no catalog");
eq(
  normalizeAiCatalog([
    { id: "google/gemini-3.5-flash-lite", provider: "google", label: "Flash-Lite", priceIn: 0.3, priceOut: 2.5 },
    { id: "google/gemini-decision-2", label: "Decision 2", kind: "decision", priceIn: 0.1, priceOut: 0 },
    { id: "google/gemini-decision-2", label: "dupe", kind: "decision" },
    { id: "no-slash", label: "broken" },
    { label: "no id" },
    "junk",
  ]),
  [
    { id: "google/gemini-3.5-flash-lite", provider: "google", label: "Flash-Lite", kind: "chat", priceIn: 0.3, priceOut: 2.5 },
    { id: "google/gemini-decision-2", provider: "google", label: "Decision 2", kind: "decision", priceIn: 0.1, priceOut: 0 },
  ],
  "catalog rows are shaped, deduped, and a missing kind means chat",
);
check(
  FALLBACK_AI_CATALOG.some((m) => m.id === "google/gemini-decision-2" && m.kind === "decision"),
  "the fallback catalog carries the decision model",
);
const decisionRows = modelsForKind(FALLBACK_AI_CATALOG, "decision", "google/gemini-decision-2");
check(decisionRows.inCatalog && decisionRows.models.every((m) => m.kind === "decision"),
  "decisions selects decision rows only");
const drifted = modelsForKind(FALLBACK_AI_CATALOG, "chat", "acme/gone-1");
check(!drifted.inCatalog && drifted.models[0].id === "acme/gone-1",
  "a configured model missing from the catalog stays visible and is flagged");

const fundingBase = {
  enabled: true,
  provider: "google",
  enabledProviders: ["google"],
  studentKeyProviders: ["google", "deepseek"],
  instanceProviders: ["google"],
};
check(fundingSource(fundingBase) === "student-then-instance", "student key first, then instance");
check(fundingSource({ ...fundingBase, instanceProviders: [] }) === "student-only", "no instance key: student only");
check(fundingSource({ ...fundingBase, studentKeyProviders: [] }) === "instance", "student keys closed: instance pays");
check(fundingSource({ ...fundingBase, instanceProviders: [], studentKeyProviders: [] }) === "off",
  "provider neither enabled for students nor keyed by the instance is off");
check(fundingSource({ ...fundingBase, enabled: false }) === "off", "a disabled feature is off");
check(fundingSource({ ...fundingBase, provider: "openai", enabledProviders: [], studentKeyProviders: [], instanceProviders: ["openai"] }) === "off",
  "an instance key for a provider the admin never enabled is still off");

/* ── Report ───────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`ai instance client: ${failures.length} failed`);
  for (const failure of failures) console.error("  - " + failure);
  process.exit(1);
}
console.log(`ai instance client: ${cases.length + 12} checks passed`);
