-- 0012_analytics_type_metric_time.sql — composite index for the admin
-- analytics panels that filter on all three columns at once:
--   web-vitals CLS pass (event_type='web_vital', metric_name='CLS', range),
--   api-performance per-endpoint rollups (event_type='api_call', range),
--   AI adoption proxy usage (event_type='api_call', metric_name=..., range).
-- Previously only (event_type, created_at) existed, so the metric_name
-- filter scanned. Keep in sync with migrations-telemetry/0004 and the
-- SHARD_SCHEMA_SQL bootstrap in src/index.ts.
CREATE INDEX IF NOT EXISTS analytics_events_type_metric_time
  ON analytics_events(event_type, metric_name, created_at DESC);
