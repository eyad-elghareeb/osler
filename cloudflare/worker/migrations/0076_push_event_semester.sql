-- A semester exam announcement must reach only that semester's
-- students, not the whole batch. NULL stays batch-wide (content and
-- batch-wide exam events, and every row queued before this column).
ALTER TABLE push_events ADD COLUMN semester_id TEXT;
