# Backing up an instance, restoring it, and rehearsing both safely

An instance holds two kinds of data and they need different handling:

| What | Where | How it is backed up | How it comes back |
|---|---|---|---|
| Users, content records, exams, counters | D1 (one to three databases) | The Instance Generator exports it, table by table | Applied back into the same instance |
| Packs, PDFs, images, every asset, and the instance config document | The `CONTENT` R2 bucket | `POST /v1/admin/instance/content-backup` copies it into `CONTENT_BACKUP` | `action: restore`, after a dry run |

Two rules run through everything below. **A production database is never the
source of a rehearsal**, and **a live bucket is never the target of a restore**.
Rehearsing the procedure and recovering a real instance are different jobs with
different blast radii, and the document keeps them apart on purpose.

## Why the D1 backup exports table by table

Cloudflare's `wrangler d1 export` refuses any database that contains a virtual
table. This schema had one: `content_fts`, the FTS5 index created in
`cloudflare/worker/migrations/0001_schema.sql` and dropped in migration 0047
because nothing read it while its triggers taxed every content write. A
pre-0047 instance still carries it. On a real instance the old
whole-database export failed with:

```
D1 Export error: cannot export databases with Virtual Tables (fts5)
```

That failure used to read like a backup that mostly worked. It now reads as a
sentence that names the table, says nothing was written, and says what happens
instead. What happens instead is what the generator does today: it lists the
ordinary tables, exports each one with `--no-schema`, joins them into a single
`.sql` file in `.osler-admin/d1-backups/`, and records its sha256.

On a pre-0047 schema `content_fts` is maintained by triggers over
`content_objects`, so the index is never exported and never restored
directly: the rows land, and the triggers rebuild it as they do. The
table-by-table export keeps filtering it out either way, and the logical
restore rebuilds it only when the target schema still has it. The rehearsal
below checks that a current-schema restore carries no `content_fts` at all.

**What the backup does not contain:** the schema. It is data only, because the
schema is what the migrations already produce. Restoring a backup into an
instance whose migrations are behind will leave rows for tables that do not
exist yet, so the upgrade path applies migrations first and restores second.

Three exceptions, learned the hard way. First, some tables are created at
runtime, not by migrations — the AI worker's key tables
(`ai_instance_keys`, `ai_user_keys`) live in the core database and appear
the first time AI is configured. A backup of such an instance contains
those tables and their (encrypted) rows, so the logical restore recreates
exactly the manifest tables the migrations did not, from the schema
recorded in the manifest, before loading data. Without that step the
restore died on `no such table` and a backup of any AI-configured instance
was unrestorable. The same drift exists at column level: the exams worker
adds `exams.shuffle_choices` and `exam_attempts.option_order` through
guarded runtime ALTERs that no migration carries, so restore also adds
exactly the manifest columns a migration-built target lacks, and schema
verification compares column shapes rather than stored CREATE TABLE text
(whose column order depends on how each column arrived). Second, the
schema's foreign-key graph has a real cycle
(`users.semester_id` references `semesters`; `semesters.created_by`
references `users`, since migration 0044), and the backup's table ordering
used to refuse a cyclic graph — which made every core backup fail. The
ordering now breaks the cycle deterministically and restore loads with
`PRAGMA defer_foreign_keys`, with the `foreign_key_check` afterwards
proving integrity. Third, migrations seed rows (the default cohorts and
the `instance_settings` singleton), so a restore target checked for
emptiness after migrating was never empty and every core restore refused
itself; the check now runs before migrating, refuses targets holding real
data (rows in `users`/`exams`, or more rows than the backup carries), and
clears only the seed rows before loading. The local instance trial
(`npm run trial:local-instance`, see `docs/local-instance-trial.md`) proves
both end to end against a populated local instance, including that the
restored key still lists through the AI worker;
`scripts/d1-logical-backup.mjs` also accepts `--persist-to <dir>` (local
only) so a local instance in an explicit wrangler state directory can be
backed up and restored at all.

