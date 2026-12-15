# Backing up and restoring an instance, and proving it works

An instance holds two kinds of data and they need different handling:

| What | Where | How it is backed up | How it comes back |
|---|---|---|---|
| Users, content records, exams, counters | D1 (one to three databases) | The Instance Generator exports it, table by table | Applied back, then the search index is rebuilt |
| Packs, PDFs, images, every asset | The `CONTENT` R2 bucket | `POST /v1/admin/instance/content-backup` copies it into `CONTENT_BACKUP` | `action: restore`, after a dry run |

## Why the D1 backup exports table by table

Cloudflare's `wrangler d1 export` refuses any database that contains a virtual
table. This schema has one: `content_fts`, the FTS5 index created in
`cloudflare/worker/migrations/0001_schema.sql`. On a real instance the old
whole-database export failed with:

```
D1 Export error: cannot export databases with Virtual Tables (fts5)
```

That failure used to read like a backup that mostly worked. It now reads as a
sentence that names the table, says nothing was written, and says what happens
instead. What happens instead is what the generator does today: it lists the
ordinary tables, exports each one with `--no-schema`, joins them into a single
`.sql` file in `.osler-admin/d1-backups/`, and records its sha256. A restore
applies that file and then runs:

```sql
INSERT INTO content_fts(content_fts) VALUES('rebuild');
```

so the search index is rebuilt from the content table rather than copied.

**What the backup does not contain:** the schema. It is data only, because the
schema is what the migrations already produce. Restoring a backup into an
instance whose migrations are behind will leave rows for tables that do not
exist yet, so the upgrade path applies migrations first and restores second.

## Prove it in two minutes, without touching an instance

The repository ships a drill that rehearses the whole procedure against two
throwaway local databases:

```bash
node cloudflare/worker/scripts/restore-drill.mjs
```

Expected output, last lines:

```
schema: 6 migrations applied to both databases
rows: seeded 7 statements into drill-source
tables: 7 of 25 (the seeded ones; --all for every table)
export: 7 table(s) had rows to write
restore: data applied, content_fts rebuilt
ok   users                        rows   2 ->   2
...
ok   content_fts (rebuilt)        rows   1 ->   1

restore drill: every table came back identical, and the FTS index rebuilt to the same size
```

`--all` round-trips every real table instead of the seven the drill seeds; it
takes about two to three minutes, most of it wrangler starting up. `--keep`
leaves the two databases on disk to look at.

## Prove it against the instance you actually have

This uses a scratch database, so nothing touches live data. Replace
`osler-cloud` with the instance's database name.

```bash
# 1. A scratch database to restore into.
npx wrangler d1 create osler-restore-check

# 2. Export one table from the instance, data only.
npx wrangler d1 export osler-cloud --remote --table users --no-schema --output /tmp/users.sql

# 3. Put it into the scratch database. The schema first, from the migrations.
cd cloudflare/worker
npx wrangler d1 execute osler-restore-check --remote --file migrations/0001_schema.sql
npx wrangler d1 execute osler-restore-check --remote --file /tmp/users.sql

# 4. Compare. Both numbers must be the same.
npx wrangler d1 execute osler-cloud        --remote --json --command "SELECT COUNT(*) AS n FROM users"
npx wrangler d1 execute osler-restore-check --remote --json --command "SELECT COUNT(*) AS n FROM users"
```

Expected: the last two commands print the same `n`. If they do not, the backup
of that table is not a backup and the restore must not be trusted.

The same shape works for the search index, which is the part an export cannot
carry:

```bash
npx wrangler d1 execute osler-restore-check --remote --command "INSERT INTO content_fts(content_fts) VALUES('rebuild')"
npx wrangler d1 execute osler-restore-check --remote --json --command "SELECT COUNT(*) AS n FROM content_fts"
npx wrangler d1 execute osler-cloud          --remote --json --command "SELECT COUNT(*) AS n FROM content_fts"
```

Delete the scratch database when you are done:

```bash
npx wrangler d1 delete osler-restore-check
```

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

The test suite runs this end to end: it backs up, empties the content bucket,
restores, and compares every object byte for byte
(`cloudflare/worker/src/__tests__/content-backup.test.ts`).
