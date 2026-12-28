-- 0075_users_admin_role_index.sql — the legacy-admin branch of the
-- admin-push audience (src/admin-push.ts) reads users by role.
-- users.role had no index, so that branch scanned every account on
-- every admin event (including every credential sign-in). A partial
-- index holds only the handful of legacy admins: the audience query
-- becomes staff-sized end to end, and student writes pay nothing for
-- it (their rows never enter the index).
CREATE INDEX IF NOT EXISTS idx_users_admin_role ON users(id) WHERE role = 'admin';
