-- Resumable push fan-out. Until now the hourly cron claimed an event
-- (sent_at = now) BEFORE sending and read at most 200 subscriptions, so
-- recipient 201 onward — and everyone, if the invocation died after the
-- claim — silently never got the notification. The same shape lost
-- due-review reminders: the dedupe row was written as already-sent
-- before fanOut ran, and the preference scan stopped at 500 students.
--
-- fanout_cursor is the last subscription id a run finished with; the
-- next run resumes strictly after it. claimed_at/claim_token are a
-- lease so overlapping cron triggers never fan the same event out
-- twice, and sent_at is only stamped when the last page is done.
-- fanout_attempts counts consecutive transient failures at the cursor
-- so one poisoned subscription cannot block the queue forever.
-- user_id targets a single student (due-review reminders queue as
-- ordinary pending events now, deduplicated by event_key as before);
-- NULL keeps the cohort/everyone targeting of content and exam events.
ALTER TABLE push_events ADD COLUMN user_id TEXT;
ALTER TABLE push_events ADD COLUMN fanout_cursor TEXT;
ALTER TABLE push_events ADD COLUMN claimed_at INTEGER;
ALTER TABLE push_events ADD COLUMN claim_token TEXT;
ALTER TABLE push_events ADD COLUMN fanout_attempts INTEGER NOT NULL DEFAULT 0;