## The scratch rehearsal, and what it proves

`cloudflare/worker/scripts/restore-rehearsal.mjs` is a **rehearsal**, not a drill
against your instance. It creates two throwaway local D1 databases under a
temporary wrangler config, seeds synthetic rows into one, runs the real
export/restore procedure between them, and deletes both when it finishes.

```bash
node cloudflare/worker/scripts/restore-rehearsal.mjs
```

It opens with a preflight that prints what it is about to touch, and it refuses
to run if any database or config name looks like a real instance (`prod`,
`production`, `live`, `main`, `osler-cloud`):

```
rehearsal preflight
  source       drill-source  (local, disposable, synthetic rows only)
  destination  drill-scratch  (local, disposable, empty)
  config       /tmp/osler-restore-rehearsal-.../wrangler.toml
  migrations   43, 0001_schema.sql .. 0043_ticket_numbers.sql
  wrangler     --local only; this run never passes --remote
```

The counts in this block and the expected output below are what this
repository printed on the last real run (43 core migrations; dev has
since reached 45). They move every time a migration lands, so read them
as "these numbers should agree with each other and with the migration
count in the preflight", not as a fixed expected value. A run that
prints different numbers is not failing; a run whose numbers disagree
with its own preflight is.

The migrations are read from `cloudflare/worker/migrations` every run, so the
rehearsal always applies the schema this repository actually ships rather than a
list someone remembered to update. Every wrangler call it makes is checked to be
`--local`; a `--remote` argument aborts the run.

Expected output, last lines:

```
schema: 43 migrations applied to both databases
rows: seeded 7 statements into drill-source
tables: 7 of 51 (the seeded ones; --all for every table)
export: 7 table(s) had rows to write
restore: data applied
ok   users                        rows   2 ->   2  digest cf541dae46975f08
ok   sessions                     rows   1 ->   1  digest bcaca7defa95e058
ok   content_objects              rows   2 ->   2  digest 2f6030a5dcadb629
...
ok   schema objects               64 tables, 76 indexes, 3 triggers on both sides
ok   SELECT id, username, role FR [{"id":"u1","username":"eyad","role":"admin"},...]
ok   SELECT id, title FROM conten [{"id":"c1","title":"Pack one"},...]
ok   SELECT key, value FROM insta [{"key":"app_version","value":"v1.0.3"}]
ok   content_fts dropped          ["c2"]

rehearsal passed: 7 tables came back with identical row digests, the schema came back whole, 3 spot reads matched, and content_fts is gone.
```

Four checks, because each one fails differently:

- **Row digests, not row counts.** Every table is compared on a sha256 over its
  rows, so a restore that keeps the count and loses a column fails.
- **Schema objects.** Every table, index and trigger on the source exists on the
  destination. D1 refuses `PRAGMA integrity_check` (`SQLITE_AUTH`), so this
  comparison plus the read-backs is the structural proof available.
- **Spot reads.** A few real queries, printed with their values, so a person can
  see the rows rather than trust a number.
- **No dead index.** `content_fts` (dropped in 0047) is absent from the
  restored schema, and the seeded content is findable on `content_objects`.

`--all` round-trips every table instead of the seven the rehearsal seeds; it
takes longer, most of it wrangler starting up. `--keep` leaves the two databases
on disk to look at.

**What the rehearsal proves:** the export/restore procedure works against the
schema in this repository, and the checks above are the ones that catch a
partial or lossy restore.

**What it does not prove:** that a particular instance's backup file is complete
or current, anything about the R2 content bucket, or how the procedure behaves
against a database whose migrations are behind. It also cannot run against a
hosted database at all: it is local by construction.

## Rehearsing the hosted path, without touching production

The hosted procedure (create a database, export tables, execute them into the
destination) is the same shape, and it is worth rehearsing once before you need
it. Do it against a **disposable account, database and bucket, with synthetic
data** - a separate Cloudflare account if you have one, or a scratch database
and bucket in a project you are willing to delete.

