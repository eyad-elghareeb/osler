-- Record the account-deletion outcome on the intent row.
--
-- 0001_schema.sql declared admin_audit.actor_id as TEXT NOT NULL REFERENCES
-- users(id) ON DELETE CASCADE; 0022_account_deletion_intents.sql rebuilt the
-- table without that foreign key, so on this schema a completion row with a
-- deleted actor no longer fails the constraint (that failure only reproduces on
-- a schema stopped at 0021). The write is wrong anyway: the terminal
-- bookkeeping used admin_audit as its ledger, keyed to an account that
-- deleteAccountAndMark had just deleted, and any error after DELETE FROM users
-- escaped completePersistedAccountDeletion, so the intent stayed at
-- 'account_deleted', the self-delete route answered 500 for an account that was
-- already gone, and every reconciler pass repeated the same write. The
-- exam-cleanup checkpoint was an admin_audit row keyed on that same actor, so
-- the step's outcome lived in a ledger row about an account that no longer
-- existed (and on a 0021-shaped schema that insert failed outright).
--
-- account_deletion_intents has no foreign key on user_id (0022) and survives
-- the delete, so the terminal outcome is recorded here instead.
--
-- completed_at         epoch ms when the intent reached state 'done'
-- outcome              terminal outcome written with 'done' (currently 'done')
-- exam_step_ran        1 = exam cleanup ran, 0 = skipped (EXAMS_DB unbound),
--                      NULL = resumed past the exam step with no checkpoint
--                      (an intent created before this migration)
-- exam_attempts_removed  rows removed by the exam cleanup, or NULL alongside a
--                      NULL exam_step_ran
ALTER TABLE account_deletion_intents ADD COLUMN completed_at INTEGER;
ALTER TABLE account_deletion_intents ADD COLUMN outcome TEXT;
ALTER TABLE account_deletion_intents ADD COLUMN exam_step_ran INTEGER;
ALTER TABLE account_deletion_intents ADD COLUMN exam_attempts_removed INTEGER;
