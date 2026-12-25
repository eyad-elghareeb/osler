-- 0060_entitlement_scope_and_edit_semester.sql
--
-- Paid grants and edit events learn the semester (and, for grants, the
-- cohort) they belong to. Until now a user grant was instance-wide: the
-- same pack id published by batch 61 and by a group cohort (MRCP) is
-- different content under one id, and a purchase in one opened the
-- other. A grant may now name the cohort/semester it was sold for and
-- resolves only in that scope. NULL is the legacy shape — every grant
-- written before this migration stays instance-wide, so no existing
-- purchase breaks. The live-row unique index gains the scope, because
-- the same pack sold for two batches is two purchases.
--
-- content_edit_events gains semester_id for the same reason at feed
-- scale: a semester-10 publish named its pack title and changed stems
-- to semester-9 readers of the same batch. NULL = batch-wide, which is
-- what every existing row is read as.
--
-- question_item_stats (core) is created here because attempts.ts has
-- written it cohort/semester-scoped since the cohort seam landed, but
-- no core migration ever created it — a fresh instance's first attempts
-- submission 500ed on the missing table (the fresh chain has carried
-- it from the start). IF NOT EXISTS: an instance that already has the
-- table (hand-patched, or built from the fresh chain) keeps its rows.
ALTER TABLE entitlements ADD COLUMN cohort_id TEXT;
ALTER TABLE entitlements ADD COLUMN semester_id TEXT;

DROP INDEX IF EXISTS entitlements_live_unique;
CREATE UNIQUE INDEX entitlements_live_unique
  ON entitlements(subject_type, subject_id, kind, item_key, COALESCE(cohort_id, ''), COALESCE(semester_id, ''))
  WHERE revoked_at IS NULL;

ALTER TABLE content_edit_events ADD COLUMN semester_id TEXT;
CREATE INDEX IF NOT EXISTS idx_content_edit_events_scope
  ON content_edit_events(cohort_id, semester_id, id);

CREATE TABLE IF NOT EXISTS question_item_stats (
  cohort_id      TEXT NOT NULL,
  semester_id    TEXT NOT NULL,
  pack_uid       TEXT NOT NULL,
  item_id        TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  correct        INTEGER NOT NULL DEFAULT 0,
  wrong          INTEGER NOT NULL DEFAULT 0,
  skipped        INTEGER NOT NULL DEFAULT 0,
  ms_sum         INTEGER NOT NULL DEFAULT 0,
  ms_count       INTEGER NOT NULL DEFAULT 0,
  flag_count     INTEGER NOT NULL DEFAULT 0,
  revealed_count INTEGER NOT NULL DEFAULT 0,
  options_json   TEXT NOT NULL DEFAULT '[]',
  time_json      TEXT NOT NULL DEFAULT '[]',
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (cohort_id, semester_id, pack_uid, item_id)
) WITHOUT ROWID;
