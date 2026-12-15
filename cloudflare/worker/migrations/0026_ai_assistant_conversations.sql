-- One row per admin per conversation, so the assistant's history survives a
-- reload.
--
-- Keyed by admin and conversation together: every read and delete carries the
-- admin's own user_id, so the key is the access rule and no row can be reached
-- across accounts. The retention pass drops a row 30 days after its last
-- change, and "clear conversation" deletes it immediately.
CREATE TABLE IF NOT EXISTS ai_assistant_conversations (
  user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  messages TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, conversation_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_assistant_conversations_updated
  ON ai_assistant_conversations(updated_at);