Never rehearse by exporting a production table into a second database. That
copies real user rows - password hashes and salts included - into another live
database and onto the disk of whatever machine ran it, which is a data-handling
problem in exchange for a test you can run with fake rows instead.

1. In the disposable account, create the destination database and apply the
   schema the instance will have:

   ```bash
   cd cloudflare/worker
   for f in migrations/*.sql; do npx wrangler d1 execute rehearsal-db --remote --file "$f"; done
   ```

2. Seed synthetic rows: a couple of users, a content object, a session.
3. Export those tables from the disposable source and execute them into the
   destination, exactly as the generator does: `--table <t> --no-schema`.
4. Prove it the way the rehearsal does: row digests per table, the schema-object
   comparison, two or three spot reads, and a `content_fts MATCH` query.
5. Delete the disposable database and bucket.

Before any of it, print what you are about to touch and check the names yourself.
A command that names `osler-cloud` is a production command whatever the intent
was.

## Content, which is the half nothing else copies

D1 has Time Travel; the content bucket has neither Time Travel nor an export.
Losing it loses every pack, PDF and image.

1. Create the bucket once: `npx wrangler r2 bucket create osler-content-backup`,
   then add to `cloudflare/worker/wrangler.toml`:

   ```toml
   [[r2_buckets]]
   binding = "CONTENT_BACKUP"
   bucket_name = "osler-content-backup"
   ```

2. In the admin API, `GET /v1/admin/instance/content-backup` says whether the
   binding is there and lists the runs. With no binding it returns the command
   and the block above, rather than a backup that never happened.
3. `POST` with `{"action":"start"}`, then `{"action":"chunk","runId":"…","cursor":"…"}`
   until `done` is true. Each chunk copies up to 40 objects and records their
   sha256 in a manifest.
4. `{"action":"verify","runId":"…"}` reads the copy back and compares size and
   sha per object. That is the check that turns a copy into a backup.
5. `{"action":"restore-dry-run","runId":"…"}` says what a restore would write.
   `{"action":"restore","runId":"…"}` writes it, verifying each object against
   its recorded sha first, and refusing any object whose bytes changed.

A restore writes into the `CONTENT` bucket it is bound to, so the bucket is the
one thing you must check before running it: a dry run first, a verified backup
behind it, and never a restore pointed at a live bucket to "see what happens".
Rehearse restores against a disposable bucket with a handful of synthetic
objects.

Two scoping facts decide what a run actually holds. A run is **one cohort's
tree**: the content bucket is prefixed per cohort (`tenants/<cohort>/…`), the
backup walks the requesting cohort's prefix, and a manifest from another
cohort is refused on chunk, verify and restore alike, so an instance with
several cohorts needs a run per cohort. There is no server-side
all-cohorts action — the handler only ever holds one cohort's scoped
bucket — so the listing hands the operator the plan instead: `GET`
returns `plan` beside `runs` and `warnings`, naming every known cohort
that needs a run now (no complete run, or a stale one; the shared
instance-wide tree only when it holds content; an unknown cohort
never), each with the cohort path its run is driven on
(`/c/<cohort>/v1/admin/instance/content-backup`). The panel's
"back up every cohort that needs it" button walks that plan
sequentially — start, chunk to completion, verify, then the next
cohort — collecting each cohort's outcome by name, so one failure
neither cancels nor hides behind the others; an operator with a
terminal walks the same plan by hand, naming each cohort in the path
rather than trusting the session's own cohort. A cohort nobody runs
is not backed up, and the run listing now says so: `warnings` names
every known cohort with no complete run and every run whose cohort the
instance does not know, and starting a run for an unknown cohort returns
the same warning at start. A mistyped cohort name still produces a
config-only run that lists as complete — it is warned about, not
refused, because the registry may lag a real tree and a copy beats no
copy — and it stays listed until deleted by hand, so read the warnings,
the cohort and the object count before trusting a run. The warnings
have limits of their own: "known" is the cohort registry unioned with
the config host map and the cohorts the content registry names; the
shared tree warns only when the content registry says it holds
content, because the handler holds only a cohort-scoped bucket and
cannot list that tree, so content that reached it without a registry
row raises no warning. Coverage is also freshness: a cohort whose
newest complete run finished more than seven days ago — the documented
weekly cadence — warns as `cohort_backup_stale`, naming the run and
its age in days, and joins the plan as `stale`; a fresh incomplete run
does not clear it, because a copy that stopped halfway is not a copy.
The panel shows the same warnings and names each run's cohort; its
single-run button still runs only the cohort the panel session
resolves to, which is exactly what the warnings then qualify, and the
all-cohorts button beside it walks the plan. And the instance config document, `_osler.config.json`, lives
at the bucket root, outside every cohort prefix — the one document that
says which cohorts exist cannot live under one. The backup copies it
explicitly beside the listing, and a restore lands it back at the root;
before that was done, a content backup held every pack and the qid index
while silently leaving the config behind, so a restored instance served its
content under default settings. An instance that has never written a config
simply has no config entry in the manifest. The config in a run is the
config as of that run: restoring several cohorts from runs taken at
different times lands the config of whichever run was restored last, so
take the runs together and restore them together.

