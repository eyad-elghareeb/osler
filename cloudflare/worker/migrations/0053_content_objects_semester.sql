-- Content registry rows know their semester (0053).
--
-- Semester content already lives under its own storage prefix
-- (`tenants/<batch>/s/<semester>/…`) and serves only that semester, but
-- the registry stopped at the batch: `published_r2_key` is the LOGICAL
-- path, so semester 9 and semester 10 publishing the same pack path
-- collided in the ownership guard and in the unique index, and the
-- second publish was refused as if it would overwrite the first
-- semester's students. The fresh-instance chain already modelled this
-- column and the per-scope index (migrations-fresh/0002); this brings
-- the incremental chain to the same shape, exactly as 0033 did for the
-- cohort column.
--
-- NULL (every existing row) is batch-wide content, which is what those
-- rows are: published from a batch scope, readable by every semester
-- through the batch fallback.
ALTER TABLE content_objects ADD COLUMN semester_id TEXT;

DROP INDEX IF EXISTS content_objects_cohort_published_key_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS content_objects_cohort_published_key_uniq
  ON content_objects(cohort_id, COALESCE(semester_id, ''), published_r2_key)
  WHERE published_r2_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS content_objects_semester
  ON content_objects(cohort_id, semester_id, status);
