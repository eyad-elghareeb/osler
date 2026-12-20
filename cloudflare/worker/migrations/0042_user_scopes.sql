-- Scopes: the grants that `users.role` cannot hold.
--
-- `users.role` has carried `CHECK (role IN ('student','admin'))` since the
-- baseline (0001_schema.sql:48). No migration ever widened it, and SQLite
-- cannot drop a CHECK constraint, so `content_admin` - a role the Worker, the
-- admin panel and the MCP surface all already understand - could never be
-- stored. `UPDATE users SET role='content_admin'` fails with a constraint
-- error on every instance built from these migrations.
--
-- Widening the constraint would mean rebuilding `users`, and ten tables cascade
-- from that one (content_objects, progress_documents, sessions, admin_audit,
-- auth_identities, ...): dropping the parent fires the cascades and deletes
-- every content object and every student's progress. D1 runs a migration inside
-- a transaction and offers no hook before it, so `PRAGMA foreign_keys=OFF`
-- cannot be used to avoid that (verified: the pragma is a no-op inside the
-- transaction, and the rows go).
--
-- So the extra tiers live here instead. `role` stays the coarse column it is,
-- and the effective role is `admin` if role is admin, else `content_admin` if a
-- scope row exists, else `student`. Additive only: one table and one index, no
-- ALTER, no rebuild, no backfill - no instance could ever have stored
-- content_admin, so there is nothing to migrate into it.
CREATE TABLE IF NOT EXISTS user_scopes (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  granted_by TEXT,
  PRIMARY KEY (user_id, scope)
);

-- The admin panel filters users by effective role, which is this lookup per row.
CREATE INDEX IF NOT EXISTS user_scopes_scope ON user_scopes(scope, user_id);
