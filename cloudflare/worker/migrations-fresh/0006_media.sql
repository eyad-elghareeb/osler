-- 0006_media.sql — video and large media, one table, two providers.
--
-- The instance already serves video out of R2 (content-files/videos/…). The
-- new requirement is that an instance MAY instead host video on Cloudflare
-- Stream — optional, per instance, bring-your-own-account. This file is that
-- decision in schema form.
--
-- WHY A SIBLING TABLE AND NOT MORE COLUMNS ON content_objects
--   * content_objects is the PUBLISHING registry: `r2_key_base` is NOT NULL and
--     UNIQUE, and it is the row's identity. A Stream video has no R2 key at
--     all, so carrying one there means making the identity column nullable —
--     every query, the unique index and the publish path then have to handle
--     "sometimes there is no key", which is the shape that grows bugs.
--   * Stream assets are not published packs. They are ingested, they process
--     asynchronously, they can fail, they can be re-encoded, and their state
--     changes on a webhook. That lifecycle does not belong in the table whose
--     status column means draft/pending/published/rejected.
--   * A pack can reference either kind. `content_object_id` links a Stream
--     asset back to the registry row that publishes it, so a pack's manifest
--     is built the same way for both.
-- So: a sibling table with a provider discriminator, and a nullable link to
-- content_objects. One video system with two backends, not two systems.
--
-- SECRETS
-- The Stream API token is NEVER in this database. It lives in the Worker
-- secret `STREAM_API_TOKEN` (and in the vault, for the agent and the owner),
-- because a database row is readable by every admin screen, every backup and
-- every `SELECT *` someone pastes into a ticket. `instance_settings` holds only
-- what is not a secret: the account id and the customer subdomain, which appear
-- in public playback URLs anyway.
--
-- FALLBACK WHEN STREAM IS CONFIGURED BUT THE CREDENTIAL IS NOT USABLE
-- Three states, and each has a defined answer (see
-- docs/cohort-native-schema.md §Video):
--   provider not configured  → video is off; the pack still lists, and the
--                              asset answers `video_unavailable`. Nothing else
--                              on the instance changes.
--   token missing/revoked    → no new signed URL can be minted. Rows keep
--                              their metadata and thumbnails; playback answers
--                              `video_unavailable` with a retryable flag. A
--                              signed URL already issued keeps working until
--                              its TTL (minutes, not hours).
--   asset failed/processing  → the row's own status says so, with the provider
--                              error kept for the admin. A pack never fails as
--                              a whole because one video did.

PRAGMA foreign_keys = ON;

CREATE TABLE media_assets (
  id                TEXT PRIMARY KEY,
  cohort_id         TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  -- NULL = the whole batch; otherwise the semester whose teaching it is.
  semester_id       TEXT,
  provider          TEXT NOT NULL CHECK (provider IN ('r2', 'stream')),

  -- R2 side (provider = 'r2'). The logical key, like content_objects: the
  -- tenant prefix is applied by the bucket wrapper, so it never contains the
  -- cohort.
  r2_key            TEXT,

  -- Stream side (provider = 'stream'). `stream_uid` is Stream's own id; the
  -- playback URLs are cached here so a listing does not call the Stream API
  -- per row (the API is rate-limited and the URLs are stable).
  stream_uid        TEXT,
  stream_status     TEXT CHECK (stream_status IN ('queued', 'inprogress', 'ready', 'error')),
  playback_hls      TEXT,
  playback_dash     TEXT,
  thumbnail_url     TEXT,
  require_signed_urls INTEGER NOT NULL DEFAULT 1 CHECK (require_signed_urls IN (0, 1)),
  -- A signed URL is minted per request for a signed asset; this is how long it
  -- may live. Short by design: it is a bearer capability in a URL.
  signed_url_ttl_s  INTEGER NOT NULL DEFAULT 3600,

  -- Both
  title             TEXT,
  duration_seconds  REAL,
  width             INTEGER,
  height            INTEGER,
  size_bytes        INTEGER,
  status            TEXT NOT NULL DEFAULT 'ready'
                    CHECK (status IN ('uploading', 'processing', 'ready', 'failed', 'unplayable')),
  error             TEXT,
  -- The registry row that publishes this asset, when it is published in a pack.
  content_object_id TEXT REFERENCES content_objects(id) ON DELETE SET NULL,
  pack_uid          TEXT,
  path              TEXT,
  created_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,

  -- A row must name exactly the backend it claims. Without this an 'r2' row
  -- with no key would serve a 500 at playback time instead of failing at write
  -- time, where the admin can still see it.
  CHECK (
    (provider = 'r2' AND r2_key IS NOT NULL AND stream_uid IS NULL)
    OR
    (provider = 'stream' AND stream_uid IS NOT NULL AND r2_key IS NULL)
  ),
  FOREIGN KEY (cohort_id, semester_id) REFERENCES semesters(cohort_id, id) ON DELETE RESTRICT
);
-- NULLs are distinct in a SQLite unique index, so these two indexes coexist
-- without a partial predicate: many R2 rows have no stream_uid, many Stream
-- rows have no r2_key, and neither collides.
CREATE UNIQUE INDEX media_assets_cohort_r2
  ON media_assets(cohort_id, COALESCE(semester_id, ''), r2_key);
-- A Stream UID is unique per Cloudflare account, so it is unique here: one row
-- per ingested video. A video two cohorts should both see is one row owned by
-- the `shared` cohort, not two rows pointing at the same UID.
CREATE UNIQUE INDEX media_assets_stream ON media_assets(stream_uid);
CREATE INDEX media_assets_cohort_status ON media_assets(cohort_id, status, updated_at DESC);
CREATE INDEX media_assets_content_object ON media_assets(content_object_id);
CREATE INDEX media_assets_pack ON media_assets(cohort_id, pack_uid);

-- Webhook deliveries from Stream (video.ready, video.error, …).
--
-- Idempotency lives here rather than in memory: Stream retries, and a retried
-- `video.ready` must not re-open a row an admin already marked failed. The
-- payload is kept for a short window so an admin can see what arrived; the
-- signature is verified against a Worker secret before anything is written.
CREATE TABLE media_webhook_events (
  id           TEXT PRIMARY KEY,
  provider     TEXT NOT NULL CHECK (provider IN ('stream')),
  event_type   TEXT NOT NULL,
  stream_uid   TEXT,
  received_at  INTEGER NOT NULL,
  processed_at INTEGER,
  error        TEXT
);
CREATE INDEX media_webhook_events_uid ON media_webhook_events(stream_uid, received_at DESC);
CREATE INDEX media_webhook_events_pending ON media_webhook_events(processed_at)
  WHERE processed_at IS NULL;
