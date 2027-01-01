# Agent operations — every job, its instructions, and its CLI

This is the index an agent (or a person in a terminal) starts from. Every
operational job in Osler has one entry here: what it does, the exact command,
what it needs first, what it changes, and how to verify it worked.

The command is one entry point:

```bash
node scripts/osler.mjs --help     # or: npm run osler -- --help
npm run osler -- ops --json       # the machine-readable catalog
```

`scripts/osler.mjs` owns no operation logic. Each command delegates to the
script, npm script, wrangler command, or Worker endpoint that already does
the job, so the CLI and the existing path cannot behave differently. The
desktop app's `osler` command ([cli.md](cli.md)) is a different surface: it
starts GitHub workflows for an instance folder the app knows. This one works
in a checkout, which is where an agent already is.

## The contract (every command)

- **`--help` everywhere**, with examples: `osler <command> --help`. The
  underlying operational scripts answer `--help` too, so calling one directly
  never starts work by accident.
- **Dry-run by default for anything that writes, publishes, or runs long.**
  The exact command that would run is printed and nothing happens until
  `--live` is added. `--dry-run` always wins over `--live`.
- **Remote/destructive work needs `--confirm <target>`** repeating the exact
  database or run id, so it can never be a typo or a copied line.
- **`--json` on every command** for machine-readable output. Human output is
  sentences; JSON output is one object with `ok` first.
- **Exit codes:** `0` = did what it said (or printed a dry-run plan),
  `1` = refused or failed (the message says why and what to do),
  `2` = the command line itself was wrong.
- **Secrets only from the environment**, never argv (argv lands in shell
  history and process lists): `OSLER_ADMIN_TOKEN`, `OSLER_API_URL`,
  `OSLER_ADMIN_USER`, `OSLER_ADMIN_PASS`, `CF_PAGES_PROJECT`. The token is
  only sent over https (loopback http excepted), never through a redirect,
  and delegated commands do not inherit the credentials — `npm ci`
  lifecycle scripts included. A repeated single-value option (`--url`,
  `--db`, `--live`, …) is a usage error, never a silent retarget; `--key`
  is the one repeatable option.
- **Never point a command at an instance you do not operate.** Production
  deploys go through the guarded GitHub workflow ([deploy-setup.md](deploy-setup.md));
  the direct commands here are for a disposable or self-hosted instance.

An agent's loop for any job below: read the entry, run the dry-run, read the
plan, add `--live` (and `--confirm` where asked), then run the verification
step and report its output — not just "done".

## QC and inspection (standing rule)

Owner instruction, 2026-12-24: the QC track always inspects and does not
stop at the first obstacle. Inspection means looking at the real thing —
the running app in a browser, screenshots, and edge cases (empty, stale,
partial, and failure states) — not only reading code. When something
blocks one path, QC works around it or reports exactly what blocked it
and keeps inspecting everything else it can reach; an obstacle is a
finding to report, not a reason to end the round.

Boundaries that still hold:

- The live `osler-mu61` instance, which holds real student data, is
  always off limits. QC never inspects, probes, or points a command at
  it.
- A disposable test instance is inspected only after stress testing on
  it has finished, so QC traffic cannot distort the stress results.
  Until then, QC inspects local clones and local builds.
- System execution-risk stops are obeyed and reported, never bypassed.
  The owner's approval on record (2026-12-24) is to continue inspecting
  local clones; if a system stop blocks a clone, QC reports the stop,
  switches to another route (for example the GitHub connector API for
  reads and docs changes), and continues the rest of the round.

## Operations index

