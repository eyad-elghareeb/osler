-- Cohorts on the bank registry.
--
-- A bank belongs to a batch the way the rest of the tenant data does: the
-- registry row carries the cohort, so two cohorts can each have a "cardiology"
-- bank without one shadowing the other, and an admin reading one cohort's
-- banks does not meet another's.
--
-- This one is a table rebuild rather than an ADD COLUMN, and deliberately: the
-- existing `slug TEXT NOT NULL UNIQUE` is a column constraint, and the
-- uniqueness that matters now is (cohort_id, slug). SQLite cannot drop a
-- column constraint, so the table is recreated with the same rows, the cohort
-- defaulted to 'default', and the unique index re-created per cohort. The
-- registry is a handful of rows, so the rebuild is cheap; the search index's
-- doc_key went the other way (qualified rather than rebuilt) because that table
-- is large and hot.
--
-- Every existing row belongs to 'default', which is the cohort the bare host
-- resolves to, so no backfill pass is needed beyond the copy below.
--
-- REPLAY-SAFE ON PURPOSE. D1 records a migration only when the whole file
-- succeeds, so a rebuild that dies halfway is replayed from the top. The
-- staging table is therefore created IF NOT EXISTS and the copy is INSERT
-- OR IGNORE: a replay after an interrupted CREATE or copy reuses the partial
-- table, fills what is missing, and completes. There is deliberately no
-- `DROP TABLE IF EXISTS question_banks_cohort` prologue - in the window where
-- the original has already been dropped, the staging table holds the only
-- copy of the registry and that prologue would delete it before failing.
-- Rehearsed in cloudflare/worker/scripts/rehearse-table-rebuild.py.
CREATE TABLE IF NOT EXISTS question_banks_cohort (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  db_binding TEXT NOT NULL DEFAULT 'DB',
  table_name TEXT NOT NULL,
  media_prefix TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by TEXT,
  cohort_id TEXT NOT NULL DEFAULT 'default'
);

INSERT OR IGNORE INTO question_banks_cohort (id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by, cohort_id)
SELECT id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by, 'default'
FROM question_banks;

DROP TABLE question_banks;

ALTER TABLE question_banks_cohort RENAME TO question_banks;

-- One slug per cohort: the same word in two batches is two banks.
CREATE UNIQUE INDEX IF NOT EXISTS question_banks_cohort_slug ON question_banks(cohort_id, slug);
CREATE INDEX IF NOT EXISTS question_banks_status ON question_banks(status, created_at DESC);
CREATE INDEX IF NOT EXISTS question_banks_cohort_status ON question_banks(cohort_id, status, created_at DESC);
