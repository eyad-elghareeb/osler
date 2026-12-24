-- 0048_drop_redundant_indexes.sql
--
-- Drops only. DROP INDEX is metadata-only in SQLite (no table scan, no
-- per-row rewrite), so this stays cheap on a live database however many
-- rows the tables below hold. All statements are IF EXISTS: an instance
-- whose schema never carried one of these (a fresh install built from
-- migrations-fresh/, which never created the first three) has nothing
-- to drop. No runtime bootstrap recreates any of them (grep finds these
-- names in no src/ DDL), so the drops stick.
--
-- D1 bills index maintenance as rows written, so every index below cost
-- ~1 billed write on every insert/update of its table while answering
-- no query its surviving composite cannot answer identically:
--
-- 1. content_objects_status (status) is a strict prefix of
--    content_objects_status_updated (status, updated_at DESC) from 0046.
--    Any status equality/range the single-column index served is the
--    leading column of the composite.
DROP INDEX IF EXISTS content_objects_status;
--
-- 2. content_objects_user (created_by) is a strict prefix of
--    content_objects_creator_status (created_by, status, updated_at DESC)
--    from 0001, which serves every creator-only lookup the same way.
DROP INDEX IF EXISTS content_objects_user;
--
-- 3. admin_audit_actor (actor_id) is a strict prefix of
--    admin_audit_actor_target (actor_id, created_at DESC) from 0001/0022.
--    (migrations-fresh names the composite itself admin_audit_actor;
--    fresh installs never run this file, so that index is untouched.)
DROP INDEX IF EXISTS admin_audit_actor;
--
-- 4. user_cohorts_one_primary UNIQUE (user_id) WHERE is_primary = 1 AND
--    left_at IS NULL is subsumed by user_cohorts_one_live UNIQUE
--    (user_id) WHERE left_at IS NULL, both from 0044: one_live already
--    allows at most one live row per user, so at most one of them can
--    be primary. The weaker partial unique enforced nothing the
--    stronger one does not, and paid an index write per membership row.
DROP INDEX IF EXISTS user_cohorts_one_primary;
