# The plan flag: what `worker.paidPlan` changes

Osler runs on Cloudflare's free tier by default and sizes every limit for it. If
the instance sits on a paid account, one flag in the instance config opens the
same knobs to what the paid tier actually carries:

```json
{
  "worker": {
    "paidPlan": true
  }
}
```

- **Default is free.** An instance that never sets the flag behaves exactly as it
  did before the flag existed.
- **Only a literal `true` reads as paid.** `"true"`, `1`, `"yes"`, `null` and a
  missing key all read as free. Free limits work on a paid instance; the reverse
  is what hard-fails, so the flag fails in the safe direction.
- **Nothing here narrows a limit on paid.** Every paid value is greater than or
  equal to its free value.
- **`paidPlan: true` on a free Cloudflare account opens ceilings the account
  does not have.** The flag describes the account's actual Cloudflare plan; it
  is not a feature toggle. Set it only when the account is really on the paid
  plan — on a free account the paid column (25,000 search rows per pass,
  900 subrequests, 300,000 ingest rows a day) spends against a 100,000-row
  daily D1 write budget that hard-fails every query once it is gone. Testing
  paid-only behaviour belongs on a paid account, or behind the per-pass
  `SEARCH_ROWS_WRITTEN_PER_PASS` override clamped down, never by flipping this
  flag on a free account.
- Where to set it: the admin app's **Configure** screen, the **Worker** section,
  the **Paid Cloudflare plan** switch. It is written into the instance config the
  same way the other worker settings are, so it can also be set with the config
  API (`PUT /v1/admin/config` with the full config body) or by editing
  `worker.paidPlan` in the R2 config object.

Every number below lives in `cloudflare/worker/src/plan-limits.ts`. That file is
the single table; nothing else in the worker hardcodes a plan-dependent limit.

One panel behaviour rides the same flag: deferred admin sections (the
"Load data" gates) fetch on arrival on a paid instance, with no manual
step, because the paid quota carries idle admin visits. A free instance
keeps the click-to-load bar exactly as before. The admin's persisted
Admin → Settings → Behavior choice still wins either way — an explicit
"off" restores the bar on a paid instance, an explicit "on" auto-loads on
a free one — and a route already clicked this browser session stays open.
The panel learns the flag as the single staff-only boolean
`instance.paidPlan` on `GET /v1/admin/me` (admin + content_admin; the
`/v1/admin` namespace is staff-gated, and `/v1/config` still drops the
whole `worker` section), never as the `worker.*` section itself. The
decision is `shouldAutoPrime` in
`src/components/osler/admin/opt-in-policy.ts`, pinned by
`npm run test:admin-autoload`.

| Knob | What it caps | Free | Paid |
| --- | --- | --- | --- |
| `unauthWriteDailyCap` | Shared backstop for the pre-auth write surface (guest presence, choice stats) | 25,000 rows/day | 250,000 rows/day |
| `qbankStatsDailyWriteCap` | Choice-stats report rows | 10,000/day | 100,000/day |
| `guestPresenceDailyWriteCap` | Guest presence upserts | 4,000/day | 40,000/day |
| `guestWriteDailyCap` | One guest credential's own daily budget | 3,000/day | 30,000/day |
| `analyticsDailyWriteCap` | Analytics event rows | 12,000/day | 120,000/day |
| `analyticsPresenceDailyWriteCap` | Analytics presence (`ping`) rows | 10,000/day | 100,000/day |
| `analyticsJsErrorDailyWriteCap` | Analytics `js_error` rows | 2,000/day | 20,000/day |
| `questionStatsDailyWriteCap` | Per-item question-quality counter rows | 20,000/day | 200,000/day |
| `ingestDailyWriteCap` | Attempt items + accepted reviews + D1 question-bank answers ingested (`POST /v1/attempts`, `POST /v1/reviews`, `POST /v1/question-banks/:id/answer`) | 30,000/day | 300,000/day |
| `opBudget` | Subrequests per bulk run and per publish asset copy | 40 | 900 |
| `rateMultiplier` | Multiplier on the capacity rate-limit buckets (see below) | 1× | 2× |
| `staleUploadAbortLimit` | Abandoned multipart uploads aborted per cron run | 100 | 400 |
| `pruneRowsPerRun` | Rows each retention sweep deletes per cron run, per table | 500 | 2,000 |
| `searchRowsWrittenPerPass` | Billed D1 rows one search-index refresh pass may write | 3,000/pass | 25,000/pass |
| `searchRowsWrittenPerDay` | Billed D1 rows search-index refresh may write per UTC day, all cohorts and callers | 12,000/day | 100,000/day |
| `bankBackfillRowsWrittenPerPass` | Billed D1 rows one question-bank backfill apply may write | 3,000/pass | 25,000/pass |

## Why these numbers

D1 does not degrade politely at a limit, it hard-fails queries, so the free
column is sized to stay inside the free tier with room left for the flows people
notice (login, sync, content):

