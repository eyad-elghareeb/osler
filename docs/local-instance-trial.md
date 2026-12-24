# Local instance trial

The disposable-instance trial, without a disposable account: everything runs
on one machine, against local D1/R2/Durable Objects, with no Cloudflare
account, no deploy and no remote database. Nothing here touches a real
instance or real student data.

```bash
npm run trial:local-instance          # from the repo root
npm run trial:local-instance -- --keep  # keep the scratch dir and print it
```

Prerequisite: `npm install` in `cloudflare/worker` (the script uses that
wrangler). Expect a few minutes on an idle machine — each `wrangler`
invocation starts workerd — and longer under load. It is deliberately not
part of `prebuild`: the SQLite-level migration proof already runs there
(`test:cohort-qid-local`, `test:cohort-legacy-upgrade`, `test:migrations`),
and this trial exists for the layer those cannot reach.

## What it proves

`scripts/local-instance-trial.mjs` drives the real `wrangler` CLI and a real
`wrangler dev` server over HTTP, in one temp directory:

1. **Fresh instance from zero.** Core and exams migrations applied with the
   shipped `cloudflare/worker/wrangler.toml` to empty local databases; the
   sync, telemetry and cohort-native fresh (`migrations-fresh`) chains
   applied to their own empty local databases through a generated config
   (the shipped config leaves those bindings opt-in).
2. **Smoke over HTTP.** Health; register, login, `auth/me`; sync
   push/pull/head; a realtime ticket (the Durable Object binding answering);
   seeded-admin login, stats, users, cohorts, health, exams and
   question-bank listings; a student refused admin stats; instance config
   written through the admin route (exams enabled) and read back publicly;
   a quiz pack created and published in the default cohort, read by the
   student with its manifest; the hourly cron trigger fired through
   wrangler's local scheduled endpoint, after which the pack's qid resolves
   through search; an exam pack authored, scheduled, listed, started (with
   no answer key in the payload) and submitted; question-bank listing; a
   second cohort (`2027`) with its own student and its own pack published
   at the same target path as the default cohort's — same relative keys,
   different bytes — each student reading only their own pack, the
   cross-cohort read refused, and qid search resolving each cohort's qid
   only for its own student after a second cron pass; a third pack in
   the shared instance-wide tree at that same target path, read back on
   the shared path as admin with the default pack unchanged; and a
   cohort reassignment to a named batch, the cross-cohort read refused,
   then moved back.
3. **Restart persistence.** The dev server stops and starts again on the
   same `--persist-to` directory; the account and the published pack are
   still there.
4. **Upgrade in place.** A second instance built only to core `0018` and
   exams `0002` (the pre-cohort schema), seeded with a legacy admin, student
   and sync document, then migrated to head with the shipped config and
   served: the legacy student still logs in, still reads their sync data,
   and lands in the default cohort. Then the upgrade a real instance
   actually faces: a third instance built to core `0023` and exams `0004` —
   the exact schema `main` ships — seeded with cohort-era data (a student
   in the named `2026` cohort, a sync document, an audit row in the
   `0022`-rebuilt table, a scheduled exam in that cohort with a submitted,
   graded attempt), migrated to head with the shipped config and served:
   the student and admin still log in, the sync record and the `2026`
   cohort survive, and the exam is still listed for its cohort's student
   and for the admin. This is the release path: every migration after
   `0023`/`0004` meeting data written by the schema a live instance runs
   today.
5. **Side workers and wiring.** The email relay and the AI worker run
   locally on their shipped configs. The relay refuses anonymous `/send`
   and `/batch`, and admits the shared token as far as field validation —
   it is configured with no Gmail credentials, so no SMTP connection is
   ever attempted and no mail can leave the machine. The AI worker refuses
   a missing token (401) and a contract mismatch (426), serves `/health`
   and `/models`, stores an instance provider key encrypted in the
   instance database and lists the provider without ever returning the
   key, and refuses a student-funded `/chat` with `no_key` rather than
   borrowing the instance key (so no provider is ever called). Then all
   three workers run in one local multi-worker dev session — the shipped
   main config plus the `AI_SERVICE`/`EMAIL` service bindings an instance
   uncomments — and the main worker reports both side workers reachable
   through `/v1/admin/ai/status`, `/v1/admin/ai/models` and
   `/v1/admin/email`. While that instance is up, the native Instance
   Manager's own health code (`osler-core::health`, the code its Cloud
   screen calls) is run against it via an env-gated cargo test; without
   cargo on the machine that one check is an explicit skip, printed as
   such, never counted as a pass.
