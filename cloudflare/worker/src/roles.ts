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

// ---------------------------------------------------------------------------
// Scopes: a grant that is not a role.
//
// `users.role` is a coarse column with a CHECK constraint that accepts
// `student` and `admin` (migrations/0001_schema.sql:48). That constraint has
// been there since the baseline, no migration ever widened it, and SQLite
// cannot drop one - so `content_admin`, a role the Worker, the admin panel and
// the MCP surface all already understand, could never be stored. Verified:
// `UPDATE users SET role='content_admin'` fails with "CHECK constraint failed".
//
// Widening it would mean rebuilding `users`, and ten tables cascade from that
// one (content_objects, progress_documents, sessions, ...): the rebuild deletes
// every content object and every student's progress. So the extra tiers live in
// their own additive table instead, and the effective role is derived from the
// two. Nothing is stored twice, and nothing about the schema's past changes.
// ---------------------------------------------------------------------------

/** The grantable tiers that are not stored in `users.role`. Adding a third is a
 *  line here plus whatever it may do - the derivation and the generated copies
 *  follow. */
export const SCOPES = ["content_admin"] as const;
export type Scope = (typeof SCOPES)[number];

const SCOPE_SET: ReadonlySet<string> = new Set(SCOPES);

/** The roles `users.role` itself stores. Every other role in ROLES is reached
 *  through a scope row, and `npm run audit:roles` fails if the two lists stop
 *  covering ROLES between them. */
export const STORED_ROLES = ["student", "admin"] as const;

export function isScope(value: unknown): value is Scope {
  return typeof value === "string" && SCOPE_SET.has(value);
}

/**
 * The role a user acts as, from the stored column and their scope rows.
 *
 * `admin` wins. A row with both an admin role and a content scope is not a
 * state this code writes - setting a role clears the other half - but it can
 * exist after a hand-run UPDATE, and then the broader grant is the safe reading:
 * an admin already has every power the content scope would give.
 */
export function effectiveRole(role: string | null | undefined, scopes: readonly string[] | null | undefined): Role {
  if (role === "admin") return "admin";
  if (scopes?.includes("content_admin")) return "content_admin";
  return "student";
}

/** Parse the `group_concat(scope)` column the session query adds. */
export function parseScopes(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  return raw.split(",").filter((s) => SCOPE_SET.has(s));
}

/** What a role change has to write, so both write paths agree.
 *
 *  `role` stores only STORED_ROLES; a scope tier is a `user_scopes` row and the
 *  column goes back to `student`. Setting `admin` clears any scope, so a later
 *  demotion cannot silently restore a tier nobody asked for. */
export interface RoleWritePlan {
  storedRole: (typeof STORED_ROLES)[number];
  scope: Scope | null;
}

export function roleWritePlan(role: Role): RoleWritePlan {
  if (role === "admin") return { storedRole: "admin", scope: null };
  if (role === "content_admin") return { storedRole: "student", scope: "content_admin" };
  return { storedRole: "student", scope: null };
}

/** True only for the one failure the scope fallback exists for: the table is
 *  not there yet, because migration 0042 has not run on this instance.
 *
 *  The read that carries the scopes is the session read, so catching every
 *  error would turn a transient D1 failure into "this account has no scopes" -
 *  a content admin silently demoted to student for one request, reported later
 *  as "the admin panel randomly says I am not an admin". A database that is
 *  failing should fail loudly instead of quietly narrowing somebody's rights.
 *
 *  The message shape is D1's: `D1_ERROR: no such table: user_scopes: SQLITE_ERROR`. */
export function isMissingScopeTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /no such table:\s*user_scopes\b/i.test(message);
}
