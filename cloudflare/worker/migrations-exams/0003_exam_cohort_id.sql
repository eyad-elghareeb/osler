-- Scheduled exams are visible only to users in the same assigned cohort.
ALTER TABLE exams ADD COLUMN cohort_id TEXT;
CREATE INDEX exams_cohort_status ON exams(cohort_id, status);
