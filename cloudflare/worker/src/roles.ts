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

/** The WHERE guard that makes a user edit land on the account it read,
 *  so both write paths (panel PATCH, MCP update_user) agree. Both doors
 *  fill every absent field from the row they read, so a bare
 *  `WHERE id = ?` let a stale edit overwrite one that landed in
 *  between: a name-only edit racing a demotion re-promoted the account
 *  and re-synced its staff grant. The snapshot fields (not updated_at
 *  alone) are the guard, so a race inside the same millisecond is
 *  still caught; IS keeps NULL name/cohort comparable. The scope-row
 *  term is what catches a content_admin demotion, which moves neither
 *  the stored role nor necessarily updated_at — but it is only added
 *  when the read actually carried `_scopes`, because on a pre-0042
 *  instance the table does not exist and naming it would break edits
 *  that work today. Zero rows changed means the account moved: the
 *  caller refuses and writes nothing else. */
export function userSnapshotGuard(user: {
  role?: unknown;
  display_name?: unknown;
  cohort_id?: unknown;
  updated_at?: unknown;
  _scopes?: unknown;
}): { clause: string; binds: unknown[] } {
  const binds: unknown[] = [
    user.role ?? null,
    user.display_name ?? null,
    user.cohort_id ?? null,
    user.updated_at ?? null,
  ];
  let clause = "role IS ? AND display_name IS ? AND cohort_id IS ? AND updated_at IS ?";
  if ("_scopes" in user) {
    clause += " AND EXISTS (SELECT 1 FROM user_scopes WHERE user_id = users.id AND scope = 'content_admin') = ?";
    binds.push(parseScopes(user._scopes).includes("content_admin") ? 1 : 0);
  }
  return { clause, binds };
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
