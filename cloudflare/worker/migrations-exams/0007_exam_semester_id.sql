-- An exam's semester, stamped from its content pack at scheduling time.
--
-- Exams carried only a cohort, so a semester-bound staff grant (core
-- migration 0072) had no slice to confine exam lists, by-id reads or
-- grading to. The pack already names the semester; the exam row now
-- copies it. NULL is a batch-wide exam (its pack was batch-wide, or it
-- predates this column) and stays with the whole-batch tier — a legacy
-- exam is never silently handed to one semester's admin.
ALTER TABLE exams ADD COLUMN semester_id TEXT;

CREATE INDEX IF NOT EXISTS exams_cohort_semester ON exams(cohort_id, semester_id, created_at DESC);
