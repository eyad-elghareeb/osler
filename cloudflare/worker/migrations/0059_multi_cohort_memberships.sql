-- 0059_multi_cohort_memberships.sql
--
-- A student may belong to several cohorts at once: their batch (61), plus a
-- shared-content group cohort (MRCP) that 61 and 62 both reach, plus any
-- other batch an admin checks for them. The admin checklist is the only
-- writer of that set; the student only picks which ONE membership is active
-- (sessions.active_cohort_id), and content, progress and results resolve
-- against the active cohort alone.
--
-- What changes here, and only here:
--   * `user_cohorts_one_live` (0044) forced one live membership per account.
--     Dropping it is the whole schema change that multi-membership needs:
--     the primary key already keys memberships by (user, cohort), and
--     `user_cohorts_one_primary` still guarantees exactly one primary —
--     the batch legacy mirrors (`users.cohort_id`, entitlements, the admin
--     list filter) keep reading.
--   * `user_cohorts.semester_id` aligns this chain with the fresh chain
--     (migrations-fresh/0001 has carried it from the start): the semester a
--     student is in WITHIN that cohort, so switching cohort cannot drag
--     batch 61's semester pointer into MRCP. Backfilled from the one global
--     pointer where it names a semester of that membership's cohort.
--
-- Additive and reversible in effect: no row is deleted, `left_at` history is
-- untouched, and an instance that never checks a second cohort behaves
-- exactly as before. Dropping an index and adding a nullable column are
-- metadata operations in SQLite — no per-row write burn on a live database
-- beyond the small backfill UPDATE below (one row per membership whose
-- semester pointer already matches — the EXISTS guard keeps rows with
-- no matching semester from being rewritten NULL-over-NULL).
DROP INDEX IF EXISTS user_cohorts_one_live;

ALTER TABLE user_cohorts ADD COLUMN semester_id TEXT REFERENCES semesters(id) ON DELETE RESTRICT;

UPDATE user_cohorts
SET semester_id = (
  SELECT u.semester_id FROM users u
  JOIN semesters s ON s.id = u.semester_id AND s.cohort_id = user_cohorts.cohort_id
  WHERE u.id = user_cohorts.user_id
)
WHERE left_at IS NULL AND semester_id IS NULL
  AND EXISTS (
    SELECT 1 FROM users u
    JOIN semesters s ON s.id = u.semester_id AND s.cohort_id = user_cohorts.cohort_id
    WHERE u.id = user_cohorts.user_id
  );

CREATE INDEX IF NOT EXISTS user_cohorts_user_live
  ON user_cohorts(user_id, is_primary DESC, joined_at) WHERE left_at IS NULL;