6. **Backup and restore.** The populated fresh instance first takes a
   content backup run per cohort through the shipped admin route
   (`POST /c/<cohort>/v1/admin/instance/content-backup`), with the
   documented `CONTENT_BACKUP` binding appended to the shipped config: a
   student is refused the route, each run is chunked at a page size of
   two, and both runs are taken before either is verified by read-back —
   verifying the default run only after the 2027 run has copied the same
   manifest and qid-index keys is what proves the runs did not overwrite
   each other in the one backup bucket. Verifying one cohort's run on the
   other cohort is refused (`cohort_mismatch`), and both runs list as
   complete, each naming its cohort. Then the instance is backed up with
   the shipped
   logical-backup script
   (`scripts/d1-logical-backup.mjs backup --local --persist-to <dir>`),
   restored into a new local state directory, and served: the student
   logs in, the sync record and the exam are back, and the AI instance key
   survives — its tables are created at runtime by the AI worker, not by
   migrations, and restore recreates them from the backup manifest. The
   instance config, all three trees' pack bodies and both batch qid
   searches are absent, and the trial asserts that absence: a D1 backup
   carries no R2 objects, and the config document, content bodies and
   the search index built from them all live in the CONTENT bucket. The
   2027 student's membership does come back — that half is D1.
7. **Content restore.** The backup bucket is the half that survives a
   real loss, so the trial carries all three runs' objects — each manifest
   and every entry it names, under the run's own
   `content-backup-objects/<runId>/` prefix, byte for byte through
   `wrangler r2 object get/put` — into the restored state directory, and
   no `CONTENT` object with them: all three packs are asserted still
   absent with only the backup bucket present, and restoring the 2027
   run on the default cohort is refused. The default cohort's chunked restore
   dry run names every object and writes nothing (asserted), the chunked
   restore writes every object with none corrupted or skipped, and
   afterwards the instance config (`Osler Local Trial`), the default
   pack body, the qbank manifest and qid search (`1042`) answer again —
   while the 2027 pack and its qid (`2042`) are asserted still absent:
   restoring one cohort is not restoring the instance. The 2027 run is
   then dry-run and restored on its own cohort path, its pack and qid
   answer for its own student, the default pack at the same path is
   unchanged, and the cross-cohort read is still refused — and the
   shared pack is asserted still absent after both batches, because
   restoring every batch is still not restoring the instance. The
   shared run is refused on the default cohort, dry-run and restored
   on the shared path, its pack answers there with neither batch's
   bytes, the default pack at the same path is unchanged, the restored
   listing shows all three runs with no cohort-without-a-run warning,
   and the exam is still listed. Each manifest is also asserted to name the config
   document itself: `_osler.config.json` lives at the bucket root,
   outside the cohort prefix the backup listing walks, and a backup
   that only walked the listing used to copy every pack while silently
   leaving the config behind (see
   `docs/instance-backup-and-restore.md`).

The only files touched in the tree are the three workers' `.dev.vars`
(gitignored), restored byte-for-byte afterwards. Sample data is synthetic
(`trial_admin`, `trial_student`, `trial_student_2027`, `legacy_student`,
`main_student`, a cardiology pack in each of two cohorts and in the shared
tree at the same path, two exams, one fake provider key) and dies with the
temp directory.

## What it cannot prove

Local workerd is not Cloudflare's edge. Still unproven until a real
(disposable or production) deploy, and not claimed here:

