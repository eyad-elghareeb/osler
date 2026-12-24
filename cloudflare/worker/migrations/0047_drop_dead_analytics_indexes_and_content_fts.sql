-- 0047_drop_dead_analytics_indexes_and_content_fts.sql
--
-- Drops only. Every statement is metadata-only in SQLite (DROP INDEX /
-- DROP TRIGGER / DROP TABLE of a virtual table remove schema entries and
-- free pages; none scans or rewrites a populated table), so this stays
-- cheap on a live database however many rows analytics_events or
-- content_objects hold. All statements are IF EXISTS: on a sharded
-- instance analytics_events may not live in core at all, and an instance
-- that already ran `npm run drop:analytics-indexes` has nothing to drop.
--
-- 1. The three unserved analytics_events indexes. D1 bills index
--    maintenance as rows written, and analytics_events is the
--    highest-insert table: with 5 secondary indexes an event insert
--    billed ~6 rows written (table + PK + 5 indexes). No query filters
--    by session_id or path alone, and metric_name only ever filters
--    inside an (event_type, created_at) window the surviving
--    analytics_events_type_time index already bounds; session_id is
--    only COUNT(DISTINCT)-ed over a time window. The runtime bootstrap
--    (src/d1.ts) has created only the two served indexes for a while;
--    this removes the legacy three from databases that still carry
--    them, taking an insert from ~6 billed writes to ~3. The telemetry
--    twin is migrations-telemetry/0009.
DROP INDEX IF EXISTS analytics_events_session;
DROP INDEX IF EXISTS analytics_events_path;
DROP INDEX IF EXISTS analytics_events_type_metric_time;

-- 2. content_fts, the FTS5 index over content_objects, and its three
--    maintenance triggers. Nothing in the worker reads it (search runs
--    on search_docs; grep finds content_fts only in backup/restore
--    tooling), yet every content insert, title update and delete paid
--    trigger writes into the FTS shadow tables. Dropping it also
--    removes the virtual table that made whole-database
--    `wrangler d1 export` refuse this schema; the table-by-table backup
--    scripts keep filtering content_fts out so pre-0047 databases and
--    old backups still restore (they rebuild it only when the target
--    schema still has it).
DROP TRIGGER IF EXISTS content_fts_insert;
DROP TRIGGER IF EXISTS content_fts_delete;
DROP TRIGGER IF EXISTS content_fts_update;
DROP TABLE IF EXISTS content_fts;
