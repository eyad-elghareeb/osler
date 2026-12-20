/**
 * Roles, as the client asks about them.
 *
 * The role set itself is the Worker's (`cloudflare/worker/src/roles.ts`); the
 * copy next door is generated, and `npm run audit:roles` fails when the two
 * disagree. This module is the predicates, kept here rather than generated
 * because the client asks a different question of the same list than the
 * Worker does: the Worker gates a route, the client decides whether to draw an
 * admin entrance.
 *
 * Everything that used to compare `role === "admin"` by hand goes through
 * these, so a new role is one edit in the Worker's file plus whatever the UI
 * decides to show it.
 */
import { ADMIN_NAMESPACE_ROLES, ROLES, type Role } from "./roles.generated";

export { ADMIN_NAMESPACE_ROLES, ROLES };
export type { Role };

const ROLE_SET: ReadonlySet<string> = new Set(ROLES);
const ADMIN_NAMESPACE_SET: ReadonlySet<string> = new Set(ADMIN_NAMESPACE_ROLES);

/** True for any role the instance can store. Guards a value that arrived as a
 *  string, e.g. from a query param or a stored session. */
export function isRole(value: unknown): value is Role {
  return typeof value === "string" && ROLE_SET.has(value);
}

/** The full admin, not the content-admin tier. */
export function isAdminRole(role: string | null | undefined): boolean {
  return role === "admin";
}

/** Either tier: reads across the instance. This is who sees the admin panel
 *  entrance and who may open a review queue. */
export function isStaffRole(role: string | null | undefined): boolean {
  return role != null && ADMIN_NAMESPACE_SET.has(role);
}