| Operation | CLI | Safety default | Deep doc |
| --- | --- | --- | --- |
| Check the checkout / install deps | `osler setup check [--install]` | read-only unless `--install` | [agent-setup.md](agent-setup.md) |
| Run locally | `osler local dev\|worker\|full\|build\|preview` | plan unless `--live` | [SELF-HOSTING.md](SELF-HOSTING.md) |
| Quality gates | `osler verify [--full]` | read-only | [contributing.md](contributing.md) |
| Instance health | `osler health [--admin]` | read-only | [instance-health.md](instance-health.md) |
| Pre-deploy check | `osler deploy check` | read-only | [deployment.md](deployment.md) |
| Publish frontend / Worker | `osler deploy pages\|worker` | plan unless `--live` | [deploy-setup.md](deploy-setup.md) |
| First-time Cloudflare setup | `osler deploy init --live -- --origin <url>` | plan unless `--live` | [SELF-HOSTING.md](SELF-HOSTING.md) |
| Migrations | `osler migrate list\|apply` | apply: plan unless `--live`; remote needs `--confirm` | [cloudflare-backend.md](cloudflare-backend.md) |
| Content manifests | `osler content manifests` | plan unless `--live` | [content-pipeline.md](content-pipeline.md) |
| Upload local packs | `osler content upload` | plan unless `--live` | [content-pipeline.md](content-pipeline.md) |
| Publish staged content | `osler content dry-run\|publish\|batches\|undo` | publish/undo need `--live` | [content-pipeline.md](content-pipeline.md) |
| D1 backup / restore | `osler backup d1`, `osler restore d1` | plan unless `--live`; restore local-only | [instance-backup-and-restore.md](instance-backup-and-restore.md) |
| Content-bucket backup / restore | `osler backup content\|status\|verify`, `osler restore content` | restore writes need `--live --confirm` | [instance-backup-and-restore.md](instance-backup-and-restore.md) |
| Backup rehearsal | `osler backup rehearsal` | local disposable; `--live` to run | [instance-backup-and-restore.md](instance-backup-and-restore.md) |
| Catalog | `osler ops [--json]` | read-only | this page |
| Validate a plugin manifest | `node scripts/validate-plugin-manifest.mjs <manifest.json> [--index <index.json>] [--json]` | read-only, offline | [plugins.md](plugins.md) |

## Setup

```bash
npm run osler -- setup check --json
npm run osler -- setup check --install --worker   # npm ci, root + Worker
```

Checks Node (≥22, `.nvmrc`), npm, Git, that `public/osler.config.json`
parses, whether root/Worker dependencies are installed, and that the
migration files are present. Missing dependencies are a warning (exit 0)
unless `--strict`; a missing required tool is exit 1 with the fix printed.
**Verify:** `ok: true` in the JSON. Then decide identity/engines in
`public/osler.config.json` — it is public, never put a secret in it
([environment.md](environment.md)). Setting up a whole instance for someone
is [agent-setup.md](agent-setup.md) / [SELF-HOSTING.md](SELF-HOSTING.md).

## Local

```bash
npm run osler -- local full            # plan: frontend :3000 + Worker :8787
npm run osler -- local full --live     # actually start both (Ctrl-C stops)
npm run osler -- local build --live    # production build into out/
npm run osler -- local preview --live  # serve out/ locally
```

`dev` is the frontend only, `worker` the Worker only. **Verify:** the app
opens on :3000 and `osler health --url http://localhost:8787` answers ok.

## Verify

```bash
npm run osler -- verify          # quick: i18n, deploy/migrate guards, CLI tests
npm run osler -- verify --full   # npm run prebuild — the whole merge gate
```

Read-only. Run the quick set after any operational change; `--full` before
merging. **Verify:** exit 0. A red gate names the failing check; fix it, do
not route around it.

## Health

```bash
npm run osler -- health --url https://your-instance.example --json
OSLER_ADMIN_TOKEN=… npm run osler -- health --admin --json
```

`--url` defaults to `OSLER_API_URL`, then `cloud.apiUrl` in the config, then
`http://localhost:8787`. Public health says the Worker is reachable; admin
health also probes D1 and the content bucket. Exit 1 when down or degraded.
Field meanings and what each failure implies: [instance-health.md](instance-health.md).

## Deploy

```bash
npm run osler -- local build --live
npm run osler -- deploy check --json                       # read-only
CF_PAGES_PROJECT=my-instance npm run osler -- deploy pages # plan
CF_PAGES_PROJECT=my-instance npm run osler -- deploy pages --live
npm run osler -- deploy worker --live
npm run osler -- deploy init --live -- --origin https://osler.example.com
```

Order matters: build, `deploy check` (it asserts the built artifact — a
build with sign-in/sync silently off never reaches the network), apply
migrations (below), then publish Worker and Pages. `deploy init` is the
first-time, both-layers setup (`scripts/cloudflare-init.js`, idempotent);
everything after `--` passes through untouched, `--help` there lists flags.
**Verify:** `osler health --admin` on the deployed URL, then sign in and
check Settings → Sync sees the backend. Production instances deploy through
the guarded workflow instead ([deploy-setup.md](deploy-setup.md)).

## Migrations

```bash
npm run osler -- migrate list --json
npm run osler -- migrate apply --live                       # local D1
npm run osler -- migrate apply --exams --live               # exams D1
npm run osler -- migrate apply --remote --live --confirm osler-cloud
```

