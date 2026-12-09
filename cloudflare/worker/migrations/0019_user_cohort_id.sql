-- Optional cohort used to scope scheduled exams. Existing users remain
-- unassigned until an admin sets cohortId through PATCH /v1/admin/users/:id.
ALTER TABLE users ADD COLUMN cohort_id TEXT;
CREATE INDEX users_cohort_id ON users(cohort_id);
