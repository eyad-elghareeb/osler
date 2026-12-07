-- Plan: backfill null cohort values in both D1 databases and normalize any
-- legacy nulls in Worker authorization so old writes remain available.
-- Cohort assignment starts with one shared default so existing users keep
-- access to existing exams when cohort filtering is enabled.
UPDATE users
SET cohort_id = 'default'
WHERE cohort_id IS NULL OR trim(cohort_id) = '';
