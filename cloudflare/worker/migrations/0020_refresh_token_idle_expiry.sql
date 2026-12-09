-- Refresh credentials expire after 30 days without use. Give existing tokens
-- a 30-day migration window, then let authenticated session refreshes extend
-- their idle expiry.
ALTER TABLE refresh_tokens ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0;
UPDATE refresh_tokens SET last_used_at = unixepoch() * 1000 WHERE last_used_at = 0;
UPDATE refresh_tokens
SET expires_at = MIN(expires_at, last_used_at + 2592000000);
