-- Exam folders belong to a cohort, like the exams inside them.
--
-- The folder tree was instance-wide: a batch admin listed every batch's
-- folder names, could rename or delete another batch's empty folders,
-- file their exam into a folder holding another batch's exams, and two
-- batches could not both have a top-level "Finals" folder (the sibling
-- unique index knew no cohort). The fresh chain already modelled
-- `exam_folders.cohort_id`; this brings the exams chain to the same shape.
--
-- Backfill: a folder takes the cohort of the exams inside it when they
-- agree; a folder holding several cohorts' exams (the shared-tree state
-- this fixes) and an empty folder land in 'default', where a global admin
-- can see and re-file them. Children inherit their parent's cohort in a
-- second pass so a tree does not split across cohorts by emptiness.
ALTER TABLE exam_folders ADD COLUMN cohort_id TEXT NOT NULL DEFAULT 'default';

UPDATE exam_folders
   SET cohort_id = COALESCE(
     (SELECT CASE WHEN COUNT(DISTINCT COALESCE(NULLIF(trim(e.cohort_id), ''), 'default')) = 1
                  THEN MIN(COALESCE(NULLIF(trim(e.cohort_id), ''), 'default')) END
        FROM exams e WHERE e.folder_id = exam_folders.id),
     'default');

UPDATE exam_folders
   SET cohort_id = COALESCE(
     (SELECT p.cohort_id FROM exam_folders p WHERE p.id = exam_folders.parent_id),
     cohort_id)
 WHERE parent_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM exams e WHERE e.folder_id = exam_folders.id);

DROP INDEX IF EXISTS idx_exam_folders_sibling;
CREATE UNIQUE INDEX idx_exam_folders_sibling
  ON exam_folders(cohort_id, COALESCE(parent_id, ''), lower(name));
CREATE INDEX exam_folders_cohort ON exam_folders(cohort_id, parent_id, position);
