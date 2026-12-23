# Migrations since main

Sixteen new files in `cloudflare/worker/migrations/`, 0024 to 0039. They apply in
filename order through the existing `npm run db:migrate` / `db:migrate:local`
path; nothing here needs a manual step.

The exams database is separate and has its own five files - see the last section.

| # | File | What it does | Touches existing data |
| --- | --- | --- | --- |
| 0024 | `api_tokens_expiry_backfill.sql` | Gives OAuth-minted API tokens a deadline | Yes: backfills `expires_at` |
| 0025 | `ai_assistant_proposals.sql` | One row per proposed write from the admin assistant | No |
| 0026 | `ai_assistant_conversations.sql` | Admin assistant history, per admin per conversation | No |
| 0027 | `instance_version.sql` | `instance_meta` plus an append-only `instance_upgrades` log | No |
| 0028 | `invites.sql` | `invites`, `invite_uses`, `access_requests` | No |
| 0029 | `oauth_state_invite.sql` | `oauth_states.invite_id`, nullable | No (additive column) |
| 0030 | `content_publish_batches.sql` | Publish batches and the prior state of every file in one | No |
| 0031 | `question_banks.sql` | The question-bank registry | No |
| 0032 | `search.sql` | `search_docs`, `search_fts`, `search_vocab`, `search_state` | No |
| 0033 | `cohort_scope.sql` | `content_objects.cohort_id`, and a new unique index | **Yes**: replaces a unique index from 0014 |
| 0034 | `search_cohorts.sql` | `search_docs.cohort_id`, and `search_state` rebuilt with `(cohort_id, category)` as its key | **Yes**: drops and recreates `search_state` |
| 0035 | `qbank_analysis.sql` | Analysis runs, per-question checks, flags | No |
| 0036 | `search_capped.sql` | `search_state.capped_packs`, so a partially indexed pack is reported | No (additive column) |
| 0037 | `entitlements.sql` | Paid access: grants held by a user or a cohort, with expiry and revocation, and a partial unique index so a replayed grant extends rather than stacks | No (new table) |
| 0038 | `question_banks_cohort.sql` | `question_banks.cohort_id`, with slug uniqueness moved to `(cohort_id, slug)` | **Yes**: rebuilds the table, because SQLite cannot drop the old `slug` UNIQUE constraint |
| 0039 | `login_codes.sql` | `login_codes`, one row per one-time code, and its `login_codes_active` index | No (new table). Codes for signing in without a password and for proving an address before it moves. Additive, so it can apply before or after the Worker; a missing table only makes the code routes fail, never the rest. |

### Landed after this release

| # | File | What it does | Touches existing data |
| --- | --- | --- | --- |
| 0040 | `content_edit_events_cohort.sql` | `content_edit_events.cohort_id`, and an index on `(cohort_id, id)` | No. Additive column with a default, so it applies before or after the Worker without a backfill |
| 0041 | `account_deletion_detail.sql` | `account_deletion_intents.detail`, the JSON record of who deleted an account, what it was, what was removed and what was deliberately left behind | No. Additive nullable column; a missing column costs the record, never the deletion |

**0040 and 0041 are not part of the sixteen above.** It landed after that release, and the
count in the first paragraph still describes 0024-0039. Apply them with the same
`npm run db:migrate` path, after 0039.

**0041** carries the deletion record that `admin_audit` cannot: that table is
keyed on the actor with `ON DELETE CASCADE`, so a self-deletion removed its own
audit row in the same batch that removed the account. The intent row survives,
so the record lives there. It is written in two halves — a snapshot before
anything is removed, and the per-table removal counts after the batch — and it
names what was **not** removed (content-bucket objects behind deleted
`content_objects` rows, scrubbed support threads, cohort-level grants) because a
record that lists only deletions reads as a complete one.

