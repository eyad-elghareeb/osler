-- The .apkg export builder (docs/paid-access.md): three columns the queue
-- always needed but the queue-only schema never stored.
--
-- include_media: the request's media choice, parsed since the queue shipped
-- but dropped on insert, so a media-free export could not be honoured.
-- source_packs: JSON array of pack ids the built file drew cards from, so
-- the download route can re-check entitlement after a grant is revoked.
-- claimed_at: when a builder claimed the row, so a build that died mid-run
-- can be reclaimed instead of wedging in 'building' forever.
ALTER TABLE apkg_exports ADD COLUMN include_media INTEGER NOT NULL DEFAULT 1;
ALTER TABLE apkg_exports ADD COLUMN source_packs TEXT;
ALTER TABLE apkg_exports ADD COLUMN claimed_at INTEGER;
