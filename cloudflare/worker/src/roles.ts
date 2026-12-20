// ---------------------------------------------------------------------------
// The role set, once.
//
// A user's `role` is the only authorization input the Worker reads. Every gate
// comes down to one of three questions: is this the full admin, is this the
// admin namespace (admin or content_admin), or is this somebody else, which
// means a student. Those questions were answered from a literal Set in five
// modules — pack-access, index (twice), admin-users, mcp/auth — and from two
// `!==` comparisons in the desktop crate, which is how the desktop role tool
// came to accept two of the three roles the Worker recognises and refused
// `content_admin` outright.
//
// This module is now the only place the list is written. The five Worker
// modules import from here. The client and the desktop app cannot import a
// Worker module, so they read a generated copy (scripts/gen-roles.mjs), and
// scripts/audit-roles.mjs fails when that copy drifts from this file.
//
// Adding a role is one edit here, plus the cells that say what it may reach:
// the authorization matrix fails when a role has no cells at all
// (src/__tests__/authz-matrix.test.ts).
// ---------------------------------------------------------------------------

/** Every role a `users.role` value may hold, lowest privilege first. The order
 *  is the one the admin UI offers and the one the generated copies keep. */
export const ROLES = ["student", "content_admin", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** The admin namespace: roles that read across the whole instance rather than
 *  only their own content, and the only roles that may mint an authoring MCP
 *  scope. `admin` is inside it, not beside it. */
export const ADMIN_NAMESPACE_ROLES = ["content_admin", "admin"] as const;

const ROLE_SET: ReadonlySet<string> = new Set(ROLES);
const ADMIN_NAMESPACE_SET: ReadonlySet<string> = new Set(ADMIN_NAMESPACE_ROLES);

/** True for any role in `ROLES`. The guard for a role that arrived in a
 *  request body: an unknown word must be refused, not stored. */
export function isRole(value: unknown): value is Role {
  return typeof value === "string" && ROLE_SET.has(value);
}

/** The full admin, not the content-admin tier. */
export function isAdminRole(role: string | null | undefined): boolean {
  return role === "admin";
}

/** Either tier: reads across the instance, and may mint authoring scopes. */
export function isStaffRole(role: string | null | undefined): boolean {
  return role != null && ADMIN_NAMESPACE_SET.has(role);
}

/** The role set as a plain array, for the places that build a Set, a SQL
 *  allowlist or a dropdown out of it. */
export const ROLE_LIST: readonly string[] = ROLES;
