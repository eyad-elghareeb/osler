-- MCP token binding + human approvals (Eyad, 2026-12-29).
--
-- A token may be bound to ONE cohort, optionally ONE semester of it, and
-- to a set of capability groups. NULL keeps the legacy meaning (the
-- owner's own scope, unbound) so existing tokens keep working; a bound
-- token is the intersection admin ∩ token ∩ cohort/semester ∩
-- permissions, enforced at verify time and again in the dispatcher.
ALTER TABLE api_tokens ADD COLUMN cohort_id TEXT;
ALTER TABLE api_tokens ADD COLUMN semester_id TEXT;
ALTER TABLE api_tokens ADD COLUMN permissions TEXT;

-- Destructive/publish MCP actions park here until a HUMAN approves in
-- the admin panel (session auth, never the token itself). The agent
-- re-calls the tool with the approval id; the stored args hash must
-- match the re-call exactly and the row is consumed atomically, so an
-- approval can never be replayed or retargeted.
CREATE TABLE IF NOT EXISTS mcp_approvals (
  id           TEXT PRIMARY KEY,
  token_id     TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  tool         TEXT NOT NULL,
  args_hash    TEXT NOT NULL,
  summary      TEXT NOT NULL,
  cohort_id    TEXT,
  semester_id  TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'approved', 'rejected', 'consumed', 'expired')),
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  decided_by   TEXT,
  decided_at   INTEGER,
  consumed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mcp_approvals_status ON mcp_approvals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_approvals_token ON mcp_approvals(token_id, created_at DESC);
