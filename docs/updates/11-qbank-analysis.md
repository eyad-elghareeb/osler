# The analysis tool: a decision model over a bank

Commits: `b678d27a`, migration `0035`, `fa9fc4a7` (question quality analytics),
`d0fcfcb0` (atomic option matrix), `70db839b` (Analytics Engine, behind a flag)

Two different things live under "analytics" in this range, and they answer
different questions:

- **Question quality** (`fa9fc4a7`) measures how a question behaved: what students
  answered, how long they took, whether the strong students got it right. It is
  statistics over real attempts.
- **The analysis tool** (`b678d27a`) reads a bank and asks a model whether each
  question is *written* correctly. It is judgement, not statistics, and it never
  touches student data.

## The analysis tool

Read-only against content: it never writes a bank table, never publishes, and never
reads a deployed instance. It reads the bank's questions from D1, asks the Decision
model closed questions about each one, and stores what came back so an admin can
work through the flags later.

Four classes, from the harness that produced the rules: is the marked answer right,
does the question belong where it is filed, is it a near-duplicate, is it unfair as
written.

### Tables

`0035_qbank_analysis.sql`, three tables:

| Table | Job |
| --- | --- |
| `qbank_analysis_runs` | Model, classes, thresholds, totals, tokens, the estimate shown before the run, the pacing window |
| `qbank_analysis_checks` | One row per question the run looked at, flagged or clean. This is the resume marker, so a closed tab never re-buys an answer already paid for |
| `qbank_analysis_flags` | Code, probability, margin, the composed reason, a payload, a status |

### Routes

Under `/v1/admin/qbank-analysis`: banks with a per-bank cost, run creation gated on
confirm, a step route that processes one batch, paged flags with class and status
filters, flag status `open`/`agreed`/`ignored`, pause and resume.

The step route paces itself against the model's free-tier input-token budget and
refuses a batch that cannot fit, answering with `retryAfterSec`.

### The judging rules, carried over from the harness

- The model returns numbers, never sentences. Every reason is composed in code.
- An answer-key flag needs the model to prefer a different option by a margin of
  0.25 over the marked one.
- Thresholds are per class and recorded on the run, so a flag can be explained by
  the numbers that produced it rather than by a rule that has since changed.

### One key store, not two

The model call reuses the existing path: the admin's own `users.gemini_api_key`,
through the same `decryptField` the Gemini proxy uses, to the same AI-gateway base
from config. No second key store, no second proxy.

## Question quality

`fa9fc4a7`, `d0fcfcb0`. One row per (pack, item) in the telemetry shard, with
attempts/correct/wrong/skipped, timing sums, flag and reveal counts, and two
bounded JSON matrices: option x score-decile (exact grouped point-biserial
discrimination plus upper-band distractor uptake) and a timing histogram
(approximate p50/p90).

- `question_item_sources` is a `(user, session)` idempotency ledger, so a re-pushed
  session cannot double-count. Every counter upsert carries the `NOT EXISTS` guard
  `question_choice_stats` already uses.
- Aggregation runs fire-and-forget from the sync `PUT` path after the push commits,
  from the *incoming* session records, bounded per push and per day by the plan
  limits. Answer keys come from the pack's published (or draft) JSON in R2, cached
  per isolate.
- A daily cron backfills a page of stored session documents with a cursor in
  `analytics_job_state`, so an instance upgrading mid-year fills its history
  without a one-shot scan.
- `GET /v1/admin/analytics/question-quality` returns a pack list, or one pack's
  items with difficulty, discrimination, skip/flag/reveal rates, timing and the
  problem rule already applied (n>=30 to judge, n>=50 plus distractor evidence).

`d0fcfcb0` made the option matrix atomic: two sessions grading the same item at the
same instant could overwrite each other's cell, and that instant is exactly a class
finishing an exam near a deadline. Each affected cell is now incremented in place by
`json_set` inside the same single UPDATE that adds the scalar counters, so there is
no window and no extra billed write. The row is created first with a full zero grid,
so every `json_set` path is an in-range update. Because the counters and the matrix
can now only drift by a lost statement, `itemMetrics` exposes the invariant: the
matrix can never hold fewer choices than answered attempts, and a row that does is
reported as `matrixMismatch` and shown, not hidden.

## The Analytics Engine path

`70db839b`, behind `worker.analytics.learning` (only the literal `"ae"` turns it on,
checked before any point is built). See [`05-ai.md`](./05-ai.md) for the rules: the
instance tag on every point and every read, no throwing, the 250-point ceiling, the
sampling past 70% of the free daily budget, points emitted after the D1 counters
commit, and null on any read problem so the panel falls back to the histogram.

## What is not proven

- The analysis tool's model path has not been run against a real bank with a real
  key in this range. The rules, the pacing, the resume marker and the routes are
  tested; the model's answers are not.
- The Analytics Engine path has never run: no dataset, no account.
- Question quality is computed from stored session documents. It has been exercised
  against fixtures and the worker suite, not against a term of real sessions.