Defaults: `--db osler-cloud` (`osler-exams` with `--exams`), `--local`.
`list` is read-only; `apply` is a plan until `--live`, and `--remote` also
requires `--confirm` to repeat the database name. Files live in
`cloudflare/worker/migrations{,-exams}`; wrangler decides what is pending.
Apply migrations **before** deploying code that needs them; the deploy
workflow refuses to deploy with migrations pending. Shard/telemetry
databases are the same command with `--db <name>`. **Verify:**
`migrate list` shows nothing pending, then `osler health --admin`.

## Content

Two publishing paths, both covered:

```bash
# Folder content in this checkout
npm run osler -- content manifests --live     # rebuild manifest.json files
OSLER_ADMIN_USER=… OSLER_ADMIN_PASS=… \
  npm run osler -- content upload --url https://your-instance.example --live

# Staged content already in the bucket (the pipeline)
OSLER_ADMIN_TOKEN=… npm run osler -- content dry-run --json
OSLER_ADMIN_TOKEN=… npm run osler -- content publish --live \
  --key content-staging/qbank/pack.json
OSLER_ADMIN_TOKEN=… npm run osler -- content batches --json
OSLER_ADMIN_TOKEN=… npm run osler -- content undo --batch <id> --live
```

Rules that keep publishing safe: always `dry-run` first and read what it
would refuse; publish is one undoable batch; undo refuses files someone else
changed since. Never delete a content folder to rename it — uids change and
student progress resets. Never run bulk admin operations in a loop or on a
schedule ([bulk-ops-runbook.md](bulk-ops-runbook.md)). **Verify:** the pack
opens in the app (global search finds it), and `content batches` shows the
batch you just published. Semantics: [content-pipeline.md](content-pipeline.md);
authoring standards: [skills/osler-content-authoring.md](skills/osler-content-authoring.md).

## Backup and restore

```bash
# Prove the procedure first — throwaway local databases, synthetic rows
npm run osler -- backup rehearsal --live

# D1 (logical, table-by-table, with a manifest)
npm run osler -- backup d1 --output .osler-admin/d1-backups/today --live
npm run osler -- restore d1 --backup .osler-admin/d1-backups/today --live

# Content bucket (CONTENT → CONTENT_BACKUP)
OSLER_ADMIN_TOKEN=… npm run osler -- backup status --json
OSLER_ADMIN_TOKEN=… npm run osler -- backup content --live --json
OSLER_ADMIN_TOKEN=… npm run osler -- backup verify --run <runId> --json
OSLER_ADMIN_TOKEN=… npm run osler -- restore content --run <runId> --json
OSLER_ADMIN_TOKEN=… npm run osler -- restore content --run <runId> \
  --live --confirm <runId>
```

`backup content` copies chunk by chunk until the Worker says done, then
prints the verify command — a copy you have not verified is a belief, not a
backup. `restore content` without `--live` is the Worker's dry-run report
over every page; writing needs `--confirm` repeating the run id. D1 restore
is local-only by design. A production database is never the source of a
rehearsal and a live bucket is never the target of a restore to "see what
happens" — rehearse against disposable copies. Full procedure:
[instance-backup-and-restore.md](instance-backup-and-restore.md).

## When something refuses

Exit 1 messages name the argument, target, or dependency that is wrong and
the next step. The common ones: `OSLER_ADMIN_TOKEN is not set` (export it;
it is never an argument), `--confirm <target>` missing on remote work (the
refusal is the feature), `CF_PAGES_PROJECT` unset before a Pages deploy, and
a health check naming the dependency that is down
([troubleshooting.md](troubleshooting.md) for the long list).

## Keeping this index true

A new operational script or endpoint is not done until it has: a command
here (or a row pointing at its CLI), `--help` with examples, a dry-run or
read-only default, and a test. `scripts/test-agent-cli.mjs` enforces the
mechanical half: every command in the catalog appears in this index, every
`--help` answers, dry-runs change nothing, and the HTTP commands behave
against a local mock Worker.

## Validate a plugin manifest

```bash
node scripts/validate-plugin-manifest.mjs manifest.json --index index.json --json
# or: npm run validate:plugin -- manifest.json --index index.json
```

Read-only and offline: checks a plugin manifest (and optionally its
GitHub-raw source index, including the manifest SHA-256) against the
apiVersion 1 schema in [plugins.md](plugins.md) before a maker publishes.
`--help` prints usage with examples. Exit 0 = valid, 1 = invalid (reasons
printed), 2 = usage error. The Worker re-validates at preview/install;
this only catches mistakes earlier. **Verify:** `ok: true` in the JSON,
and `npm run test:plugin-validator` stays green.
