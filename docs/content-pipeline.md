# The content pipeline

Publishing is the admin's most repeated job and the least forgiving: a pack
lands in `content-files/<category>/` and every student sees it. This is the loop
around it — check first, publish a batch, and be able to take the batch back.

Admin → Pipeline (`/admin/pipeline`).

## 1. The dry run

```
POST /v1/admin/content/pipeline/dry-run   { keys?: string[] }
```

With no `keys`, it discovers what is in `content-staging/`. For each file it
heads the staged object and the published one, parses JSON packs up to 2 MB and
runs the same `validateContent` the publish path runs, then answers:

| | |
| --- | --- |
| what will change | `new`, `changed`, `unchanged` (a published object with the same etag and size) |
| what will break | `invalid_key`, `unknown_category`, `invalid_content`, `missing_object` |
| what it costs | how many files a batch would move, and which manifests it would touch |

Two rules the report is built on:

- **A blocked file never counts as a change.** "12 new" while three of them would
  be refused is the lie this exists to prevent.
- **An etag that could not be compared counts as changed, never unchanged.**
  Publishing it is harmless; calling it unchanged could hide a real change.

Reasons travel as codes, not sentences: the screen is translated, and English
prose from the worker would appear verbatim inside an Arabic panel.

The dry run is sized from the same per-invocation subrequest ledger as the
publish (about three subrequests a file). It answers `partial: true` when the
budget stopped it short rather than implying the tree was checked whole.

## 2. Publishing a batch

```
POST /v1/admin/content/publish-batch   { keys: string[] }
```

It publishes through the same `publishStagedBatch` the older endpoint uses, so
there is one copy path, not two. What it adds is the record: before each file is
overwritten, the published object that was there is copied to
`content-batch-backup/<batch>/<relative key>` and its etag is written to
`content_publish_batch_items`. An etag cannot be turned back into an object, so
the bytes have to be parked before the overwrite, not after.

The response carries `batchId`, what published, what failed, and what is left
(`remaining`) for a re-send when the ledger ran out.

## 3. Undo

```
POST /v1/admin/content/batches/:id/undo
GET  /v1/admin/content/batches
```

Undo restores only what it can prove it owns. For each file:

| state of the file now | what undo does |
| --- | --- |
| still exactly what this batch published | restore the backup, or delete it when the batch created it |
| changed by someone else since | **refused**, reported as a conflict, left alone |
| gone | **refused**, reported as a conflict |
| this batch published nothing here (the copy failed) | skipped, and not called a conflict |

The middle two are the point. A second admin publishing over the same file is a
person's work, and silently reverting it is worse than refusing: the conflict is
reported and the file is left as it is.

The screen leads with one of four verdicts — `clean`, `partial_conflict`,
`all_conflict`, `nothing_to_undo` — and lists the conflicts by key.

An undo is a publish in reverse, so it goes through the same funnel a publish
does: for every category it actually changed, the category manifest is rebuilt
from what is in the bucket now, and the search index is synced from that
manifest. Without it the tree would still list a file the undo deleted — a
client asks for it and gets nothing — and search would keep answering with a
stem that is gone. The response names the categories it rebuilt and carries
`manifestStale` if one of those rebuilds failed: the files are back either way,
and the next publish in that category rebuilds the tree anyway.

## Migrations

`0030_content_publish_batches.sql` (batches, and per-file prior and new state).
Apply before deploying: `npm run db:migrate --prefix cloudflare/worker`. The
deploy workflow refuses to deploy with migrations pending.

## What is not built yet

- A scheduled or one-click "publish everything staged" — deliberately: the
  point of this item is that a person looks at the dry run first.
- Pruning `content-batch-backup/`. An undone batch deletes its backups; a batch
  that is never undone keeps them, which is the point (that is what makes it
  undoable), but nothing expires them yet.
- Diffs. The dry run says a file changed, not what changed inside it.
