# Osler release summary

## What is in this release

This branch hardens session and account lifecycle handling, applies per-cohort
exam catalogue rules while preserving an owner's existing attempts, guards
Worker deployment on `GEMINI_ENCRYPTION_KEY`, and records counts plus an
observed schema hash in portable D1 backups. The Worker deploy command no
longer runs migrations implicitly. The secret check fails closed; a Worker
without the key returns 503 on every route, including health and login.

## Database changes

Run these migrations manually and in numeric order. Nothing in this branch has
applied them:

- Core database `osler-cloud`: `0019_user_cohort_id.sql`,
  `0020_refresh_token_idle_expiry.sql`, `0021_default_cohort_backfill.sql`,
  `0022_account_deletion_intents.sql`.
- Exams database `osler-exams`: `0003_exam_cohort_id.sql`,
  `0004_default_cohort_backfill.sql`.

Both bookmarks were read from the authenticated Cloudflare account on
2026-12-07, 4 seconds apart:

| Database | Captured at (UTC) | Bookmark |
|---|---|---|
| `osler-cloud` | 2026-12-07 19:43:58.758 | `00002de2-0000004e-0000513a-fb90d605e8b1712416a4f3c1772a67f4` |
| `osler-exams` | 2026-12-07 19:44:02.347 | `00001b31-00000000-0000513a-1e0a8a3998b3d32e39a0c3a5ed0803e7` |

If either captured-at date is more than 7 days before the release (30 days on Workers Paid), both bookmarks must be re-read and this table updated.

The release record is filled in [deployment.md](deployment.md). The logical
backup manifests still need to be taken and verified before production
migration.

## Watch during the first hour

- Worker 5xx rate and `/v1/health`; any 503 on health or login points first to
  the required encryption secret or Worker bindings.
- Student exam catalogue results for the default cohort, attempt resume/save/
  submit, and any cohort-related 404s.
- Account deletion responses and the count of deletion intents not in `done`.
- Core and exams D1 read/write activity, errors, and storage; compare the
  attempt counts against the release record and backup manifests.
- Authentication refresh/login errors and client reports of unexpected
  sign-outs.

## Rollback

Pause writes and restore each database to the bookmark captured for it
immediately before migration. If either captured-at date is more than 7 days
before the restore (30 days on Workers Paid), both bookmarks must be re-read and
the table above updated first: D1 keeps Time Travel points for 7 days on Workers
Free and 30 on Workers Paid, so an older bookmark is already gone. Print and confirm the account and exact database
name before each command:

```bash
npx wrangler d1 time-travel restore osler-cloud --bookmark="00002de2-0000004e-0000513a-fb90d605e8b1712416a4f3c1772a67f4"
npx wrangler d1 time-travel restore osler-exams --bookmark="00001b31-00000000-0000513a-1e0a8a3998b3d32e39a0c3a5ed0803e7"
```

Each restore destructively replaces that database with its earlier state.
D1 cannot restore the core and exams databases atomically; restore both to the
bookmarks captured back-to-back, then verify cross-database consistency and
run the health, catalogue, attempt-save, and submit smoke checks before
reopening writes. See the complete [release checklist and recovery procedure](deployment.md#production-pre-migration-checklist).
