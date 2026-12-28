---
name: osler-fork-update
description: Update a forked/self-hosted Osler instance — sync with upstream, apply migrations, resolve config conflicts, verify after upgrade. Use for fork maintenance and instance upgrades.
---

# Fork update

Canonical: `docs/forking.md`, `docs/fork-deploy.md`,
`docs/hosting.md` (upgrading), `docs/instance-backup-and-restore.md`,
`docs/updates/README.md` (archive of one main→dev range).

## Procedure

1. Back up first (D1 + R2 halves per
   `docs/instance-backup-and-restore.md`) and know your current
   deployed commit and migration level before touching anything.
2. Sync the fork with upstream; resolve conflicts in favour of
   upstream code and your own `osler.config.json` values — config is
   yours, code is upstream's. Never resolve by dropping a migration.
3. Read the breaking-changes/migration notes for the range you are
   crossing; apply new migrations in numbered order, before the
   Worker that needs them. Whichever branch lands second renumbers —
   check for duplicate migration numbers after merging.
4. Deploy manually and verify like a test deploy
   (`skills/osler-deploy-test`): post-deploy check, build commit
   match, admin content counts, one student flow end to end.
5. Watch the first hours: D1 rows read/written, cron behaviour,
   search refresh caps. An upgrade that burns the daily write budget
   on reindexing is a failed upgrade even if pages load.

## Pitfalls

- Do not edit upstream files in the fork to fix config problems;
  every local code edit is a future merge conflict. Contribute fixes
  upstream instead (`docs/contributing.md`).
- Licence: AGPL-3.0-only — a modified network service must offer its
  Corresponding Source (`docs/licensing.md`). Keep notices intact.
- Rollback is restore-from-backup plus the previous build; rehearse
  it before you need it, on a scratch instance, never on production.
