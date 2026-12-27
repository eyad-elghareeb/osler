// Pure query builder for GET /v1/admin/users: attribute filters + sort.
// Dependency-free (no env, no I/O) so it stays unit-testable — the route
// handler in index.ts only parses params and binds the result.

import { isRole } from "./roles";

function escapeLike(value: string): string {
  return String(value).replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/** Raw (unvalidated) list params straight from the URL query string. */
export interface AdminUsersListParams {
  q?: string | null;
  role?: string | null;
  hasPassword?: string | null;
  hasGoogle?: string | null;
  hasEmail?: string | null;
  hasKey?: string | null;
  verified?: string | null;
  sort?: string | null;
  /** Cohort scope from adminCohortScope. Absent or `all` adds no predicate. */
  cohort?: { all: boolean; clause: string; params: string[] } | null;
}

export interface AdminUsersListQuery {
  /** "" when unfiltered, otherwise "WHERE …" (no trailing space). */
  where: string;
  binds: unknown[];
  /** Allowlisted ORDER BY fragment — never interpolated user input. */
  orderBy: string;
}

const SORT_ORDER: Record<string, string> = {
  newest: "created_at DESC",
  oldest: "created_at ASC",
  username: "username COLLATE NOCASE ASC",
  name: "display_name COLLATE NOCASE ASC",
  updated: "updated_at DESC",
};

const GOOGLE_EXISTS =
  "EXISTS (SELECT 1 FROM auth_identities WHERE auth_identities.user_id = users.id AND provider = 'google')";
const GOOGLE_NOT_EXISTS =
  "NOT EXISTS (SELECT 1 FROM auth_identities WHERE auth_identities.user_id = users.id AND provider = 'google')";

const TRI_STATE_FIELDS = ["hasPassword", "hasGoogle", "hasEmail", "hasKey", "verified"] as const;

/** Present-but-invalid list params, named for the 400: absent keeps
 *  the unfiltered/newest default, but role=superadmin, hasPassword=yes
 *  or sort=garbage used to drop their constraint and list everybody
 *  answering ok — a triage list silently wider than asked. The
 *  builder below stays total (it only ever receives validated
 *  params from the route); this is the refusal half. */
export function validateAdminUsersListParams(params: AdminUsersListParams): string | null {
  // Absent is everybody; q= used to drop the search and list them.
  if (params.q != null && !params.q.trim()) return "q must name a search or be omitted";
  if (params.role != null && !isRole(params.role.trim())) {
    return "role must be student, content_admin or admin";
  }
  for (const field of TRI_STATE_FIELDS) {
    const value = params[field];
    if (value != null && value !== "1" && value !== "0") return `${field} must be 1 or 0`;
  }
  if (params.sort != null && !Object.hasOwn(SORT_ORDER, params.sort.trim())) {
    return "sort must be newest, oldest, username, name or updated";
  }
  return null;
}

export function buildAdminUsersListQuery(params: AdminUsersListParams): AdminUsersListQuery {
  const conds: string[] = [];
  const binds: unknown[] = [];

  const q = (params.q ?? "").trim();
  if (q) {
    const like = `%${escapeLike(q)}%`;
    conds.push("(username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')");
    binds.push(like, like, like);
  }

  // Cohort narrows only when asked: with no scope (or an all-cohorts one) the
  // builder returns exactly the query it returned before cohorts reached the
  // list, which is what keeps the parameter from changing a default.
  const cohort = params.cohort;
  if (cohort && !cohort.all && cohort.clause) {
    conds.push(cohort.clause.replace(/^ AND /, ""));
    binds.push(...cohort.params);
  }

  const role = (params.role ?? "").trim();
  if (isRole(role)) {
    // The effective role, not the column: `content_admin` lives in user_scopes
    // and `users.role` only ever holds student or admin. Filtering on the column
    // would return nobody for content_admin and list content admins as students.
    if (role === "content_admin") {
      conds.push("EXISTS (SELECT 1 FROM user_scopes us WHERE us.user_id = users.id AND us.scope = 'content_admin')");
    } else if (role === "admin") {
      conds.push("role = 'admin'");
    } else {
      conds.push("role != 'admin' AND NOT EXISTS (SELECT 1 FROM user_scopes us WHERE us.user_id = users.id AND us.scope = 'content_admin')");
    }
  }

  if (params.hasPassword === "1") conds.push("has_password = 1");
  else if (params.hasPassword === "0") conds.push("(has_password = 0 OR has_password IS NULL)");

  if (params.hasGoogle === "1") conds.push(GOOGLE_EXISTS);
  else if (params.hasGoogle === "0") conds.push(GOOGLE_NOT_EXISTS);

  if (params.hasEmail === "1") conds.push("(email IS NOT NULL AND email != '')");
  else if (params.hasEmail === "0") conds.push("(email IS NULL OR email = '')");

  if (params.hasKey === "1") conds.push("gemini_api_key IS NOT NULL");
  else if (params.hasKey === "0") conds.push("gemini_api_key IS NULL");

  if (params.verified === "1") conds.push("(email_verified_at IS NOT NULL AND email_verified_at > 0)");
  else if (params.verified === "0") conds.push("(email_verified_at IS NULL OR email_verified_at = 0)");

  const sort = (params.sort ?? "newest").trim();
  return {
    where: conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "",
    binds,
    // Object.hasOwn blocks inherited keys like `constructor` from reaching
    // the ORDER BY clause — a crafted sort param would otherwise 500 the list.
    orderBy: Object.hasOwn(SORT_ORDER, sort) ? SORT_ORDER[sort as keyof typeof SORT_ORDER] : SORT_ORDER.newest,
  };
}
