-- ── Grandfather pre-expiry MCP tokens into a deadline ───────────────────────
--
-- OAuth grants used to mint api_tokens rows with expires_at NULL, so a single
-- consent click created a permanent bearer with no deadline. The exchange sets
-- an expiry now; this gives the rows minted before that change one too.
--
-- The schema has no column saying whether a token came from an OAuth exchange
-- or from a person minting one by hand, and a hand-minted token can be
-- permanent on purpose. The only durable signal is the name the exchange
-- writes — "MCP · <client name>", see oauthTokenName() in src/mcp/oauth.ts —
-- so the backfill matches that prefix. A hand-minted token deliberately named
-- with it is caught too. That is a real limitation of the schema, not a rule
-- this migration invents.
--
-- 180 days from now rather than from created_at: a token minted two years ago
-- would otherwise expire the instant this ran, which is a revocation dressed
-- as a deadline. Timestamps here are epoch milliseconds, like every other
-- column in this database. Revoked rows are left alone; they are already dead.
UPDATE api_tokens
   SET expires_at = (strftime('%s', 'now') * 1000) + 15552000000
 WHERE expires_at IS NULL
   AND revoked_at IS NULL
   AND name LIKE 'MCP · %';
