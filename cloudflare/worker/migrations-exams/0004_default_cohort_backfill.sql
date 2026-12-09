-- Match legacy exams to users backfilled into the shared default cohort.
-- Exam attempts are intentionally untouched; in-progress rows remain valid.
UPDATE exams
SET cohort_id = 'default'
WHERE cohort_id IS NULL OR trim(cohort_id) = '';
