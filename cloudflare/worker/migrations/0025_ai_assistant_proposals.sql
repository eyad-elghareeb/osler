-- One row per proposed write from the admin assistant.
--
-- The HMAC token proves a proposal was not tampered with; this table proves it
-- has not been used. Without it a confirmed delete or publish could be replayed
-- inside its ten-minute window, which is the exact mistake the confirmation
-- gate exists to prevent.
CREATE TABLE IF NOT EXISTS ai_assistant_proposals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ai_assistant_proposals_expiry ON ai_assistant_proposals(expires_at);