- Free tier: 100,000 rows **written** per day (billed, so index maintenance
  counts — a row with two secondary indexes bills about four), 5M rows read per
  day, 100,000 Worker invocations per day. Counted at face value the free
  daily caps sum to 125,000 logical rows, but several overlap — the
  unauthenticated backstop contains choice stats and guest presence, and
  `js_error` rows sit inside the analytics cap — so the real worst case is
  below that sum, with the core flows (login, sync, content) still outside
  every cap. The caps shed telemetry and ingest first; they never shed a
  login.
- Paid tier: roughly 1.6M rows written per day (50M/month). The paid daily caps
  sum to 1,230,000 logical rows at face value (same overlaps), inside that
  budget with room for the rest of the app.
- `opBudget` is the per-invocation subrequest ledger. 40 is free-safe; 900 is the
  paid ceiling the worker already clamps to, because above about 1,000
  subrequests a paid invocation can die mid-loop, which is worse than converging
  over two runs.
- `searchRowsWrittenPerPass` bounds billed D1 rows written by one search-index
  refresh pass (the hourly cron sweep, shared across dirty categories, or one
  admin reindex of a category). The refresh is incremental — unchanged
  documents are never rewritten — so the cap only paces a first build or a mass
  publish: a pass that hits it stops partial, stays dirty with an honest
  `doc_count`, and the next pass writes only the remaining delta. Before this
  bound existed, the refresh delete-then-inserted every document each hour
  (~50K billed rows for a 7,800-document category), threw part-way, and
  repeated the same rebuild the next hour without ever completing.
  `SEARCH_ROWS_WRITTEN_PER_PASS` in wrangler `[vars]` overrides the plan value
  (clamped to 100–100,000).
- `searchRowsWrittenPerDay` is the same bound over a UTC day, counted in
  `daily_counters` under `search_refresh` and charged each category's real
  billed rows after it lands. The per-pass cap alone does not bound a day:
  the cron runs hourly, so 24 passes at the paid per-pass cap is 600,000
  rows, and the cron once created a fresh ledger per cohort, multiplying the
  per-pass cap by the cohort count on top of that. Now one ledger is shared
  across every cohort in a cron run, the daily counter is shared across
  cohorts, categories and callers (the admin reindex button charges it too),
  and an exhausted day leaves categories dirty to resume from the delta
  tomorrow. Four full passes a day is the pace: a first build completes over
  hours on paid, over days on free, and never at the expense of login, sync
  and content.
- `bankBackfillRowsWrittenPerPass` is the same bound for one question-bank
  backfill apply, at the same numbers. The apply used to insert row by row
  with no bound: a 7,800-question pack billed ~39K rows in one click and
  died on the subrequest wall part-way, answering 500 over a half-done
  import. Inserts now batch and charge the real `meta.rows_written`; a pass
  that hits the cap stops partial, reports `remaining`, and the dialog
  re-previews exactly the delta so continuing is one more confirm.
- `rateMultiplier` widens the capacity buckets, which exist to protect a free
  account's invocation and row budgets. A paid instance carries more of both. The
  per-bucket values themselves are in `cloudflare/worker/src/rate-buckets.ts`.

  It deliberately does NOT touch the security-shaped buckets: every `auth:*`
  bucket, `guest`, `guest:token`, `media:token`, `exam_user`, `pdf:text`/`pdf:text_user` (a
  parse is CPU, not capacity), the `ai:*` buckets (chat, key attach, voice
  session mint, admin-assistant turn — they spend provider quota or the
  instance AI allowance), the `gemini:*` proxy/live buckets (they spend
  the caller's upstream quota), the MCP OAuth and token-mint buckets
  (`mcp:register`, `mcp:authorize`, `mcp:token`, `mcp_token_mint` — credential
  surfaces), and the support-filing buckets (`ticket`, `ticket_user`,
  `seam:ticket`). Brute-force resistance, bot-check and credential mints, and
  the exam hall's per-user budget are not capacity questions — a bigger plan
  does not make guessing cheaper. That list is `PLAN_FIXED_BUCKETS` in the
  worker, and a test fails if a bucket in those families is ever left out.

## What deliberately does not move

These stay at their free value on a paid instance, because moving them needs work
that has not been done yet, or because the number is not about the account's
budget at all:

- **Pruning and retention windows** (30-day analytics, 90-day choice stats). They
  are about storage growth and query cost, not the daily write budget, and
  widening them on paid would change how long data is kept — a product decision,
  not a capacity one. How much of a backlog each cron run drains DOES move
  (`pruneRowsPerRun`), because that is bounded by what one invocation can do.
- **Cache TTLs** (edge TTLs, the 60-second config cache, the content-version
  stamp). These are about correctness and freshness, not capacity.
- **Upload and pack size ceilings** (multipart part size, pack asset count). They
  are bounded by R2 request limits and by what the client can assemble, not by
  the plan.
- **The exam, login and registration buckets.** Exam mode and auth are already
  sized for a NAT'd exam hall and for brute-force resistance; a bigger plan does
  not make a shared egress IP carry more students or make guessing cheaper.
- **Media-token and guest-credential lifetimes.** Their TTL is a security
  property, not a budget.

If any of those should move later, they belong in the same table in
`plan-limits.ts`, not in a second switch.
