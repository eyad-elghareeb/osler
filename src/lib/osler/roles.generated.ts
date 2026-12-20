// GENERATED FILE — do not edit by hand.
//
// Source of truth: cloudflare/worker/src/roles.ts, the Worker's own role set.
// Regenerate with `npm run gen:roles`; `npm run audit:roles` fails when this
// file and the Worker's list disagree.
//
// Data only. The predicates that read it live in ./roles.ts, because the
// client asks a different question of the same list than the Worker does.

/** Every role a user may hold, lowest privilege first. */
export const ROLES = ["student", "content_admin", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** The admin namespace: roles that read across the whole instance. */
export const ADMIN_NAMESPACE_ROLES = ["content_admin", "admin"] as const;