Without it the edit-events feed returns every cohort's publish feed to every
reader, and with the current Worker a missing column makes the route answer 503
rather than leak - so an instance that stops at 0039 fails loudly rather than
quietly. Existing rows are attributed to the default cohort by convention and
not by fact: they predate cohorts and carry no record of which cohort published
the pack. Do not read that column on an old row as evidence of where the pack
lived; its storage prefix is the only record of that.

## The three that need care

**0033 replaces a unique index.** Migration 0014 made
`content_objects.published_r2_key` unique on its own. That key is the *logical*
path (`content-files/qbank/cardiology/questions.json`), and two cohorts
legitimately publish the same logical path. 0033 adds `cohort_id` (default
`'default'`) and a unique index over `(cohort_id, published_r2_key)`. Every
existing row lands in the default cohort, so the old constraint still holds for
it, but the index name and shape change: anything that named the 0014 index
needs updating, and the migration is not reversible by dropping a column.

**0034 rebuilds `search_state`.** SQLite cannot change a primary key in place.
The state table is one row per category per cohort, so the migration creates
`search_state_cohort` keyed `(cohort_id, category)`, carries the existing rows
across as the default cohort, drops the old table and renames the new one back to
`search_state`. The name a reader sees afterwards is unchanged; only its key is. `search_docs.cohort_id` defaults to
`'default'`, so no backfill is needed and an instance that never configures a
cohort keeps exactly the index it had. `doc_key` stays UNIQUE, qualified with the
cohort for non-default cohorts only, so the existing FTS rowids keep working.

**0038 rebuilds `question_banks`.** The registry carried `slug TEXT NOT NULL
UNIQUE`, and a column constraint cannot be dropped in SQLite, so adding
`cohort_id` and moving uniqueness to `(cohort_id, slug)` means recreating the
table: same rows, cohort defaulted to `'default'`, the unique index re-created per
cohort. Two cohorts can then each hold a `cardiology` bank without one shadowing
the other. The registry is a handful of rows, so the rebuild is cheap; anything
holding a `question_banks` rowid across the migration must re-read it.

## The backfill, and its known limit

**0024** exists because OAuth grants used to mint `api_tokens` rows with
`expires_at NULL`: one consent click created a permanent bearer. The exchange
sets an expiry now (60 days), and 0024 gives the older rows one (180 days from
the migration). The schema has no column recording whether a token came from an
OAuth exchange or from a person minting one by hand, and a hand-minted token can
be permanent on purpose. The only durable signal is the name the exchange writes,
`MCP · <client name>`, so the backfill matches that prefix. A hand-minted token
deliberately named that way is caught too. The migration says so in its header.

## The exams database

Exam mode uses a second D1 database (`EXAMS_DB`), and it has its own migration
folder, `cloudflare/worker/migrations-exams/`. Five files, applied in filename
order to that database only - never the core folder to the exams database, and
never this one to the core.

| # | File | What it does | Touches existing data |
| --- | --- | --- | --- |
| 0001 | `exams.sql` | `exams`, `exam_attempts` and their indexes | Creates the schema on first install |
| 0002 | `exam_folders.sql` | `exam_folders`, `exams.folder_id` | No (additive) |
| 0003 | `exam_cohort_id.sql` | `exams.cohort_id` and its index | No (additive column) |
| 0004 | `default_cohort_backfill.sql` | Fills `cohort_id` on existing exam rows | Yes: a data write |
| 0005 | `exam_attempt_answer_key.sql` | `exam_attempts.answer_key`, the key an attempt was graded against | No (additive column) |

**Four of the five need care, for the same reason: they are unguarded.**
0001 is plain `CREATE TABLE`, and 0002, 0003 and 0005 are unguarded
`ALTER TABLE ... ADD COLUMN` (SQLite has no `ADD COLUMN IF NOT EXISTS`).
The Worker creates the same schema itself on first use -
`ensureExamSchema` batches `CREATE TABLE IF NOT EXISTS` for the tables,
then adds `folder_id`, `cohort_id` and `answer_key` (among others)
behind `PRAGMA table_info` guards - so the two collide whenever the
Worker reaches the database first:

