-- 0011_support_tickets_mine.sql — exact-match partial index for the
-- signed-in user's ticket list (GET /v1/support/tickets):
--   WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC
-- The pre-existing support_tickets_user(user_id, created_at) serves the
-- equality + ordering, but every row still pays a deleted_at filter. At
-- per-user cardinality that filter is trivial — this index just makes the
-- hot list path a single covered lookup so it stays trivial under load.
CREATE INDEX IF NOT EXISTS support_tickets_mine
  ON support_tickets(user_id, created_at DESC)
  WHERE deleted_at IS NULL;