Where the copies sit matters as much. Each run's objects live in the backup
bucket under `content-backup-objects/<runId>/`, recorded as `objectsPrefix`
in the manifest — not at their content keys. Every cohort has a qbank
manifest and a qid index at the same unprefixed key, and two batches can
hold a pack at the same path, so runs copied to the bucket root overwrote
each other: the second cohort's run destroyed the first's copy, whose
manifest then pointed at bytes it never recorded, failing verification and
refusing restore as corrupted. A newer run of the same cohort did the same
to the older one — the run an operator reaches for when the newer content
is the problem. Runs taken before the separation have no `objectsPrefix`
and their objects are still read at the bucket root, where they were
written; only the newest such run per cohort is intact, for the reason
above. The separation costs a full copy per run: there is no deduplication
between runs and no retention pruning, so the backup bucket grows by one
tree per run until the operator deletes old runs by hand. A restore writes
the manifest's objects and deletes nothing — objects the manifest does not
name (a pack published after the backup, say) stay in the content bucket,
so a restore is a floor under the content, not a rewind of it.

The test suite runs this end to end: it backs up, empties the content bucket,
restores, and compares every object byte for byte
(`cloudflare/worker/src/__tests__/content-backup.test.ts`), and the
cohort-scoped cases drive the same module through the real scoped bucket
(`content-backup-cohort.test.ts`), including two cohorts sharing one backup
bucket at the same relative keys and an earlier run surviving a later one.
The local instance trial (`npm run trial:local-instance`, see
`docs/local-instance-trial.md`) proves the whole-instance shape locally with
two cohorts and the shared tree: the listing warns for each cohort with no
complete run, a mistyped cohort completes config-only while named as
unknown, D1 restore alone leaves config, all three pack bodies and both
batch qid searches absent, then each tree's content restore — dry run
first, chunked, on its own cohort path — brings its own tree back, and
restoring the batches leaves the shared tree absent until its run is
restored too.

## What an instance owner has to do

1. Run the scratch rehearsal once on the machine that will do the work:
   `node cloudflare/worker/scripts/restore-rehearsal.mjs`. It needs Node and
   `wrangler` installed (`npx` fetches it the first time); it needs no Cloudflare
   account, no credentials and no instance data.
2. Bind a backup bucket, then take a content backup run for every cohort
   the instance holds (the shared tree included, if it holds content) and
   verify each run after all of them are taken — that order is what proves
   the runs did not overwrite each other.
3. Rehearse the hosted path once in a disposable account with synthetic rows, as
   above. It is the only way to see the remote procedure work before a bad day.
4. Write down, somewhere you will find it, which database and bucket are
   production. Every command in this document that names one should have been
   typed on purpose.
