-- Server-side Anki export ledger (hashes only). Daily Anki/plugin-content
-- quota is claimed when note fields leave the server, and this ledger —
-- not a client-supplied "already in my Anki" list — decides which cards
-- are new. identity_hash is SHA-256 of the card identity, so no card
-- content or readable export history is stored. Rows are deleted with
-- the account (deleteUserPluginData / account-deletion-complete).
CREATE TABLE IF NOT EXISTS anki_exported_identities (
  user_id           TEXT NOT NULL,
  identity_hash     TEXT NOT NULL,
  category          TEXT NOT NULL CHECK (category IN ('free', 'paid')),
  first_exported_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, identity_hash)
);
