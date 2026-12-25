-- 0008_multi_cohort_memberships.sql
--
-- The fresh-chain half of migrations/0059: a student may hold several live
-- memberships at once (their batch plus shared-content group cohorts such
-- as MRCP), one of them primary. `user_cohorts_one_live` from 0001 forced
-- exactly one; `user_cohorts_one_primary` stays, and the per-membership
-- `semester_id` column already exists in this chain.
DROP INDEX IF EXISTS user_cohorts_one_live;

CREATE INDEX IF NOT EXISTS user_cohorts_user_live
  ON user_cohorts(user_id, is_primary DESC, joined_at) WHERE left_at IS NULL;
