# Bulk operations runbook — limits, flows, recovery

How the worker survives 1000+ files and 200 MB+ packs without falling over,
and what to do when something still does. All bulk endpoints are **admin
only** (`content_admin` → 403).

Every bounded loop below sizes itself against a **shared per-invocation
ledger** (`planLedger`/`opReserve`/`listingPageCap` in
`src/backfill-scope.ts`): each R2/D1 call counts about one, and a loop stops
while headroom is left rather than dying mid-loop. The budget follows the
plan the instance declares: the free-safe **40** on Workers Free (≈50
subrequests per invocation) and **900** on a paid plan (≈1000 subrequests).
The flag is `worker.paidPlan` in the osler config — the Worker reads it from
the live config document (`_osler.config.json` in R2), so publish it there
(Admin panel → Config, or the `update_config` MCP tool) for it to take
effect. `BULK_OP_BUDGET` in `wrangler.toml [vars]` still overrides the budget
*number* (never above the paid ceiling of 900).

Every flow below works unchanged on both plans; the ceilings that depend on
the plan are marked **Free / paid** in the table.

Three ledger rules the loops depend on (each has a test):

- **`listingPageCap`** — a keyspace walk may spend at most a quarter of the
  remaining ledger. A walk that eats the whole budget advances its cursor
  past keys it never adopted, so every subsequent run rescans from the top
  and the import never converges.
- **Atomic pages** — `copy-prefix` shrinks its page size to fit the remaining
  budget, so a resume cursor never skips an unprocessed key. `copied` is
  approximate; completion is the contract.
- **Truncation is reported** — a stopped copy answers `assetsTruncated` /
  `complete:false` / `remaining:N`, never a silent partial success.

## 1. Hard limits

| Operation | Limit | Why | What happens past it |
|---|---|---|---|
| Single object (R2) | 5 GiB | R2 multipart ceiling | `init`/`part` refuse with 400/413 before bytes move |
| Single part upload | 64 MB/request | Worker body cap | 413; client uses 8 MB parts |
| Multipart part floor | 5 MB (non-final) | R2 rule | `complete` returns 400 naming the part |
| In-flight uploads/admin | 10 | Billing guard | 429; finish or abort one first |
| MPU rows/parts lifetime | 24 h | Cron sweep | Abandoned uploads vanish; resume within a day |
| Single request JSON body | 30 MB | `readJsonLarge` | 413; managed packs must fit (see below) |
| Managed pack file | 30 MB | Must parse/validate/serve as JSON | Adopt refuses with a clear error — split the pack or host as library PDF |
| Adopt images/pack | 200 files | Op budget | Pack is NOT adopted; retried whole next run (idempotent puts) with `imagesTruncated` in `errors` — never silently imageless |
| Adopt files/run | 40 Free / 300 paid (default 20) | Ledger budget | `complete:false` + `remaining`; re-call (auto-loopers do) |
| Adopt listing/run | `listingPageCap` (8 pages Free, 217 paid) | Ledger budget | Cursor-resumed (`nextCursor`); limit-cut leftovers rescan from the top - the exact-match registry makes re-seen keys harmless |
| Manifest metadata/run | 60 files (incremental/scope), 200 (full) | 1 GET per uncached file | Nodes flag `countsStale`; manifest `"partial"`; re-run converges via the persisted per-file cache |
| Folder listing (incremental) | 10 pages ≈ 10k direct children | Subrequest budget | Wider than any sane pack folder; past it, narrow the layout |
| Verify listing | 20 pages ≈ 20k keys | Read-only preflight | `truncated:true` — counts are a floor, not a census |
| Copy keys/call | 15 (max 40 Free / 300 paid) | get+put per key | Cursor resume; manifests regen only on `complete` |
| Publish staged/run | ledger-sized head (14 Free / 300 paid) | get+put+delete per key | Pending-only re-sends; `skippedKeys` drop cleanly |
| Rename/delete/orphan runs | ledger-sized head | Same arithmetic | Same loop-until-`complete` contract |
| Publish/adopt asset copy | ledger-sized head | 1 list + get+put per asset | `assetsTruncated:true` in the response/audit — body is live, images are not all there yet |

