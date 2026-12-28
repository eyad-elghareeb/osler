-- Admin push notifications: which instance events reach a staff
-- member's own devices (new ticket, ticket reply, registration,
-- login, semester access request). The internal alternative to the
-- webhook dispatcher, which stays deferred and unwired.
--
-- One row per staff member who changed a toggle; no row means the
-- defaults in src/admin-push.ts (ticket/reply/registration/access
-- request on, login off). The column defaults spell the same values
-- so a row seeded by hand agrees with a row the settings UI writes.
-- The Worker also self-heals this table (ensureAdminPushSchema) for a
-- database that has not applied this migration yet.
CREATE TABLE IF NOT EXISTS admin_push_preferences (
  user_id TEXT PRIMARY KEY,
  ticket_created INTEGER NOT NULL DEFAULT 1,
  ticket_reply INTEGER NOT NULL DEFAULT 1,
  user_registered INTEGER NOT NULL DEFAULT 1,
  user_login INTEGER NOT NULL DEFAULT 0,
  semester_request INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
