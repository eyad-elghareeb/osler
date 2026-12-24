-- Invites enrol into a semester, and the content registry's cohort column
-- is repaired where the adopt path wrote the published key into it (0051).
--
-- An invite already named the batch a new account lands in; the semester
-- inside that batch is the other half of enrolment (`users.semester_id`
-- plus the `user_semesters` history). NULL means the whole batch, which is
-- what every invite minted before this migration means.
ALTER TABLE invites ADD COLUMN semester_id TEXT REFERENCES semesters(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS invites_semester ON invites(semester_id);

-- The adopt/backfill insert bound its parameters one position off, so
-- `cohort_id` received the published R2 key and the duplicate guard
-- compared the key column against the cohort name. Rows written that way
-- name a path where a batch belongs: they are invisible to every
-- cohort-scoped admin list and the guard never matched, so a re-run
-- adopted the same pack again. A cohort id is a slug; anything that is
-- not one (or that equals its own published key) belongs to the default
-- batch, the same landing 0044 gave non-slug legacy values.
UPDATE content_objects
SET cohort_id = 'default'
WHERE cohort_id = published_r2_key
   OR cohort_id NOT GLOB '[a-z0-9]*'
   OR cohort_id GLOB '*[^a-z0-9-]*'
   OR length(cohort_id) > 63;
