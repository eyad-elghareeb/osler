-- 0004_analytics_type_metric_time.sql (telemetry shard) — mirrors
-- migrations/0012_analytics_type_metric_time.sql. Keep in sync with that
-- file and the SHARD_SCHEMA_SQL bootstrap in src/index.ts.
CREATE INDEX IF NOT EXISTS analytics_events_type_metric_time
  ON analytics_events(event_type, metric_name, created_at DESC);
