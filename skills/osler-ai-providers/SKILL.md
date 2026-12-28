---
name: osler-ai-providers
description: AI providers and Gemini Decisions grading in Osler — per-feature model choice, student-key-first funding, Decisions rubric grading, budgets and fallbacks. Use for AI/voice provider work.
---

# AI providers & Decisions

Canonical: `docs/ai-gateway.md`, `docs/decisions-grading.md`,
`docs/gemini-decision-audit.md`, `docs/voice-provider-seam.md`.

## Policy

- The admin chooses the model per feature; there is no single global
  model. A student-supplied key funds their usage first, the instance
  key after (voice order follows the same rule).
- Keys are secrets: stored through the instance settings/secret flow,
  never in the repo, config files committed to git, docs, or chat.
  The Worker forces the Decisions model name itself — a client must
  not be able to swap models by naming one.
- Every AI route is budgeted before it runs: price estimated input
  plus the output ceiling, not only past usage, and meter per user.
  Expensive routes get their own rate-limit buckets.

## Decisions grading

- Score = mean of rubric-criterion probabilities; strong/weak answers
  must separate cleanly. Disagreement between criteria escalates to a
  text model instead of averaging away.
- Written modes: fast = manual/textual, decisions = Decisions
  grading, full = a text model. Stored student choice is preserved;
  new/undecided students start on decisions with textual fallback.
- Fallback is explicit and truthful: if no key is configured or the
  provider errors, the UI says so — never silently grade with a
  different method than the label claims.

## Verify

Test with the exact request shape the Worker sends (model name,
rubric format) against a strong and a weak sample answer; check
budget refusal, missing-key refusal, and fallback labelling. Mock
provider responses in unit tests — CI must not spend real quota.
