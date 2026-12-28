# migrations-fresh — the cohort-native baseline

This is the schema for the **new, empty instance**. It is not a forward
migration of `../migrations/` and it is never applied to a database that ran
that chain. A fresh instance is created with:

```toml
[[d1_databases]]
binding = "DB"
database_name = "osler-fresh"
migrations_dir = "migrations-fresh"
```

and then `wrangler d1 migrations apply DB`.

Order matters (later files reference earlier tables):

| File | What it holds |
|---|---|
| `0001_identity_and_cohorts.sql` | `cohorts` (batches), `semesters`, `users`, `user_cohorts`, `user_semesters`, `staff_grants`, `sessions` (+ scope triggers), tokens, `instance_settings`, invites, guests |
| `0002_content_and_search.sql` | content registry and publishing, question banks, search index, entitlements |
| `0003_learning_and_stats.sql` | cards/FSRS, `attempt_items`, peer percentile, question analysis, exams, `.apkg` exports |
| `0004_comms_and_ops.sql` | announcements, audit, API tokens, support, plumbing, analytics, AI assistant |
| `0005_sync.sql` | `progress_documents` keyed by (user, cohort, kind) |
| `0006_media.sql` | `media_assets` (R2 or Cloudflare Stream), Stream webhook ledger |
| `0007_modules.sql` | `module_installs` — the module set this instance was built with, and what it has ever run |
| `0008_multi_cohort_memberships.sql` | several live memberships per student (fresh half of `migrations/0059`) |
| `0009_semester_requests.sql` | student asks for a not-yet-open semester; staff approve/reject (fresh half of `migrations/0061`) |
| `0010_question_flags.sql` | suspicious-question auto-flags: workflow, instance settings, push rate limiter (fresh half of `migrations/0074`) |

Two rules this chain follows:

1. **One unconditional chain.** Every table exists whatever the build's module
   set is, because a module contributes code, not DDL. See
   `scripts/modules/registry.mjs`.
2. **The cohort is a foreign key, not free text.** Every cohort-owned column is
   `TEXT NOT NULL REFERENCES cohorts(id)`, and `cohorts.id` is a slug by CHECK.
   A cohort that does not exist cannot be written anywhere.

There is no `default` cohort. The chain seeds exactly one row, `shared`
(`kind = 'instance'`), which owns instance-wide content; the first real batch is
created by the setup wizard together with the first admin's membership.

Design and open decisions: [`../../../docs/cohort-native-schema.md`](../../../docs/cohort-native-schema.md)
and [`../../../docs/cohort-native-schema/decisions.md`](../../../docs/cohort-native-schema/decisions.md).
