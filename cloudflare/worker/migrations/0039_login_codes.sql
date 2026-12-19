-- 0039_login_codes.sql — one-time codes mailed to an account's address.
--
-- Two jobs, one table, told apart by `purpose`:
--
--   * 'login'          — sign in without a password. Sent to the address on
--                        the account; a completed code is proof of that
--                        mailbox, so it also stamps email_verified_at.
--   * 'verify_address' — prove the address already on the account before it
--                        can be moved, or before a passwordless account can
--                        gain a password. That proof is what stops a stolen
--                        session from turning itself into a permanent one.
--
-- Why a table rather than a signed stateless token (the guest credential's
-- shape): a code has to be spent exactly once and has to stop working after a
-- handful of wrong guesses. Both are counters, and counters need a row. The
-- row is small, short-lived, and swept by the hourly cron.
--
-- code_hash, never the code: a database read must not hand anyone a working
-- sign-in. The hash is domain-separated per user and purpose, so a row copied
-- onto another account does not verify there.

CREATE TABLE IF NOT EXISTS login_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('login', 'verify_address')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

-- One lookup shape: "the newest live code for this account and purpose".
CREATE INDEX IF NOT EXISTS login_codes_active
  ON login_codes(user_id, purpose, consumed_at, created_at);
