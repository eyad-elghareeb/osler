-- 0017. MCP API-token lookup index.
--
-- verifyApiToken resolves every bearer request with
--   SELECT ... FROM api_tokens t JOIN users u ... WHERE t.token_hash = ?
-- api_tokens carries no index on token_hash, so each MCP call,
-- self-service token list, or OAuth grant performs a full table scan.
-- token_hash is a base64url SHA-256 of the secret (collision-free by
-- construction, unique per row), so a UNIQUE index is both the fastest
-- and a self-checking lookup path.
CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_token_hash ON api_tokens(token_hash);
