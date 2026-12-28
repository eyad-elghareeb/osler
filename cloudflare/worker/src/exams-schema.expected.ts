// GENERATED FILE - do not edit by hand.
//
// Source of truth: cloudflare/worker/migrations-exams/*.sql, the numbered
// migrations for the dedicated exams database. Regenerate with
// `npm run gen:exams-schema`; `npm run audit:exams-schema` fails when this
// file and the migrations disagree.
//
// Shape only. Migration 0004 is a data backfill and cannot be checked here;
// nothing in this file stands in for it.

/** Tables the exams database must have, and the migration that creates each. */
export const EXPECTED_EXAM_TABLES: { table: string; migration: string }[] = [
  {"table":"exams","migration":"0001_exams.sql"},
  {"table":"exam_attempts","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","migration":"0001_exams.sql"},
  {"table":"exam_folders","migration":"0002_exam_folders.sql"},
];

/** Columns each table must have, and the migration that adds each. */
export const EXPECTED_EXAM_COLUMNS: { table: string; column: string; migration: string }[] = [
  {"table":"exams","column":"id","migration":"0001_exams.sql"},
  {"table":"exams","column":"content_id","migration":"0001_exams.sql"},
  {"table":"exams","column":"title","migration":"0001_exams.sql"},
  {"table":"exams","column":"duration_minutes","migration":"0001_exams.sql"},
  {"table":"exams","column":"attempts_policy","migration":"0001_exams.sql"},
  {"table":"exams","column":"max_attempts","migration":"0001_exams.sql"},
  {"table":"exams","column":"available_from","migration":"0001_exams.sql"},
  {"table":"exams","column":"available_until","migration":"0001_exams.sql"},
  {"table":"exams","column":"release_policy","migration":"0001_exams.sql"},
  {"table":"exams","column":"release_at","migration":"0001_exams.sql"},
  {"table":"exams","column":"notify_email","migration":"0001_exams.sql"},
  {"table":"exams","column":"show_answers","migration":"0001_exams.sql"},
  {"table":"exams","column":"passing_percent","migration":"0001_exams.sql"},
  {"table":"exams","column":"shuffle_questions","migration":"0001_exams.sql"},
  {"table":"exams","column":"question_count","migration":"0001_exams.sql"},
  {"table":"exams","column":"language","migration":"0001_exams.sql"},
  {"table":"exams","column":"status","migration":"0001_exams.sql"},
  {"table":"exams","column":"released_at","migration":"0001_exams.sql"},
  {"table":"exams","column":"closed_at","migration":"0001_exams.sql"},
  {"table":"exams","column":"converted_at","migration":"0001_exams.sql"},
  {"table":"exams","column":"created_by","migration":"0001_exams.sql"},
  {"table":"exams","column":"created_at","migration":"0001_exams.sql"},
  {"table":"exams","column":"updated_at","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"id","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"exam_id","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"user_id","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"attempt_number","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"status","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"started_at","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"deadline_at","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"submitted_at","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"time_spent_ms","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"question_order","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"answers","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"answers_compressed","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"question_results","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"question_results_compressed","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"score_percent","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"correct_count","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"total_questions","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"auto_submitted","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"grading_status","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"graded_at","migration":"0001_exams.sql"},
  {"table":"exam_attempts","column":"graded_by","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","column":"exam_id","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","column":"question_id","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","column":"attempts","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","column":"correct","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","column":"wrong","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","column":"skipped","migration":"0001_exams.sql"},
  {"table":"exam_question_stats","column":"score_sum","migration":"0001_exams.sql"},
  {"table":"exam_folders","column":"id","migration":"0002_exam_folders.sql"},
  {"table":"exam_folders","column":"parent_id","migration":"0002_exam_folders.sql"},
  {"table":"exam_folders","column":"name","migration":"0002_exam_folders.sql"},
  {"table":"exam_folders","column":"position","migration":"0002_exam_folders.sql"},
  {"table":"exam_folders","column":"created_by","migration":"0002_exam_folders.sql"},
  {"table":"exam_folders","column":"created_at","migration":"0002_exam_folders.sql"},
  {"table":"exam_folders","column":"updated_at","migration":"0002_exam_folders.sql"},
  {"table":"exams","column":"folder_id","migration":"0002_exam_folders.sql"},
  {"table":"exams","column":"cohort_id","migration":"0003_exam_cohort_id.sql"},
  {"table":"exam_attempts","column":"answer_key","migration":"0005_exam_attempt_answer_key.sql"},
  {"table":"exam_folders","column":"cohort_id","migration":"0006_exam_folders_cohort.sql"},
  {"table":"exams","column":"semester_id","migration":"0007_exam_semester_id.sql"},
];
