-- %PLAN% (delete before commit): Exams gain folder organization.
-- Worker (src/exams.ts): EXAM_SCHEMA_SQL self-heal gains the folder table +
-- guarded exams.folder_id ALTER (SQLite cannot ADD COLUMN IF NOT EXISTS);
-- new admin routes GET/POST /v1/admin/exams/folders and PATCH/DELETE
-- /v1/admin/exams/folders/:id (cycle check, case-insensitive sibling-name
-- uniqueness, subtree delete that moves exams up); POST/PATCH exam accepts
-- folderId; student GET /v1/exams + admin GET list return folders[] and join
-- folder_name. Frontend: cloud.ts loses/types exams.ts cache passes folders
-- through; student ExamsView gets a breadcrumb+chips folder browser;
-- admin exams console gets a folder bar (create/rename/delete via dropdowns)
-- and a Folder select in the create/edit dialogs; shared client helpers in
-- src/lib/osler/exam-folders.ts; i18n keys in en/ar (+en-admin/ar-admin);
-- MCP exam-tools gains list/save/delete folder tools.

-- 0002 — Exam folders (browsable organization for scheduled exams).
--
-- A folder tree lives beside the exams rows: each exam carries folder_id,
-- folders nest through parent_id (nullable = top level). Folder deletion
-- moves its exams — and every nested folder's exams — up to the deleted
-- folder's parent, so organization is never silently thrown away.
--
-- The exams.folder_id FK is intentionally NOT declared here: SQLite's
-- ALTER TABLE ADD COLUMN cannot carry a REFERENCES clause, and the column
-- must exist in every already-migrated 0001 database too. Referential
-- cleanup is enforced by the admin routes (delete/convert of a folder moves
-- its exams first); a dangling non-null folder_id would only ever appear
-- from direct SQL tampering.
--
-- ensureExamSchema (src/exams.ts) mirrors these statements to self-heal a
-- fresh EXAMS_DB the same way it already mirrors 0001; migrations remain
-- the source of truth.

CREATE TABLE exam_folders (
  id         TEXT NOT NULL PRIMARY KEY,
  parent_id  TEXT REFERENCES exam_folders(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(name) >= 1 AND length(name) <= 200),
  -- Manual ordering hint inside a folder (future reorder UI); display falls
  -- back to name order, so every folder shares 0 today.
  position   INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One folder name per sibling level, case-insensitive; the bare '' bucket
-- covers top-level folders (parent_id may be NULL, which a plain UNIQUE
-- pair would treat as distinct every time).
CREATE UNIQUE INDEX idx_exam_folders_sibling ON exam_folders(COALESCE(parent_id, ''), lower(name));

ALTER TABLE exams ADD COLUMN folder_id TEXT;
CREATE INDEX exams_folder ON exams(folder_id);
