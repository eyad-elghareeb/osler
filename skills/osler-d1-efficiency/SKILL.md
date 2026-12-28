---
name: osler-d1-efficiency
description: D1 read/write efficiency in Osler — rows_read/rows_written discipline, indexes, caching, caps and ledgers so a free-tier instance survives real load. Use for any Worker query, cron, search or sync change.
---

# D1 efficiency

Canonical: `docs/hosting-costs.md` (incl. search/cache discipline),
`docs/cloudflare-analytics.md`, `docs/bulk-ops-runbook.md`.

## Rules

1. Count rows, not queries. D1 bills `rows_read`/`rows_written`; one
   statement scanning 40k rows is worse than fifty indexed probes.
   Measure with real `meta.rows_read` on a seeded local DB before
   and after; state both numbers in the PR.
2. No full-slice recounts, no history scans for a counter (one-row
   counters), no `COUNT(*) OVER ()` totals on hot paths. Drop dead
   indexes — every index is a write cost on hot tables.
3. FTS drives: `CROSS JOIN` so MATCH runs once, candidate pool bounds
   billing, display columns join back for page rows only
   (`docs/hosting-costs.md`).
4. Cache with scoped keys: cohort+semester in every cache/storage
   key, purge on publish, ETag/304, coalesce misses, paid bytes never
   in shared caches, service worker barred from `no-store`.
5. Writes are capped and resumable: bulk/backfill/search-refresh work
   spends from a shared ledger with per-pass and daily caps; a repeat
   pass over unchanged data writes ~nothing. Cron jobs must be
   bounded and must not re-diff thousands of docs hourly when idle.
6. Aggregate client writes: sync/exam autosave on measured cadences
   with flush-on-hide/deadline bypasses; identical resends write zero.
7. Migrations: fresh chains are cheap; re-running heavy rebuilds on
   a full database is not. Prefer additive, indexed, resumable steps.

## Verify

Seed at realistic scale (thousands of docs/users), report rows
read/written per operation before/after, and check idle behaviour:
an idle hour should cost near-zero writes. Capacity claims state the
safe planning number, the maximum, and the bottleneck together,
labelled as estimates.
