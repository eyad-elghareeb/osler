-- A semester-stamped content/exam announcement must reach only that
-- semester's students, not the whole batch. NULL stays batch-wide
-- (batch-wide packs/exams, review reminders, and every content row
-- queued before this column — semester content was suppressed at
-- the publish doors, so no pending content row can leak).
ALTER TABLE push_events ADD COLUMN semester_id TEXT;

-- Pending exam announcements queued before this column carry no
-- slice and cannot be narrowed from the core database (the exams
-- table lives in EXAMS_DB), so a semester exam among them would fan
-- out cohort-wide after the deploy. Tombstone them instead: the
-- exam itself stays visible to its semester, only the push is
-- dropped. Apply this migration together with the Worker deploy —
-- an old Worker left running after it would queue new cohort-only
-- exam rows the new fan-out cannot tell from batch-wide ones.
UPDATE push_events
   SET sent_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
       claimed_at = NULL,
       claim_token = NULL
 WHERE kind = 'exam' AND sent_at IS NULL;
