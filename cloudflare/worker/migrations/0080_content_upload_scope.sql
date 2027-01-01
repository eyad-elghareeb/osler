-- 0080_content_upload_scope.sql - stamp the (cohort, semester) scope a
-- multipart upload was minted in onto its tracking row.
--
-- The bucket view a request holds is scoped to its workspace prefix, so a
-- complete/abort issued from a different workspace aimed
-- resumeMultipartUpload at a prefix where the upload does not exist. The
-- call failed, the tracking row was deleted anyway, and the real staged
-- parts billed forever with nothing left naming them; the cron sweep had
-- the same shape, aborting at the bare key and forgetting the row either
-- way. With the scope on the row, a wrong-workspace call refuses with the
-- tracking intact and the sweep rebinds to the row's own prefix.
--
-- Nullable: rows minted before this migration carry no scope. They age
-- out within UPLOAD_EXPIRY_MS (24h) and are treated as scope-unknown
-- until then; every new init stamps both columns.
ALTER TABLE content_uploads ADD COLUMN cohort_id TEXT;
ALTER TABLE content_uploads ADD COLUMN semester_id TEXT;
