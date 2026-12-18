-- Cohorts in the search index.
--
-- Slice one put content, credentials and cache keys behind a cohort. The index
-- stayed instance-wide, so a cohort host answered "search unavailable" rather
-- than serve another batch's question text. This is the other half: the index
-- becomes a slice of the same two tables per cohort, not a second index.
--
-- `search_docs.cohort_id` defaults to 'default', which is the cohort every row
-- written so far belongs to, so nothing needs a backfill and an instance that
-- never configures a cohort keeps exactly the index it had.
--
-- `doc_key` stays UNIQUE, and that is deliberate: it is `<kind>:<category>:<pack
-- uid>:<item>`, which two cohorts can legitimately produce for the same pack
-- path. The writer qualifies the key with the cohort for any non-default cohort
-- (see scopedDocKey in src/search-index.ts) rather than rebuilding a table with
-- an integer primary key that the FTS rows point at by rowid. The default
-- cohort's keys are untouched, so the rows already in the index keep working.
ALTER TABLE search_docs ADD COLUMN cohort_id TEXT NOT NULL DEFAULT 'default';

-- Every query in the index filters on (cohort, category, pack) — the delete and
-- reconcile paths by all three, the search path by cohort alone.
CREATE INDEX IF NOT EXISTS search_docs_cohort_pack ON search_docs(cohort_id, category, pack_uid);

-- `search_state` was keyed by category alone, which is exactly the collision
-- this change removes: one row per category across the whole instance. SQLite
-- cannot change a primary key in place, so the table is rebuilt with
-- (cohort_id, category) as its key. It is small — one row per category per
-- cohort — and the INSERT carries the existing rows across as the default
-- cohort, so no instance loses its "indexed at" history.
CREATE TABLE IF NOT EXISTS search_state_cohort (
  cohort_id TEXT NOT NULL DEFAULT 'default',
  category TEXT NOT NULL,
  indexed_at INTEGER,
  doc_count INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  content_version TEXT,
  PRIMARY KEY (cohort_id, category)
);

INSERT OR IGNORE INTO search_state_cohort (cohort_id, category, indexed_at, doc_count, dirty, last_error, content_version)
  SELECT 'default', category, indexed_at, doc_count, dirty, last_error, content_version FROM search_state;

DROP TABLE search_state;

ALTER TABLE search_state_cohort RENAME TO search_state;
