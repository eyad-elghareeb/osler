-- 0056_drop_dead_content_indexes.sql
--
-- Drops only. DROP INDEX is metadata-only in SQLite (no table scan, no
-- per-row rewrite), so this stays cheap on a live database however many
-- rows the tables below hold. All statements are IF EXISTS: an instance
-- whose schema never carried one of these (a fresh install built from
-- migrations-fresh/, which never created the first two) has nothing to
-- drop. No runtime bootstrap recreates any of them (the search schema
-- seam and the fresh chain were updated in the same change), so the
-- drops stick.
--
-- D1 bills index maintenance as rows written, so every index below cost
-- ~1 billed write on every insert/update/delete of its table while
-- answering no query. Measured on a local D1: a search document insert
-- billed 6 rows with the migrated chain's four secondary indexes and 3
-- with the one index every query actually uses, so a first build of a
-- 7,812-document category paid ~23,400 billed rows for indexes alone.
--
-- 1. search_docs_pack (category, pack_uid) from 0032. Every search_docs
--    query filters cohort_id first, and the surviving
--    search_docs_cohort_semester_pack (cohort_id, semester_id, category,
--    pack_uid) from 0044 answers each of them.
DROP INDEX IF EXISTS search_docs_pack;
--
-- 2. search_docs_cohort_pack (cohort_id, category, pack_uid) from 0034.
--    Every category query also names the semester slice
--    (semester_id = ? or IS NULL), so the 0044 composite above is the
--    index those queries use; the cohort-only status count uses its
--    leading column.
DROP INDEX IF EXISTS search_docs_cohort_pack;
--
-- 3. search_docs_kind (kind, category) from 0032. No query filters on
--    kind; it is a selected column only.
DROP INDEX IF EXISTS search_docs_kind;
--
-- 4. content_objects_target_path (target_path) from 0001. No query
--    filters or orders by target_path; it is read from rows fetched by
--    id or published key. The table bills ~12 rows per adopted pack
--    with its full index set, so a dead index is 1,000 billed rows per
--    1,000-pack adopt.
DROP INDEX IF EXISTS content_objects_target_path;
--
-- 5. idx_content_edit_events_pack (pack_uid, id) from 0018. The edit
--    feed reads by (cohort_id, id) and prunes by id; nothing looks an
--    event up by pack.
DROP INDEX IF EXISTS idx_content_edit_events_pack;
