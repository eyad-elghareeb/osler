# Hosting: free vs paid, and what costs money

Osler is designed to run comfortably on the **Cloudflare free tier**. This page consolidates the limits, realistic capacity and the patterns that turn a free deployment into an expensive one. It is the single page to hand to an operator or an agent before choosing a plan.

English · العربية *(translation in progress)*

## Short answer

A free Cloudflare deployment comfortably serves roughly **200–300 daily active users**, and the Worker is sized for about **1000 monthly active users** with a realistic peak of ~300 DAU (exam-season spikes ~600). Within that envelope the bill is **$0/month**. You move to a paid plan when you need more D1 row operations, larger sync capacity, or long-running bulk jobs — not because of ordinary student traffic.

| Resource | Free tier | Typical Osler peak (300 DAU) |
|---|---|---|
| Workers requests | 100,000/day | ~10,000–20,000/day |
| D1 rows read | 5,000,000/day (account-wide) | <200,000/day |
| D1 rows written | account-shared | ~15,000–35,000/day |
| D1 storage | 500 MB/database | <1 GB total |
| R2 storage | 10 GB-month | small (content packs) |
| R2 class A operations | 1,000,000/month | well within |
| Resend email | 100/day | verification/reset only |

Sources: [`hosting.md`](hosting.md) §2–3, [`deployment.md`](deployment.md) cost matrix, [`cloudflare-analytics.md`](cloudflare-analytics.md), and [`cloudflare/worker/README.md`](../cloudflare/worker/README.md) sizing notes.

## What the app does to stay cheap

- **Local-first** — most work happens in the browser's IndexedDB; the cloud is opt-in for accounts and sync.
- **Sharded D1** — sync data is split across up to six shards (~2.5 GB usable) plus a telemetry database. See [SELF-HOSTING.md](../SELF-HOSTING.md) §4 step 10.
- **Self-imposed caps** — analytics writes capped at 12,000 rows/day and question-stat writes at 10,000/day, and admin JSON responses cached for 60 seconds. The admin analytics panel is collapsed until "Load analytics" is clicked because **each analytics endpoint is a D1 read**.
- **Bulk operations are budget-bounded** — each invocation spends from an op ledger (free-safe 40, paid typically 800). See [bulk-ops-runbook.md](bulk-ops-runbook.md) and [rclone-direct-upload.md](rclone-direct-upload.md).

## D1 anti-patterns — avoid these

These are the things that actually make a free instance expensive or break it:

1. **Do not run whole-bucket admin operations in a `curl` loop or on a schedule.** `backfill`, `gc-orphans` and `regenerate-manifest` walk the entire content bucket and issue many D1/R2 calls. Run them deliberately from the desktop admin app or the MCP tools, never as a cron job. See [api-reference.md](api-reference.md) "Bulk operations".
2. **Do not poll admin routes repeatedly.** The admin analytics endpoints are D1 reads; the UI loads them lazily for this reason. A script that fetches them every few seconds will exhaust the daily row-read quota.
3. **Run shard migration in a low-traffic window.** `npm run db:shard` reads every sync row once. It uses 8 of the 10 free-tier D1 slots; plan before creating more databases.
4. **Avoid bulk folder renames.** Renaming a content folder can move thousands of R2 keys and changes pack uids, which resets saved sessions, SM-2 state and highlights. See [rclone-direct-upload.md](rclone-direct-upload.md).
5. **Keep analytics enabled only if you use it.** Students can now opt out in Settings → Privacy & Analytics; honor Do Not Track and Global Privacy Control signals.

## When to upgrade

Move to Workers Paid when any of these is true:

- You need more than the free per-invocation subrequest budget for large content imports (paid raises the ledger from 40 to 800 via `BULK_OP_BUDGET` — see [rclone-direct-upload.md](rclone-direct-upload.md)).
- D1 row reads or writes approach the daily cap because of genuine usage rather than a polling bug.
- You need more than ~2.5 GB of sync storage or more than ten D1 databases.
- You want guaranteed analytics retention and higher email volume.

Otherwise stay on free. Revisit the numbers in the admin → Analytics → Cloudflare Free Tier panel before changing plans.

## Search, caching and D1 read discipline

Folded in from the December 2025 performance/caching/search round so the
guidance survives that round note's removal:

- **FTS queries must drive from the FTS table.** A plain JOIN from
  `search_fts` to `search_docs` filtered by cohort/semester/category let
  SQLite's planner drive from the covering index and evaluate MATCH once
  per document (a common-term count did not finish in 60s locally at
  8,000 docs). `CROSS JOIN` is a join-order constraint in SQLite, so the
  fix is structural; D1 has no ANALYZE statistics to rescue a plain join.
  Keep the candidate layer narrow (`id/title_fold/score`), join display
  columns back for the page rows only, and use `instr()` over the padded
  folded title for word-boundary boosts instead of `LIKE '% form%'`.
- **Bound search billing by a candidate pool.** Exact totals, `bm25()`
  and boost ordering each force a full walk (40,034 rows_read for a
  common term's 20-row page). FTS5 `rank` with `ORDER BY rank LIMIT n`
  is a top-k walk; the pool is 500, title boosts re-rank inside it, and
  a filled pool reports `total` as a flagged lower bound (`totalCapped`).
  After: ~1,052 rows_read for the common term, bounded by the pool
  whatever the library size. The bounded recall risk: a title-boosted
  document ranked below the pool by weighted bm25 cannot enter the page.
- **Cache keys carry the full scope.** Canonical Cache API keys include
  cohort and semester, purge on publish, coalesce misses, serve
  ETag/304 on edge and R2 hits, store range slices as 200 and re-state
  as 206, never put paid bytes in the shared cache, and bar the service
  worker from `no-store` bytes. A published-set key that omitted the
  semester once let two semesters share one set — scope every key.
- **Deferred, deliberately:** D1 read replication (Sessions API) until it
  can roll out route-by-route with bookmarks, because a lagging read on
  auth/entitlements/cohort membership is an isolation bug, not a latency
  trade; and negative caching of content 404s, because a path uploaded a
  second later would 404 for the negative TTL.

## See also

[Hosting targets](hosting.md) · [Deployment runbooks](deployment.md) · [Environment & config](environment.md) · [Live quota panel](cloudflare-analytics.md) · [Rclone bulk upload](rclone-direct-upload.md) · [Agent setup guide](agent-setup.md)
