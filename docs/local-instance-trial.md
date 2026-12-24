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
   no answer key in the payload) and submitted; question-bank listing; and
   a cohort reassignment to a named batch, the cross-cohort read refused,
   then moved back.
3. **Restart persistence.** The dev server stops and starts again on the
   same `--persist-to` directory; the account and the published pack are
   still there.
4. **Upgrade in place.** A second instance built only to core `0018` and
   exams `0002` (the pre-cohort schema), seeded with a legacy admin, student
   and sync document, then migrated to head with the shipped config and
   served: the legacy student still logs in, still reads their sync data,
   and lands in the default cohort.

The only file touched in the tree is `cloudflare/worker/.dev.vars`
(gitignored), restored byte-for-byte afterwards. Sample data is synthetic
(`trial_admin`, `trial_student`, `legacy_student`, one cardiology pack, one
exam) and dies with the temp directory.

## What it cannot prove

Local workerd is not Cloudflare's edge. Still unproven until a real
(disposable or production) deploy, and not claimed here:

- Real D1/R2 behaviour: quotas, row/size limits under load, latency,
  read replication, and the account-wide write caps.
- DNS, TLS and wildcard cohort subdomains; Google sign-in and Turnstile on
  a real domain; email delivery through any provider.
- Edge asset behaviour (Pages/`_redirects`, cache purge across colos,
  Smart Placement) and cron execution on Cloudflare's scheduler — the
  trial fires the handler locally, it does not prove the trigger fires.
- Load: an exam hall burst, sync under many concurrent students, and the
  Durable Object hibernation behaviour at scale.
- The native Instance Manager's deploy/upgrade against a live bucket, and
  the guided setup wizard's provisioning (not yet wired).
- `migrations-fresh` as a running instance: the trial proves the chain
  applies, but the Worker still serves the legacy chain's schema; the
  fresh baseline is not wired to a live instance shape yet.

## Reading a failure

Each check prints one line; the run ends with `N/M checks passed` and the
names of any failures. A wrangler step that exits non-zero aborts the run
with its output tail. Re-run with `--keep` to inspect the persisted local
databases (`wrangler d1 execute osler-cloud --local --persist-to <dir>/fresh
--command "SELECT ..."` from `cloudflare/worker`).