Memory rule: **no R2 object is ever fully buffered on copy/serve paths.**
Publish, rename, copy-prefix, pack-asset copy, image copy and raw downloads
stream (`get` body → `put`/Response). Only JSON pack bodies are read as
text — and those are capped at 30 MB (checked via R2 metadata *before*
downloading). A 200 MB video flows through a few KB of buffers.

## 2. The flows

**Big single file (200 MB+ video/PDF):**
`uploadFileSmart` → multipart init (8 MB parts, ×3 concurrency) → parts →
complete. Progress persists per part to `localStorage osler-mpu-resume:`
(entries namespaced by key+size, cleared on complete/abort). A crashed tab
re-probes `GET upload-multipart/status` and uploads only missing parts —
resumption requires BOTH the server part row and the local etag; anything
else is re-uploaded (idempotent overwrite). Only verdict errors (4xx≠429)
abort; blips keep staged parts for resume. Stale uploads die in the 24 h
cron sweep regardless.

**Big folder (1000+ packs):**
rclone/`copy-prefix` into `content-files/` → `adopt-folder` loop until
`complete:true` (thread `nextCursor` while present; the client auto-looper
does, with a 2-strike no-progress guard). Each run: cursor-resumed
verify-list → adopt ≤40 via the shared core (identical type inference,
title override, sibling `images/` copy, 30 MB guard) → scoped subtree
manifest rebuild → combined response. `complete` requires listing
exhausted AND adoption done AND manifest converged.

Manifest metadata costs zero R2 for adopted files (bodies already in hand)
and zero for unchanged files (per-file `{counts,tags,stations,size,etag}`
cache persisted in the manifest node itself — a content edit changes
size/etag and invalidates just that file). Only genuinely
new/edited/legacy-uncached files spend GETs from the 60/run budget, with
`countsStale` + `"partial"` until converged. Registry matching is exact
`published_r2_key` with `LIKE … ESCAPE '\'` (folder names containing `%`
or `_` match literally), so the `pack.json`-in-every-folder layout can
never alias and re-runs are idempotent.

**Reorganize inside R2:** `copy-prefix` (duplicate, any categories) /
`r2-rename-prefix` (move, same category). Copies are loose files — adopt
the destination after. Renames repoint D1; copies do not. Neither nests
(a folder can never be copied/moved into itself).

## Folder-scoped regeneration invariants (permanent — do not simplify)

Two rules that a scope depends on, both found the hard way when a display
rename silently refused to apply. They are NOT temporary and must not be
"cleaned up":

1. **`listingTruncated` means "we stopped before the end", not "there is
   another page."** R2 reports `truncated: true` on the first page of *any*
   scope over 1000 keys, including one that completes on its second page.
   Setting the flag on that (as it once was) labels every multi-page scope
   incomplete, which forces the merge into upsert-only mode — the stale-node
   drop then never runs, so a renamed or removed folder stays in the manifest
   forever and its old title survives every regeneration. The flag is set only
   when the page cap or the ledger actually stops the scan.
2. **Snapshot the previous nodes before pruning them.** The builder reads the
   previous node's `fileMeta` cache to avoid re-fetching pack bodies it already
   knows. Pruning first guarantees an empty cache on every run, so each pass
   re-fetches the alphabetically-first packs, exhausts the metadata budget and
   marks the rest stale — a scope that can never converge. Snapshots are taken
   before the prune and passed through as `oldNode`.

Both are covered by `cloudflare/worker/src/__tests__/` regeneration tests; if
you touch the listing or merge paths, run the worker suite first.

**From the Content Studio:** *More → Verify folder* and *More → Copy
folder*, both admin-gated and prefilled from the folder on screen. Verify is
read-only and reports keys / content files / media files / already-adopted plus
a sample, which is the preflight worth doing first — on Free a single adopt call
handles a handful of packs, so a wrong target otherwise surfaces runs later.
Copy drives the server-side loop with progress and a working **Stop**; a stopped
run reports how many keys landed. Both validate the prefix locally
(`folder-prefix.ts`) for instant feedback; `npm run audit:prefix` keeps that
mirror honest against the worker's parser.

