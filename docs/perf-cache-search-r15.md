# Performance / caching / search round (2026-12-25)

Research pass against current Cloudflare guidance (Workers Cache API,
ETag/304, stale-while-revalidate / stale-if-error, R2 conditional and
range requests, D1 read replication via the Sessions API, D1
`rows_read` billing and composite-index discipline), compared with what
Osler already does, with the gaps that were worth closing measured
locally before/after. Nothing here was measured on the trial instance:
its D1 daily write budget was nearly exhausted that day, so every
number below is a local SQLite / fake-bucket measurement.

## Already in place (verified, not re-done)

- Canonical Cache API keys per cohort/semester, purge on publish,
  coalesced misses, ETag/304 on edge hits and on R2 misses, range-slice
  caching stored as 200 and re-stated as 206, paid bytes never entering
  the shared cache, service worker barred from `no-store` bytes.
- `private, max-age=…, stale-while-revalidate=…` on unversioned content
  JSON and manifests; immutable versioned URLs.
- In-isolate memos with generation guards (config, R2 JSON LRU bounded
  by entries and bytes, announcements bounded by schedule), per-request
  auth memo, one-row counters instead of history scans, dead-index
  drops (migrations 0055/0056).

## Search: the planner trap (fixed)

The MATCH query joined `search_fts` to `search_docs` with a plain JOIN
and filtered on `cohort_id` / `semester_id` / `category` / `pack_uid`.
SQLite's planner drove from the covering index on exactly those
columns and evaluated the FTS MATCH once per document row in the
cohort (`SCAN search_fts VIRTUAL TABLE INDEX 0:=M2`). Local SQLite,
8,000 documents, a two-token query matching 7,012:

| Shape | Result |
| --- | --- |
| Plain JOIN + cohort filter (count only) | did not finish in 60s |
| `CROSS JOIN` (FTS drives, docs probed by PK), same count | ~9ms median |
| Old page shape + CROSS JOIN | ~283ms median |
| Page-only join + `instr()` boosts + CROSS JOIN | ~104ms median |

`CROSS JOIN` is a join-order constraint in SQLite, so the fix is
structural, not a hint the planner can ignore, and D1 has no ANALYZE
statistics to rescue the plain join. The candidate layer now carries
only `id/title_fold/score`; display columns join back for the page
rows only; word-boundary title boosts use `instr()` over the padded
folded title instead of `LIKE '% form%'` (identical semantics on
folded text). Same rows, same order, same exact total — pinned by
`search-planner-r15.test.ts` and the existing search suites.

Also fixed in the same pass:

- The published-set cache key omitted the semester, so two semesters
  of one cohort with equal version stamps shared one published set.
  The key now carries cohort and semester; a test seeds both
  semesters with the same stamp and different packs.
- Category manifests on a cold published-set cache were read in
  series (one R2 round trip per category); they now read in parallel.
  They deliberately stay direct reads, not the shared R2 JSON memo:
  this set is the withdrawal authority and a manifest rewritten
  without a version bump must be seen by the next search.
- English verb forms join the query-only expansions: `diagnosing` /
  `treated` also search `diagnos` / `diagnose` / `treat`, the same
  one-way logic as plurals, with length floors and exceptions
  (`during`, `morning`). No reindex, no D1 writes. Labelled local set
  (10 queries, base-form documents): recall 2/10 → 10/10, MRR
  0.200 → 0.950.

## Evaluated and not applied

- **D1 read replication (Sessions API).** Replicas only serve queries
  made through `env.DB.withSession(...)`; plain binding queries always
  hit the primary. Adopting it means wrapping every read path and
  deciding per route whether replica lag is acceptable. For auth,
  entitlements and cohort membership a lagging read is an isolation
  bug, not a latency trade; for search the index already lags by
  design, but the published-set filter must stay authoritative.
  Enabling replication is also a per-database dashboard setting on
  each instance. Deferred until it can be rolled out route-by-route
  with bookmarks (`first-primary` for writes, bookmark continuation
  for read-your-writes) and measured on a disposable instance.
- **Candidate-pool reranking for search** (bm25 LIMIT 200, then title
  boosts, exact total from a separate count in the same batch):
  measured faster again on the synthetic worst case (~98ms vs ~104ms
  median, top-20 overlap 20/20), but it can drop a title-boosted
  document that bm25 ranks below the pool. Not worth the recall risk
  while the exact shape is this much cheaper than it was.
- **Negative caching of content 404s** stays off, as before: a path
  uploaded a second later would 404 for the negative TTL.
