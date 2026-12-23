# Decisions grading (Gemini Decision 2)

Written-answer grading has three modes. `fast` and `full` call a text model;
`decisions` calls the Gemini Decisions API (`gemini-decision-2`), which
returns calibrated probabilities with zero output tokens instead of prose to
parse. This page records how that path works, how credentials reach it, and
what still has to happen before any student is graded by it.

## Status: reachable, not enabled

The path is wired end to end and deliberately dormant:

- `WrittenGradeMode` accepts `"decisions"`, and a stored student choice of
  `decisions` survives reload (`src/lib/osler/storage.ts`).
- `gradeWithAI` routes to it when the mode is selected
  (`src/lib/osler/grading.ts`, `src/lib/osler/decision-grade.ts`).
- **Nothing selects it.** No settings UI writes it, the default stays
  `fast`, and instance config (`defaults.ai.writtenGradeMode`) still only
  accepts `fast`/`full`, so no instance can default students onto a Preview
  model. Bulk grading also still uses the text model.

Enabling it is a product/cost decision, gated on a real call proving
`gemini-decision-2` answers on a real account key. The audit harness for
that check is [`gemini-decision-audit.md`](./gemini-decision-audit.md).
Until then this code spends nothing and changes no student's grading.

## How a call is shaped

One request per answer (`buildDecisionRequest` in
`src/lib/osler/decision-grade.ts`):

- one `noul` question per rubric criterion (`c0`, `c1`, …), asking for the
  probability the criterion is met; at or above 0.5 counts as met, and the
  probability is not clamped — the confidence is the point of the model;
- one `score` question over five ordered levels (worth 0/25/50/75/100);
  the API returns a probability-weighted expected level index, and the mark
  is interpolated between level values rather than rounded;
- the input carries the question, the model answer, and the student's
  answer. A response missing any asked-for answer is an error, never a
  silent zero.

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

- **Model unavailable to the account** (404 / not enabled): the one silent
  fallback — grading falls through to the text model in `fast` mode.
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
- Not yet proven: a live Decisions call on a real key, and threshold
  tuning on labelled answers. Both belong to the enabling decision above,
  not to this dormant wiring.