## 2b. Required migration

`0014_content_published_key_unique.sql` adds a partial UNIQUE index on
`published_r2_key`, so a code path that forgets the adopt registry guard fails
at write time instead of silently shadowing a published pack. It **dedupes
first** — creating the index over existing duplicates would abort mid-migration
— keeping the row that owns the published copy, then the oldest, with `id` as a
deterministic tie-break.

```bash
cd cloudflare/worker && npm run db:migrate      # or db:migrate:local
```

Losers' managed working copies (`content/<type>/<uuid>/…`) become unreferenced
and are swept by `gc-orphans`. Nothing under `content-files/` is touched: that
key is still served, from the survivor. Prove it before you apply it:
`npm run test:migrations` in the repo root runs the real migration against real
SQLite with seeded duplicates.

## 3. Failure recovery

- Upload stalls mid-file → retry the same action; resume continues it.
- `complete:false` + `remaining:N` → re-call (all auto-loopers do, with
  300 ms spacing and 5xx/429 backoff).
- `manifest: "partial"` → re-call; per-file cache makes each pass cheaper.
- `listingTruncated` / `staleFolders` naming a scope → narrow the prefix;
  scoped rebuilds never prune unseen folders (upsert-only under truncation).
- `errors[]` naming a file → fix or remove the file, re-run.
- `assetsTruncated:true` on a publish or adopt → the pack body is live but
  its images are not all copied. Re-run `adopt-folder` on that folder (the
  puts are idempotent) or copy the remaining pack files into the published
  folder before students read it.
- `DB write failed` (500) → rows commit per 25-batch; re-run resumes past
  committed rows.
- `too many in-flight uploads` (429) → `abort` the stale `uploadId`(s).
- Suspected orphans → `gc-orphans` loop, then re-adopt.

## 4. Monitoring

Every bulk endpoint writes an `admin_audit` row (`backfill_content`,
`adopt_folder`, `copy_prefix`, `publish_staged`, `regenerate_manifest*`,
`gc_orphans`) with counts and completion — the audit trail IS the
dashboard. `get_content_version` confirms the student-visible stamp moved;
`verify-prefix` confirms what physically landed (`truncated:true` means
the listing capped — narrow the prefix).

## 5. Invariants worth knowing before you edit this code

- **One ledger per invocation.** Every bulk loop sizes itself from a single
  `ledgerFrom(env)` and stops while `opReserve` headroom remains. A loop with
  its own hard-coded page cap is a bug — it dies on a free plan instead of
  converging.
- **Listing gets at most a quarter of the ledger** (`listingPageCap`). A walk
  that spends the whole ledger advances its cursor past keys it never had
  budget to adopt; the next run rescans from the top and the import livelocks
  forever.
- **Half-finished work must be REPORTED.** `complete:false`, `truncated:true`,
  `assetsTruncated:true`, `remaining` — a silent truncation is exactly the bug
  class that used to present as images randomly 404ing for students.
- **The registry guard.** Adopt paths insert `… SELECT … WHERE NOT EXISTS
  (SELECT 1 FROM content_objects WHERE published_r2_key = ?)` so a concurrent
  run cannot adopt one pack twice; the loser sees `meta.changes === 0` and
  must not count it as progress. `npm run audit:content-inserts` (part of
  `npm test`) fails if that guard is dropped, if a column name is not in the
  migrations, or if a placeholder count drifts from the column list. It lives
  in a script rather than a test because the suite runs inside workerd, where
  host filesystem reads do not work.
- **`copied` is approximate; completion is the contract.** Copy pages are
  atomic so a resume cursor never skips a key, which means the per-run count
  can overshoot `maxKeys` by up to one page.
- **The category list lives once.** `BACKFILL_CATEGORIES` is the source of
  truth; `CATEGORY_TYPE_MAP` in `r2-keys.ts` is the table and is tied to it by
  a compile-time assertion in both directions. `npm run audit:prefix` asserts
  the client-side mirror in the admin dialogs still agrees. Adding a category to
  one place and not another fails `tsc` or the audit, never a support ticket.
