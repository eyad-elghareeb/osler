-- Keep audit rows when their actor account is deleted, including self-delete.
--
-- REPLAY-SAFE ON PURPOSE, same shape as 0038: D1 replays a file that did not
-- record, so the staging table is created IF NOT EXISTS and the copy is INSERT
-- OR IGNORE. No DROP prologue - after the original is dropped the staging
-- table is the only copy of the audit log.
-- Rehearsed in cloudflare/worker/scripts/rehearse-table-rebuild.py.
CREATE TABLE IF NOT EXISTS admin_audit_without_actor_fk (
  id         TEXT PRIMARY KEY,
  actor_id   TEXT NOT NULL,
  action     TEXT NOT NULL,
  target_id  TEXT,
  detail     TEXT,
  created_at INTEGER NOT NULL,
  prev_hash  TEXT,
  row_hash   TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO admin_audit_without_actor_fk (rowid, id, actor_id, action, target_id, detail, created_at, prev_hash, row_hash)
SELECT rowid, id, actor_id, action, target_id, detail, created_at, prev_hash, row_hash
FROM admin_audit ORDER BY rowid;

DROP TABLE admin_audit;
ALTER TABLE admin_audit_without_actor_fk RENAME TO admin_audit;
CREATE INDEX IF NOT EXISTS admin_audit_actor ON admin_audit(actor_id);
CREATE INDEX IF NOT EXISTS admin_audit_recent ON admin_audit(created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_actor_target ON admin_audit(actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_chain ON admin_audit(created_at DESC) WHERE row_hash != '';

CREATE TABLE IF NOT EXISTS account_deletion_intents (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL UNIQUE,
  requested_at INTEGER NOT NULL,
  actor_id     TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('self', 'admin')),
  state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'attempts_deleted', 'account_deleted', 'done')),
  username     TEXT NOT NULL,
  email        TEXT,
  sync_shard   INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS account_deletion_intents_pending ON account_deletion_intents(state, requested_at)
WHERE state != 'done';
