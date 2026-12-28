# What changed since main

> **Archive.** This directory is a fixed historical record of one
> `main`→`dev` range (see the range named below), kept for upgrade
> archaeology. It is not current documentation: for how Osler works now,
> start at [`../README.md`](../README.md). Files named here may since have
> been renamed or removed.

This directory records every change between `main` (`acfdc616`, "fix(written):
restore list markers in the markdown preview") and one commit on `dev`.

**Current as of `fe8b6ec5`** ("docs(content-authoring): markdown, figure and
explanation rules"), 19 December 2026.

Later work on `dev` is not covered here: this file describes a fixed range, not a
moving one, so a commit after that point is absent by definition rather than by
oversight.

- 544 commits, 733 files, +93,631 / -56,192 lines.
- First commit in the range: `50bd56d0`, 14 December 2026. Last: `fe8b6ec5`,
  19 December 2026.
- Nothing here is on `main` yet. This is the set of changes an upgrade from
  `main` would land.

It is grouped by area, not by date, because the commits interleave: the guest
credential work, the AI layer and the native desktop app were all in flight in
the same days.

One file here describes work that landed **after** the range above:
[`22-paid-access.md`](./22-paid-access.md). Paid access is on `dev` now and nothing
in the range mentions it, so leaving it out would make this directory claim the
repository has no monetization code, which stopped being true when it merged. Its
own "what is not proven" section is written against the branch, not against
`3fce7ebb`.

## If you are upgrading an instance

Read these three first, in this order:

1. [`01-migrations.md`](./01-migrations.md): sixteen new migrations, in order,
   with the three that change existing structures rather than adding to them, and
   the five on the separate exams database.
2. [`02-breaking-changes.md`](./02-breaking-changes.md): what stops working
   without a client or operator change, what was removed, and every new config
   key with its default.
3. [`21-what-is-not-proven.md`](./21-what-is-not-proven.md): what is green in CI
   and has never met a real deployment.

## The areas

| File | What it covers |
| --- | --- |
| [`01-migrations.md`](./01-migrations.md) | Every migration from 0024 to 0036, what each does, and which ones touch existing data |
| [`02-breaking-changes.md`](./02-breaking-changes.md) | Anonymous content reads, token expiry, the desktop app swap, removed code, renamed files, changed defaults |
| [`03-security-hardening.md`](./03-security-hardening.md) | The hardening pass: credential design, revocation, ownership checks, secrets at rest, write budgets |
| [`04-content-access.md`](./04-content-access.md) | Students-only content, the guest credential, the 15-minute media token, the kill switch |
| [`05-ai.md`](./05-ai.md) | The AI worker and gateway, the tutor, the admin assistant, spending caps and the usage ledger |
| [`06-search.md`](./06-search.md) | D1 full-text search over published question text, the palette, withdrawal, failure states |
| [`07-cohorts-and-tenancy.md`](./07-cohorts-and-tenancy.md) | Several batches in one deployment: host resolution, storage prefixes, credential claims, origins |
| [`08-access-and-invites.md`](./08-access-and-invites.md) | Invite-only mode, the request queue, the Access screen, `requireEmail` |
| [`09-email.md`](./09-email.md) | Choosing the sending provider from config, and the open-relay fix |
| [`10-question-banks.md`](./10-question-banks.md) | The D1 question-bank registry, per-bank tables, backfill, the question editor |
| [`11-qbank-analysis.md`](./11-qbank-analysis.md) | The decision model run over a bank: runs, checks, flags, pacing, cost |
| [`12-content-pipeline.md`](./12-content-pipeline.md) | The publish dry run, batch publish, and an undo that refuses to guess |
| [`13-mcp.md`](./13-mcp.md) | Surgical draft edits, pointer reads, admin tools, compact responses, OAuth expiry |
| [`14-native-app.md`](./14-native-app.md) | `osler-core`, the native Instance Manager, the installer, and the removal of the Tauri app |
| [`15-hosting-and-upgrades.md`](./15-hosting-and-upgrades.md) | Worker-only hosting, instance versioning, backup and restore, the upgrade plan, health |
| [`16-student-app.md`](./16-student-app.md) | Cram, NBME mode, and the student-side fixes: reading, downloads, resume, RTL |
| [`17-admin-panel.md`](./17-admin-panel.md) | The new admin screens, the failed-load pass, destructive-action guards, Arabic |
| [`18-storage-and-sync.md`](./18-storage-and-sync.md) | The guarded storage door, backup coverage, merge rules, two-device conflicts |
| [`19-testing-and-tooling.md`](./19-testing-and-tooling.md) | New audits and test scripts, the e2e suite, CI and the Windows fixture work |
| [`20-docs.md`](./20-docs.md) | Documentation added, rewritten, renamed, and corrected |
| [`21-what-is-not-proven.md`](./21-what-is-not-proven.md) | Every claim in this range that has no evidence behind it |
| [`22-paid-access.md`](./22-paid-access.md) | Plans, pack entitlements, the paid content gate, per-plan AI limits and storage, and the admin screen that grants them by hand |

## Scope note

The range is `main` up to `3fce7ebb`, and every area file is written against the
tree at that commit. Two consequences worth stating:

- A change merged after `3fce7ebb` is not described here, even if it is on `dev`
  by the time you read this. Check `git log 3fce7ebb..dev` for the delta.
- Where a file names something as stale or missing, that was checked against
  `3fce7ebb`, not against `main` and not against whatever `dev` is now.
