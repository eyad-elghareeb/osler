-- The batch a new student picked on the register form, parked on the
-- Google OAuth state the way an invite code already is (0029).
--
-- Account creation asks the student for their batch (and semester)
-- instead of silently landing them in `default`. The password form
-- sends the pick with the registration; the Google door leaves the
-- app, so the pick has to ride the state row to the callback that
-- creates the account. NULL = no pick was made (an existing account
-- signing in, or an invite deciding instead). The callback re-checks
-- the parked pick against the registry before it enrols anyone, so a
-- batch archived mid-round-trip refuses instead of enrolling.
ALTER TABLE oauth_states ADD COLUMN signup_cohort_id TEXT;
ALTER TABLE oauth_states ADD COLUMN signup_semester_id TEXT;
