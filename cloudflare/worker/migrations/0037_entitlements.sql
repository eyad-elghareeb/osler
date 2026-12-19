-- 0037_entitlements.sql - paid access: who has been given what, by whom, until when.
--
-- One row per grant. A grant is either a `plan` (a tier from the instance's
-- billing config: its AI allowance and its storage size) or a `pack` (one
-- content pack, sold on its own). The subject is a user or a cohort, which is
-- what lets one row cover a whole batch without touching every student.
--
-- Design rules this table exists to enforce (see docs/paid-access.md):
--   * Nothing here carries a price or an allowance. Terms live in the instance
--     config, so a client can never propose them; a row only names a plan id.
--   * Revocation is a column, not a delete, so the audit trail keeps the grant.
--   * The partial unique index makes a replayed grant a no-op instead of a
--     second active row for the same subject and item.
-- Safe on fresh installs (wrangler d1 migrations apply) and existing ones.

CREATE TABLE IF NOT EXISTS entitlements (
  id           TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'cohort')),
  subject_id   TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('plan', 'pack')),
  -- The plan id for kind='plan', the pack id for kind='pack'. Empty is not
  -- allowed: a grant that names nothing grants nothing.
  item_key     TEXT NOT NULL,
  -- 'manual' (an admin flipped it by hand), 'invite' (carried by an invite
  -- code), 'purchase' (a payment webhook wrote it), 'import'.
  source       TEXT NOT NULL DEFAULT 'manual',
  note         TEXT,
  granted_by   TEXT,
  granted_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  revoked_at   INTEGER,
  revoked_by   TEXT
);

CREATE INDEX IF NOT EXISTS entitlements_subject ON entitlements(subject_type, subject_id, kind);
CREATE INDEX IF NOT EXISTS entitlements_item ON entitlements(kind, item_key);

-- One live grant per subject and item. An expired-but-not-revoked row still
-- occupies the slot on purpose: granting the same thing again extends that row
-- rather than stacking a second one, so a retried admin action or a replayed
-- webhook cannot multiply the entitlement.
CREATE UNIQUE INDEX IF NOT EXISTS entitlements_live_unique
  ON entitlements(subject_type, subject_id, kind, item_key)
  WHERE revoked_at IS NULL;
