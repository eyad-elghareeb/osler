-- Semester-bound staff tier.
--
-- A cohort-bound staff grant may narrow to ONE semester of its batch:
-- `semester_id` names it, NULL keeps the historical whole-batch reach
-- every existing grant already has. The pair (cohort_id, semester_id)
-- is the unit staff-scope.ts resolves; a semester admin runs that
-- semester's content, people, tickets, entitlements, banks and exams,
-- and nothing of a sibling semester or the batch-wide slice.
--
-- No FK to semesters(id): semester ids are global and the composite
-- (cohort_id, semester_id) reference semesters(cohort_id, id) is what
-- other tables use, but SQLite cannot add a composite FK with ALTER
-- TABLE, and rebuilding staff_grants would churn its triggers' table.
-- The minting routes prove the semester belongs to the cohort against
-- the registry (semesterInCohort), and the seam treats a semester that
-- does not belong as a slice nothing matches.
ALTER TABLE staff_grants ADD COLUMN semester_id TEXT;

-- One live grant per (account, batch, semester, role): the same person
-- may now hold batch_admin of semester 9 and content_admin of semester
-- 10, and a whole-batch grant beside neither duplicates them.
DROP INDEX IF EXISTS staff_grants_live;
CREATE UNIQUE INDEX staff_grants_live
  ON staff_grants(user_id, COALESCE(cohort_id, ''), COALESCE(semester_id, ''), role)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS staff_grants_semester
  ON staff_grants(cohort_id, semester_id, role) WHERE revoked_at IS NULL;
