# Hosting, versioning, backup and upgrades

Commits: `2a91febf` (worker-only hosting), `0dbfe5c3` (instance version),
`927977aa` and `39dcb0ea` (D1 and content restore), `38543185`, `349218c1`,
`de046389` (upgrade plan, run, window), `c754542c` and `acdbc999` (Instance
section), `1b50243c` and `ccd140da` (health), migration `0027`

## Worker-only hosting

`2a91febf`, `00c67a24`. An instance can serve the static export from the Worker
itself, opt-in at deploy time. An instance that hosts the app on Pages is
unchanged.

- `static-assets.ts` handles the RSC dot-path rewrite Next's client prefetches but
  the export writes with a slash, and serves the export's own 404 page for a
  navigation that matched nothing. The 404 has to be answered **before** the auth
  gate: a visitor who mistyped a URL is not signed in, and 401 is the wrong thing
  to tell them.
- Both are gated on the `ASSETS` binding, so Pages instances keep their exact
  behaviour.
- `deploy.mjs` adds the `[assets]` block to a config generated for that run when
  `out/` holds a finished export. It cannot live in `wrangler.toml`: a missing
  assets directory fails `wrangler deploy` outright, and every Pages-hosted
  instance has no `out/`.
- `worker-assets.mjs` reports what a deploy would upload, with Cloudflare's limits
  as warnings. An `out/` without `index.html` is a build that did not finish and is
  refused rather than published.
- `cloud.apiUrl` accepts `"same-origin"`, resolved to the page origin once in
  `getConfig` so the dozen modules that read the field still see an absolute URL.

`docs/worker-only-hosting.md` is the operator page.

## Which version is this instance on

`0dbfe5c3`. Nothing recorded it before, so nothing could say what an upgrade would
move an instance from. There are now three numbers, because they answer three
questions:

- **the recorded version**, written at deploy time (migration 0027:
  `instance_meta` plus an append-only `instance_upgrades` log);
- **the code version**, passed in by the deploy script as `BUILD_VERSION`, so a
  bundle that disagrees with the record is visible rather than silent;
- **the schema version**, read from wrangler's own `d1_migrations` table instead of
  being kept a second time and drifting.

`GET /v1/admin/instance/version` (admin only) reports all three with the recent
upgrade history. `PUT` records a version and appends one history row only when it
actually changed, so a redeploy of the same tag does not fill the log. The
recording is audited like any other admin action.

## Backup and restore

`927977aa`, `39dcb0ea`

The finding: `wrangler d1 export` refuses any database with a virtual table, and
this schema has `content_fts`. The generator's whole-database export therefore
failed on **every real instance**, and its restore refused to run because the
safety export in front of it failed first. The only undo that actually worked was
Time Travel.

- The guard recognises a virtual-table refusal and turns it into a plain sentence
  that names `content_fts`, says the backup was not taken and nothing was changed,
  and says what happens instead. A generic wrangler error used to read as "backup
  done, something odd".
- The export now lists the ordinary tables (skip list in the SQL: `sqlite_%`,
  `%_fts%`, `_cf_%`), exports each with `--no-schema`, and joins them into the one
  `.sql` file the rest of the app expects, so the path, the sha256, the R2 copy and
  the restore list all keep working. A restore applies that file and rebuilds
  `content_fts`; if the rebuild fails, the rows are still restored and the response
  carries `searchIndexRebuilt: false` with the command to fix it.
- Content restore verifies each object against its recorded sha256 first, because
  restoring a corrupted copy over a live one turns a backup into a second problem.
  A dry run reports what it would write and writes nothing. The cursor is an index
  into the manifest, so a restore that stops halfway resumes at the object it
  stopped on. `GET` on the same route says whether the backup binding exists and
  lists the runs, and the refusal names the exact command and the `wrangler.toml`
  block, because the bucket is the owner's to create.
- Five tests, including the one that matters: back up, empty the content bucket,
  restore, and compare every object byte for byte.

