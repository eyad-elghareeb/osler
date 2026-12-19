# The content pipeline

Commits: `2a5b962b` (dry run), `415fcb09` (batch publish and undo), `029e984d`
(screen and docs), `656f9c30` (undo rebuilds the tree and the index), migration
`0030`

## The problem

A broken file in a tree of forty used to be found by publishing the tree and
watching. And a publish could not be taken back: the previous bytes were gone as
soon as they were overwritten.

## The dry run

`src/content-pipeline.ts` is pure. Given what is staged and what is already
published (existence, etag, validation), it says what would change (new, changed,
already identical), what would be refused and why, and which manifests a publish
would touch. Reasons are codes, not sentences, so the screen writes them in the
reader's language.

Two rules make it trustworthy:

- **A file that cannot be published never counts as a change.** "12 new" while
  three would be refused is the lie this exists to prevent.
- **An etag that could not be compared counts as changed, never unchanged.**

`POST /v1/admin/content/pipeline/dry-run` reads staged keys (or discovers them),
heads both sides, parses JSON packs up to 2 MB and runs the same `validateContent`
the publish path runs, so the check and the publish cannot disagree. It is sized
from the same subrequest ledger as the publish, and it says when it stopped short
instead of implying the tree was checked whole.

## Batch publish, and the undo

`POST /v1/admin/content/publish-batch` publishes a set of staged keys through the
existing `publishStagedBatch` (no second copy of that logic), but first parks each
file's previous bytes under `content-batch-backup/<batch>/` and records the prior
etag. An etag cannot be turned back into an object, so the bytes have to be copied
before the overwrite.

`POST /v1/admin/content/batches/:id/undo` restores only what it can prove it owns:

- a file still exactly as the batch left it is restored, or deleted when the batch
  created it;
- a file someone else has published over since is reported as a conflict and left
  alone, because silently reverting another admin's publish is worse than refusing;
- a file whose copy failed is skipped, not called a conflict about a file the batch
  never touched.

The first call returns a plan rather than acting, and a partial run leaves the
batch open.

`656f9c30` fixed the half that was missing: the bytes are half the state. The
category manifest says which files exist, and the search index is synced from that
manifest. An undo restored the bytes and stopped, so afterwards the tree still
listed a file the undo had deleted (a client asked for it and got nothing) and the
search index still answered with a stem and a snippet for content that was gone.
The categories to rebuild now come from the keys the undo actually changed:
restored and deleted items only, since a conflict is another admin's publish and a
skip changed nothing. A failed rebuild is reported, not thrown and not swallowed:
the response carries `categories` and `manifestStale`.

## The screen

Admin only, matching what the Worker allows: the staged tree with each file's
change or its block reason (validation sentences included), publish the batch the
dry run approved, and undo a recent batch with its verdict and conflicts on screen.

Every reason is a code translated in the panel; nothing English arrives from the
Worker to be painted inside an Arabic screen. R2 keys are `dir="ltr"` with
`unicode-bidi: isolate`, and dates go through `dateLocale`. Rendered and inspected
in English light, English dark and Arabic.

## Docs

`docs/content-pipeline.md` covers the dry run's two rules, what a batch records and
why the bytes are parked before the overwrite, what undo refuses and why, and what
is deliberately not built.
