-- Invite-only mode: the keys, who used them, and the queue of people asking
-- for one.
--
-- The code itself is never stored. `code_hash` is SHA-256 of the normalized
-- code (see src/access.ts) and `code_hint` is its last four characters, which
-- is enough for an admin to match a row to the message they sent without the
-- database being able to reproduce a working key.
--
-- Invites carry a cohort because users.cohort_id already scopes exams, so an
-- invite is the natural place to hand a new account its cohort instead of
-- making an admin set it afterwards.
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL,
  cohort_id TEXT NOT NULL DEFAULT 'default',
  note TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  revoked_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invites_active ON invites(revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS invites_created ON invites(created_at DESC);

-- One row per account an invite produced. Deleting an account leaves this
-- row: the invite still spent a use, and an audit trail that forgets is not
-- one. `user_id` is deliberately not a foreign key for the same reason.
CREATE TABLE IF NOT EXISTS invite_uses (
  id TEXT PRIMARY KEY,
  invite_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invite_uses_invite ON invite_uses(invite_id);

-- "Request access": the person who arrives at a private instance without a
-- code. Rows are a queue an admin works through, not accounts: approving one
-- mints an invite, and nothing about the request grants anything by itself.
CREATE TABLE IF NOT EXISTS access_requests (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  invite_id TEXT
);
CREATE INDEX IF NOT EXISTS access_requests_status ON access_requests(status, created_at DESC);
