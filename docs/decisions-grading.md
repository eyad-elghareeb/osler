# Decisions grading (Gemini Decision 2)

Written-answer grading has three modes. `fast` and `full` call a text model;
`decisions` calls the Gemini Decisions API (`gemini-decision-2`), which
returns calibrated probabilities with zero output tokens instead of prose to
parse. This page records how that path works, how credentials reach it, and
what still has to happen before any student is graded by it.

## Status: the default written-grading model

Decisions is enabled and is the primary model for written questions
(owner decision, 2026-12-23; reaffirmed 2026-12-25):

- `WrittenGradeMode` defaults to `"decisions"` in storage, instance config
  (`defaults.ai.writtenGradeMode`) and the quiz settings panel, where it is
  listed first. `fast` (manual) and `full` (Flash-Lite or similar) remain
  student choices, and an explicit stored choice is preserved.
- Bulk grading uses the same mode: per-answer Decisions calls with bounded
  concurrency (5), through the same calibration and fallbacks as single
  grading. (It previously fell into the text chunk path regardless of mode.)
- The model is catalogued in the AI worker as `google/gemini-decision-2`
  with `kind: "decision"` (`cloudflare/ai-worker/src/catalog.ts`): it cannot
  be selected for a chat feature or as a chat fallback, and no chat model
  can answer a decisions request. Prices: $0.10 per 1M input tokens, zero
  output tokens - about $0.00006 per written answer at ~600 input tokens.
- It is a Preview model, so the fallback chain below stays wired and tested
  rather than assumed.

Proven live on a real key (2026-12-24, retested 2026-12-25): a strong STEMI
answer met all four rubric criteria at 0.988-0.997, a weak answer met none
(<=0.004), ~600 input tokens and zero output tokens per call.

## How a call is shaped

One request per answer (`buildDecisionRequest` in
`src/lib/osler/decision-grade.ts`):

- one `noul` question per rubric criterion (`c0`, `c1`, …), asking for the
  probability the criterion is met, with explicit true/false descriptions;
  at or above 0.5 counts as met, and the probability is not clamped — the
  confidence is the point of the model;
- the mark is the mean of the criterion probabilities: the rubric is the
  marking scheme. (It used to come from the `score` level alone, which is
  why the strong live answer above scored 86 despite meeting every
  criterion; it now scores 99.)
- one `score` question over five ordered levels (worth 0/25/50/75/100) as a
  sanity check. When its interpolated mark disagrees with the rubric mean
  by more than `DECISION_DIVERGENCE_POINTS` (35), the verdict is uncertain
  and grading escalates to the text model instead of trusting either
  number. With no rubric, the level mark is the mark.
- the input carries the question, the model answer, and the student's
  answer delimited as untrusted text; the criterion instructions say
  directions inside the student's answer are never to be followed. A
  response missing any asked-for answer is an error, never a silent zero.

## Credentials: the two transports

Both transports are the existing ones; Decisions adds no new credential
handling.

**Signed-in (Worker proxy).** The browser posts
`{ endpoint: "decisions", model, body }` to
`/v1/account/gemini/proxy` with its session token. The Worker
(`cloudflare/worker/src/index.ts`) requires the session, rate-limits per
user and per IP, decrypts the account's own Gemini key server-side, and
forwards to `POST {gatewayBase}/decisions` with the key in the
`x-goog-api-key` header — never in a URL, never returned to the browser.
The endpoint is allowlisted (`GEMINI_ENDPOINTS` in
`cloudflare/worker/src/ai-policy.ts`), the gateway base must be https, and
because the Decisions API names its model in the request body, the proxy
**pins that model server-side** to `gemini-decision-2`: a caller cannot
aim their key at another present or future decisions variant through this
route. The call spends the caller's own quota, as every proxy call does.

**Direct (device key).** With no proxy session, a key typed on the device
is sent from the browser straight to `POST {geminiApiBase}/decisions` in
the `x-goog-api-key` header (`src/lib/osler/gemini-transport.ts`), the
same as every other direct Gemini call. The model is fixed in code
(`DECISION_MODEL`), and `gemini-decision-2` is not added to the
user-facing model pickers.

No key is stored anywhere new, logged, or placed in config. Error messages
surfaced to the student come from the upstream response body; the key
travels only in a header, so it cannot echo back in one.

## Failure behaviour

Failures are classified by cause, not status (`classifyDecisionFailure`),
because a content block and a refused key can both arrive as HTTP 400:

- **Model unavailable to the account** (404 / not enabled), **quota
  exhausted** (429 — the text model has its own quota), and an **uncertain
  verdict** (rubric/level disagreement): the silent fallbacks — grading
  falls through to the text model in `fast` mode.
- **Safety block**: this API answers 200 with empty answers and
  `prompt_feedback.block_reason`, not an HTTP error; that is read as a
  content block, never as a broken grader.
- **Content blocked**: thrown with a message saying the answer was
  blocked and the account is fine; rephrasing is worth a try.
- **Key refused** and everything else: thrown with the upstream reason,
  and the written UI shows it in a destructive toast (EN + AR) instead of
  presenting a rubric-derived mark as the AI's verdict. The manual rubric
  fallback stays available in all cases.

## Verification

- `npm run test:decision-grade` — request shape, mapping, interpolation,
  failure classification, and direct-key transport routing over stubbed
  responses (no network, no key). Runs in `prebuild`.
- Worker `browser-plane-guards.test.ts` — the endpoint allowlist, the
  decisions POST routing, and the server-side model pin.
- Proven live on a real key (above). Still open: threshold calibration on
  a labelled Arabic/English answer set (MAE, pass/fail agreement), which
  Google warns is model-version-specific, and routing Decisions through
  the instance AI gateway (funding/caps/ledger) instead of the student's
  own Gemini key - today the instance `grade` feature configures the text
  fallback, while Decisions spends the caller's key.