## The upgrade plan

`38543185`, `349218c1`, `de046389`

Doing the steps in the wrong order is how an instance ends up half moved, so the
order now lives in one place: check the version, back up the databases, copy the
content bucket, snapshot the files, apply the files, apply the migrations, record
where it ended.

The plan refuses rather than starting:

- no recorded version (the app cannot say what it is moving from, and guessing is
  worse than stopping);
- the same version again (that is a redeploy, not an upgrade);
- no `CONTENT_BACKUP` binding (an upgrade that cannot restore content is not an
  upgrade path);
- no databases found in `wrangler.toml`;
- migrations a human flagged as dropping or rewriting data;
- nothing to do at all.

Refusals are collected rather than returned one at a time, so an admin fixes one
screen instead of three rounds. The run then stops at the first failure and hands
back the way home: the backup file paths, the Time Travel bookmarks and the file
snapshot the copy left behind.

The window shows the plan before it runs, keeps Run disabled until the plan says it
can run and the content-backup box is ticked, and never reorders or repeats a step.
The order is the backend's, because a window that could reorder it would be a second
implementation of the same dangerous job.

## The Instance section

`c754542c`, `acdbc999`. It answers two questions an operator could not answer
before: which version is this instance running, and if the content bucket vanished
tonight, what would bring it back. The content half is a control, not a paragraph:
copy the bucket (start, then chunk until the manifest is complete), and verify the
last copy against its recorded shas. With no `CONTENT_BACKUP` bound it shows the
wrangler command and the toml block instead of a button that would fail.

The render review fixed six things a reading pass did not, and one of them is a
good example of why it matters: without isolation, `1.1.0-rc.2` rendered as
`rc.2-1.1.0`, and a history row stopped being two versions with an arrow between
them.

## Health

`1b50243c`, `ccd140da`, `3645102e`. `GET /v1/admin/health` reports the build id
when the platform supplies one, D1 reachability with user and invite counts, and
whether the content bucket answers a one-object list. Each probe catches its own
error, because a check that fails as a whole when one dependency is down tells an
operator nothing about which one. The admin page adds the gap between the server
clock and the device, and a red row naming the dependency that failed. Read-only,
and refused to a `content_admin`. `docs/instance-health.md` says how to read it.

## The runbooks were wrong

`7e8be97c`, `3dc12ce0`, `bdb5fc31`, `f21b1484`, `d002e977`

The restore runbook claimed nothing touched live data and then ran
`wrangler d1 export osler-cloud --remote --table users`: production user rows,
password hashes included, into `/tmp` and then into a freshly created remote D1 in
the same account. Its proof was a `COUNT(*)` match on that one table, which cannot
see a lossy restore. The rehearsal script had the same shape of problem in smaller
ways: it applied a remembered list of six migrations while the directory ships
thirty, and it called itself a drill.

- `scripts/restore-drill.mjs` is now `scripts/restore-rehearsal.mjs`. It discovers
  every migration each run, prints a preflight naming the source and destination,
  refuses a database or config name that looks like a real instance, and aborts on
  any wrangler call that is not `--local`.
- Its proof is four checks that fail differently: a sha256 digest over each table's
  rows (not counts), a comparison of every table, index and trigger between the two
  databases (D1 refuses `PRAGMA integrity_check`), three spot reads printed with
  their values, and a `content_fts MATCH` query that must find the restored
  content.
- `docs/instance-restore-drill.md` is now `docs/instance-backup-and-restore.md`. It
  drops the production export entirely, states what the rehearsal proves and what it
  does not, and describes the hosted path as a rehearsal in a disposable account
  with synthetic rows, with a dry run before any content restore.
- Four other runbooks still told admins to take a backup that cannot run; they were
  corrected, the index lists the new guide, the rehearsal says it needs wrangler
  installed instead of claiming "no network", and troubleshooting no longer tells
  operators to drop the audit table.