- Real D1/R2 behaviour: quotas, row/size limits under load, latency,
  read replication, and the account-wide write caps.
- DNS, TLS and wildcard cohort subdomains; Google sign-in and Turnstile on
  a real domain; email delivery through any provider. The relay section
  proves auth and validation only: with no Gmail credentials configured,
  the SMTP conversation itself (TLS upgrade, AUTH, message acceptance) is
  unproven until a real relay deploy sends a real message.
- Any AI provider call. The AI section proves the token/contract gates,
  the catalogues, encrypted key storage and the funding refusal; a chat
  or voice session against a real provider key (including Decisions
  grading) is still unproven.
- Edge asset behaviour (Pages/`_redirects`, cache purge across colos,
  Smart Placement) and cron execution on Cloudflare's scheduler — the
  trial fires the handler locally, it does not prove the trigger fires.
- Load: an exam hall burst, sync under many concurrent students, and the
  Durable Object hibernation behaviour at scale.
- The native Instance Manager's GUI (it cannot run headless here), its
  deploy/upgrade against a live bucket, and the guided setup wizard's
  provisioning (not yet wired). Only its `osler-core` health check is
  exercised, against the local instance.
- R2 objects in backup/restore, beyond the local proof above: the trial
  proves the shipped content-backup route copies, verifies and restores
  the config document, pack bodies, manifest and qid index between two
  local buckets for two batches and the shared instance-wide tree
  sharing one backup bucket — a run each, verified after all were
  taken, restored one at a time — and that a D1-only restore leaves all
  of it absent. It does not prove the same runs against real R2 (object
  sizes, listing pagination at bucket scale, a backup bucket in another
  account), nor more cohorts than two batches plus shared. The
  procedure's own limits stand whether or not the trial passes, now
  with the warnings' limits stated beside them: there is still no
  server-side all-cohorts action, so the listing returns a `plan` of
  the cohorts that need a run and the caller walks it sequentially,
  each cohort named in its path; the
  listing warns for a known cohort with no complete run and names a
  run whose cohort the instance does not know (the mistyped-name run,
  which still completes config-only and stays listed until deleted by
  hand — a warning, not a refusal, because the registry may lag a real
  tree and a copy beats no copy). "Known" is the cohort registry
  unioned with the config host map and the cohorts the content
  registry names, and the shared tree warns only when the content
  registry says it holds content, because the handler holds only a
  cohort-scoped bucket and cannot list that tree — content that
  reached the shared tree without a registry row does not raise the
  warning. Freshness is warned too: the trial backdates one cohort's
  manifest past the seven-day cadence and the listing answers
  `cohort_backup_stale` for that cohort alone, the plan names only it
  (never the mistyped cohort), and walking the plan — start, chunk,
  verify — clears both. What that does not prove is the panel button
  itself in a browser; the walk it drives is the trial's. Every run is a full copy
  with no deduplication and no retention pruning; the config a restore
  lands is the config as of that run, so the last cohort restored
  wins; and a restore deletes nothing, so objects its manifest does
  not name stay. The shared tree's qid index and search are not proven
  either: the cron sweep indexes batches, so the shared run's floor is
  config, pack and manifest, and what a batch student can read of the
  shared tree is the cohort launch's question, not claimed here. The
  local stand-in for "the backup bucket survived" also drops the
  sha256 recorded in each object's custom metadata, so verification is
  proven against the original bucket, not the carried copy. D1 restore
  is local-only by design; production recovery is the Time Travel
  runbook.
- `migrations-fresh` as a running instance: the trial proves the chain
  applies, but the Worker still serves the legacy chain's schema; the
  fresh baseline is not wired to a live instance shape yet.

## Reading a failure

Each check prints one line; the run ends with `N/M checks passed` and the
names of any failures. A wrangler step that exits non-zero aborts the run
with its output tail. Re-run with `--keep` to inspect the persisted local
databases (`wrangler d1 execute osler-cloud --local --persist-to <dir>/fresh
--command "SELECT ..."` from `cloudflare/worker`).
