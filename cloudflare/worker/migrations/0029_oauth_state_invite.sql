-- Invite-only mode, the Google path: the invite a sign-in started with.
--
-- /v1/auth/google/start validates the code and parks its id on the state row,
-- so the callback that actually creates the account can consume the use. The
-- code itself is never stored here either; the row holds the invite id.
--
-- Additive and nullable: an instance that has not migrated still signs in, and
-- in invite mode it refuses to create a new account through Google rather than
-- creating one without a key (see the callback's invite check).
ALTER TABLE oauth_states ADD COLUMN invite_id TEXT;
