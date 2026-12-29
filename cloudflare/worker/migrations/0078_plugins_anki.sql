-- Plugin platform (Tier 0/1) + Osler -> Anki export (Eyad, 2026-12-29).
--
-- Plugins are declarative only in the MVP: no plugin code runs on the
-- Osler server. A student install is personal (user_id), carries the exact
-- manifest + permissions they accepted, and uninstalling deletes its data,
-- settings and webhook subscriptions with it. External sources are GitHub
-- raw JSON indexes; the official source is built into the Worker.
CREATE TABLE IF NOT EXISTS plugin_sources (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  url         TEXT NOT NULL,
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE(user_id, url)
);
CREATE INDEX IF NOT EXISTS idx_plugin_sources_user ON plugin_sources(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS plugin_installs (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  plugin_id          TEXT NOT NULL,
  source_id          TEXT NOT NULL,
  source_url         TEXT,
  version            TEXT NOT NULL,
  manifest_json      TEXT NOT NULL,
  manifest_hash      TEXT NOT NULL,
  permissions_json   TEXT NOT NULL,
  settings_json      TEXT NOT NULL DEFAULT '{}',
  enabled            INTEGER NOT NULL DEFAULT 1,
  pending_json       TEXT,
  installed_at       INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  UNIQUE(user_id, plugin_id)
);
CREATE INDEX IF NOT EXISTS idx_plugin_installs_user ON plugin_installs(user_id, enabled, updated_at DESC);

CREATE TABLE IF NOT EXISTS plugin_data (
  install_id  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  key         TEXT NOT NULL,
  value_json  TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY(install_id, key)
);
CREATE INDEX IF NOT EXISTS idx_plugin_data_user ON plugin_data(user_id, install_id);

CREATE TABLE IF NOT EXISTS plugin_webhooks (
  id            TEXT PRIMARY KEY,
  install_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  plugin_id     TEXT NOT NULL,
  url           TEXT NOT NULL,
  events_json   TEXT NOT NULL,
  secret_enc    TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  failures      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plugin_webhooks_user ON plugin_webhooks(user_id, enabled, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plugin_webhooks_install ON plugin_webhooks(install_id);

-- Outbox for Tier-0 plugin webhooks only. This is not an Anki queue:
-- Anki delivery is immediate/local or a downloaded .apkg.
CREATE TABLE IF NOT EXISTS plugin_deliveries (
  id            TEXT PRIMARY KEY,
  webhook_id    TEXT NOT NULL,
  install_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  plugin_id     TEXT NOT NULL,
  event         TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'delivered', 'failed', 'dead')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_at       INTEGER NOT NULL,
  last_status   INTEGER,
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  delivered_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_plugin_deliveries_due ON plugin_deliveries(status, next_at);
CREATE INDEX IF NOT EXISTS idx_plugin_deliveries_user ON plugin_deliveries(user_id, created_at DESC);

-- Lightweight Anki accounting only: daily counters (free vs paid) and a
-- short-lived reservation so an export begun while entitled can finish if
-- the subscription ends before local delivery / .apkg download. No detailed
-- export history is kept; reservations expire and are swept on use.
CREATE TABLE IF NOT EXISTS anki_export_counters (
  user_id     TEXT NOT NULL,
  day         TEXT NOT NULL,
  category    TEXT NOT NULL CHECK (category IN ('free', 'paid')),
  count       INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY(user_id, day, category)
);

CREATE TABLE IF NOT EXISTS anki_export_reservations (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  cohort_id     TEXT NOT NULL,
  semester_id   TEXT,
  payload_json  TEXT NOT NULL,
  free_count    INTEGER NOT NULL DEFAULT 0,
  paid_count    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'reserved'
                CHECK (status IN ('reserved', 'completed', 'expired')),
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  completed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_anki_reservations_user ON anki_export_reservations(user_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_anki_reservations_expiry ON anki_export_reservations(status, expires_at);
