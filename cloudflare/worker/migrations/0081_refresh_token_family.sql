-- Refresh-token rotation families (reuse detection).
-- Every sign-in starts a family; rotation inherits it. Replaying a
-- spent ancestor past the tab-race grace revokes the whole family and
-- the sessions minted along it. Legacy rows keep NULL until their next
-- rotation stamps the spent row's own id as the family name.
ALTER TABLE refresh_tokens ADD COLUMN family_id TEXT;
CREATE INDEX IF NOT EXISTS refresh_tokens_family ON refresh_tokens(family_id, revoked_at);
