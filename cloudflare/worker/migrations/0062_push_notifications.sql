-- Web Push subscriptions and the student's notification choices.
-- One row per browser/device subscription; endpoint is the identity a
-- push service gave it, unique across the instance so re-subscribing
-- the same device updates its row instead of piling up duplicates.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);

-- What the student chose: content/exam alerts on or off, and the
-- review-reminder time THEY picked (NULL until they pick one — there
-- is no default reminder). due_count is the client's last report of
-- reviews due; the cron only reminds while that report is fresh.
CREATE TABLE IF NOT EXISTS push_preferences (
  user_id TEXT PRIMARY KEY,
  content_enabled INTEGER NOT NULL DEFAULT 1,
  review_enabled INTEGER NOT NULL DEFAULT 0,
  reminder_time TEXT,
  timezone TEXT,
  due_count INTEGER NOT NULL DEFAULT 0,
  due_reported_at INTEGER,
  language TEXT,
  updated_at INTEGER NOT NULL
);

-- Events waiting for the hourly fan-out, deduplicated by key so a
-- re-publish or a double cron run never notifies twice.
CREATE TABLE IF NOT EXISTS push_events (
  event_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  navigate TEXT NOT NULL,
  cohort_id TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_push_events_pending ON push_events(sent_at, created_at);
