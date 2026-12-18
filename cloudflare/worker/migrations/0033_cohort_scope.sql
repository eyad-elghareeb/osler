-- Cohorts: the tenant dimension inside one deployment.
--
-- A deployment stays one school (one Worker, one core database, one exams
-- database, one content bucket). A cohort is one batch inside it — 2026, 2027 —
-- and its content lives under its own storage prefix (`tenants/<cohort>/…`),
-- which the Worker applies by wrapping the bucket binding (see src/tenant.ts).
--
-- This migration is the database half of that: the content registry has to know
-- which cohort a row belongs to, because `published_r2_key` is the LOGICAL
-- path (`content-files/qbank/cardiology/questions.json`) and two batches
-- legitimately publish the same logical path. The unique index added in 0014
-- is on that key alone, so without a cohort column the second cohort's publish
-- would fail the constraint — the failure this column exists to remove.
--
-- Everything defaults to 'default', which is the cohort the bare host resolves
-- to and the one whose storage keys carry no prefix, so every existing row
-- belongs to it and no backfill is needed.
ALTER TABLE content_objects ADD COLUMN cohort_id TEXT NOT NULL DEFAULT 'default';

-- Replace the published-key unique index with one scoped to the cohort. Same
-- guarantee inside a cohort (two packs cannot serve one path), no cross-cohort
-- conflict. Partial on purpose, exactly as before: drafts have no key yet.
DROP INDEX IF EXISTS content_objects_published_key_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS content_objects_cohort_published_key_uniq
  ON content_objects(cohort_id, published_r2_key)
  WHERE published_r2_key IS NOT NULL;

-- The Content Studio lists by status inside one cohort.
CREATE INDEX IF NOT EXISTS content_objects_cohort_status
  ON content_objects(cohort_id, status, updated_at DESC);
