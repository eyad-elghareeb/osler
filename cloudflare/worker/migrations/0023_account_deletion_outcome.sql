-- Record the account-deletion outcome on the intent row.
--
-- admin_audit.actor_id is TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
-- (0001_schema.sql). The terminal bookkeeping used to insert an admin_audit
-- completion row with actor_id = deletion.actor_id after deleteAccountAndMark
-- had already deleted that user, so the insert broke the foreign key, the whole
-- batch rolled back, the intent stayed at 'account_deleted', and every
-- reconciler pass repeated the same doomed write while the self-delete route
-- answered 500 for an account that was already gone. The exam-cleanup
-- checkpoint row had the same root cause: it was written against the actor and
-- cascade-deleted with the account, so a retry reported examStepRan: null even
-- though the step had run.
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