- **Migrations first, then the Worker** (the order `docs/deployment.md`
  already gives): the files create everything, `ensureExamSchema` finds
  it present and skips. Nothing to do.
- **Worker first, existing database behind on 0005**: the Worker adds
  `answer_key`, and the later `migrations apply` fails on 0005 with
  "duplicate column name: answer_key". The database is then behind a
  migration that cannot be applied, and the repair is a hand edit of
  the migration history, not a re-run. The same shape holds for 0002
  and 0003 on a database behind on those.
- **Worker first, brand-new exams database - the worst case, not the
  safest one**: the self-heal creates the tables and columns, so four
  of the five files fail (0001 `table exams already exists`, 0002
  `table exam_folders already exists` / duplicate `folder_id`, 0003
  duplicate `cohort_id`, 0005 duplicate `answer_key`); only 0004, the
  data backfill, applies.

So on an instance with exam mode on, apply the exams migrations before
deploying - or first letting the Worker reach - the database that needs
them. 0004 is the only file that is safe in either order.

## Notes on the others

- **0025** is also created on first use, so a fresh instance does not strictly
  need it. It exists so an operator can apply it ahead of time. Same schema
  either way.
- **0026** is keyed by `(user_id, conversation_id)`; every read, save and delete
  carries the admin's own user id, so the key is the access rule. Rows are pruned
  30 days after their last change.
- **0027** adds `instance_meta` (key/value, written at deploy time) and
  `instance_upgrades` (append-only, one row per version change). The schema
  version is *not* duplicated here: it is read from wrangler's own
  `d1_migrations` table.
- **0028** stores `code_hash` (SHA-256 of the normalised code) and `code_hint`
  (last four characters) and never the code. An invite carries a cohort, so the
  cohort is handed to the new account at registration rather than set afterwards.
- **0029** is additive and nullable, written in a separate best-effort statement
  so an instance that has not migrated still signs people in and then refuses to
  create an account through Google rather than creating one without a key.
- **0030** records, per file in a batch, the published object that was there
  before (etag and size, or "nothing" for a file the batch created) and the object
  the batch put there. A file that already had bytes is copied to
  `content-batch-backup/<batch>/…` before it is overwritten, because an etag
  cannot be turned back into an object.
- **0031** names a `db_binding` per bank. A row naming a binding the Worker does
  not have is refused by the API rather than falling back to the core database.
- **0032** is the FTS5 half: `search_docs` holds the original text and its
  provenance, `search_fts` the folded text with bm25 weights (stem above body),
  `search_vocab` the typo candidates, `search_state` the per-category indexing
  state. `search_fts` is a virtual table, which matters for backup and export;
  see [`15-hosting-and-upgrades.md`](./15-hosting-and-upgrades.md).
- **0035** numbers itself after 0034 and says why in its header: a branch carries
  a `0032_question_bank_attempts` that never landed, and 0035 keeps the chain
  linear in the real directory.

**0036 is deploy-order tolerant, by asking the database.** The worker asks
`pragma_table_info('search_state')` once per database handle, caches the answer for
the isolate, and both the read selectors and the write upsert choose their column
list from it (`searchStateHasCappedPacks`). `ensureSearchSchema` drops the cached
answer because it may have just created the column. So the code and the migration
can land in either order, and before the migration a capped pack is simply not
counted. The first version of this decided the schema by retrying when an error's
wording named `capped_packs`; that was a guess, because a constraint or trigger
whose message mentioned the column would send an unrelated failure down the
seven-column path and the caller would see the retry's error instead of the real
one.

## Ordering

Apply the migrations with the deploy rather than after it. Two are tolerant of
being absent: 0025 is created on first use, and 0027's reader treats a missing
table as "no version recorded". The rest are read directly by the routes that
own them, so a question-bank, search, cohort or analysis request that arrives
before its tables exist fails as an error, not as an empty result. The search
client is written to show a failed search rather than "no results" for exactly
this reason, but the honest order is migrations first.
