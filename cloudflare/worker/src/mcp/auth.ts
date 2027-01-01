/**
 * MCP API-token authentication.
 *
 * Tokens are opaque `osler_mcp_<32 random bytes>` strings. Only the SHA-256
 * hash is stored; the plaintext is returned exactly once at mint time.
 * Authoring scopes ("admin" / "content_admin") are valid while the owning user
 * still exists with an admin-namespace role. The self-service "student" scope
 * is valid for ANY cloud-account holder and can only ever touch that user's
 * own data, so the admin-role gate deliberately does not apply to it.
 */

import { effectiveRole, isStaffRole, parseScopes } from "../roles";
import { loadActorScope } from "../staff-scope";
import { bindingFromRow, intersectPairsWithBinding, UNBOUND, type TokenBinding } from "./token-binding";

export const TOKEN_PREFIX = "osler_mcp_";

/** Roles allowed to mint authoring scopes against /v1/mcp: the admin namespace,
 *  declared in `roles.ts`. */

/** What a token is allowed to do, resolved at verify time.
 *  - `admin` / `content_admin` — the content-authoring tiers; only mintable by
 *    users with an admin-namespace role.
 *  - `student` — self-service read/organize scope (tracker + notes + capped
 *    reads of published content and attempts). Grants nothing outside the
 *    token owner's own data. */
export type TokenScope = "admin" | "content_admin" | "student";

/** Structural subset of the worker Env that the MCP module touches. */
export interface McpEnv {
  DB: D1Database;
  /** The cohort the calling request resolved to. Bound by the scope seam
   *  (request-scope.ts) from the token owner's memberships/grants before the
   *  MCP server sees the env, so an MCP write lands in that batch's tree and
   *  registry rows. Absent only where no scope was bound (tests that build
   *  an env by hand), which reads as the default cohort. */
  COHORT?: string;
  SEMESTER?: string | null;
  /** False when the seam could only fall back to a home/shared
   *  workspace for global/legacy staff (nobody selected a batch).
   *  Authoring tools refuse on it; absent in hand-built test envs. */
  WORKSPACE_EXPLICIT?: boolean;
  /** True when the workspace was named in the URL: lists/by-id reads
   *  confine to that batch even for a super admin. Pathless is the
   *  separate instance/global read door. */
  WORKSPACE_NAMED?: boolean;
  WORKSPACE_SEMESTER_NAMED?: boolean;
  WORKSPACE_SEMESTER?: string | null;
  COHORT_DEFAULT?: string;
  /** Dedicated exams database — optional: every exams MCP tool answers
   *  exams_not_configured when the binding is absent (mirrors the HTTP
   *  routes' strict dedicated-DB contract). */
  EXAMS_DB?: D1Database;
  CONTENT?: R2Bucket;
  /** Managed-only mode: the content tree is owned elsewhere and direct R2
   *  writes are refused. Read by the admin tools that would otherwise write
   *  straight to the bucket (batch undo), mirroring the HTTP routes. */
  CONTENT_ONLY_MANAGED?: string | boolean;
  /** Realtime poke hub (realtime-hub.ts). Optional: an instance without the
   *  binding still resolves every tool — the ticket update just skips the
   *  live "you have a reply" poke and the student app polls as before. */
  USER_SYNC_HUB?: { getByName(userId: string): { notifySupport(origin: string, threadId: string): Promise<void> } };
}

export interface ApiTokenRow {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  scopes: string;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
}

export interface TokenAuthResult {
  tokenId: string;
  userId: string;
  username: string;
  displayName: string;
  role: string;
  /** The account's cohort: its live membership, falling back to the legacy
   *  `users.cohort_id` column only where no membership exists. A student
   *  token reads the packs of the cohort the account belongs to, exactly as
   *  the HTTP content gate does, and an authoring token is checked against
   *  the same batch the seam scoped the request to. */
  cohortId: string | null;
  /** The user's sync shard — feeds the student sync host so MCP reads/writes
   *  land in the same shard the app pushes to (no extra user lookup). */
  syncShard: number | null;
  scope: TokenScope;
  /** Batches the holder may act in; null = global (legacy/instance). */
  actorBatches: string[] | null;
  /** Batches where the holder is publish-tier (batch_admin/instance). */
  publishBatches: string[] | null;
  /** (batch, semester) publish/author slices; null = global. */
  publishPairs: import("../staff-scope").ScopePair[] | null;
  authorPairs: import("../staff-scope").ScopePair[] | null;
  isInstance: boolean;
  /** Legacy global content_admin: authorPairs is null (every batch),
   *  publishPairs stays [] (no publish tier anywhere). */
  isGlobalAuthor: boolean;
  /** Cohort/semester/permissions binding minted onto this token
   *  (migration 0077). UNBOUND for legacy tokens. */
  binding: TokenBinding;
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function sha256B64Url(value: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** Generates a new token. Returns the plaintext once plus storage fields. */
export async function generateApiToken(): Promise<{ token: string; prefix: string; tokenHash: string }> {
  const raw = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const token = TOKEN_PREFIX + raw;
  return { token, prefix: token.slice(0, TOKEN_PREFIX.length + 6), tokenHash: await sha256B64Url(token) };
}

/** A credential mint refused because the account is being deleted. */
export class AccountDeletionRefused extends Error {
  readonly code = "account_deleting" as const;
  constructor() { super("This account is being deleted"); this.name = "AccountDeletionRefused"; }
}
export const deletionIntentTableMissing = (e: unknown) =>
  /no such table: account_deletion_intents/i.test(String((e as any)?.message ?? e));
export const deletionGuardSql = (expr: string) =>
  ` AND NOT EXISTS (SELECT 1 FROM account_deletion_intents d WHERE d.user_id = ${expr})`;
/** Atomic guarded insert; false = refused by a deletion intent. Falls back
 *  unguarded only when the intents table does not exist yet (pre-0022). */
export async function insertUnlessDeleting(
  run: (guard: boolean) => Promise<{ meta?: { changes?: number } }>,
): Promise<boolean> {
  let r;
  try { r = await run(true); }
  catch (e) { if (!deletionIntentTableMissing(e)) throw e; r = await run(false); }
  return Number(r.meta?.changes ?? 0) > 0;
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() || null : null;
}

/** Verifies a request's bearer API token and resolves its owning user. */
export async function verifyApiToken(env: McpEnv, request: Request): Promise<TokenAuthResult | null> {
  const raw = bearerToken(request);
  if (!raw || !raw.startsWith(TOKEN_PREFIX)) return null;
  const tokenHash = await sha256B64Url(raw);
  const lookup = (withMembership: boolean, withDeletionGuard = true, withBinding = true) =>
    env.DB.prepare(
      "SELECT t.id AS token_id, t.scopes, t.expires_at, t.revoked_at, u.id, u.username, u.display_name, u.role, u.cohort_id, u.sync_shard," +
        (withBinding ? " t.cohort_id AS token_cohort_id, t.semester_id AS token_semester_id, t.permissions AS token_permissions," : "") +
        " (SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes" +
        (withMembership
          ? ", (SELECT cohort_id FROM user_cohorts WHERE user_id = u.id AND left_at IS NULL ORDER BY is_primary DESC LIMIT 1) AS membership_cohort_id"
          : "") +
        " FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?" +
        (withDeletionGuard ? " AND NOT EXISTS (SELECT 1 FROM account_deletion_intents d WHERE d.user_id = u.id)" : ""),
    )
      .bind(tokenHash)
      .first<any>();
  let row: any;
  try {
    row = await lookup(true);
  } catch (error) {
    // Pre-0077 database: no binding columns yet — every token there is
    // unbound by construction, so retry without them.
    if (/(no such column: t\.|has no column named )(cohort_id|semester_id|permissions)/i.test(String(error))) {
      try { row = await lookup(true, true, false); }
      catch (error2) {
        if (!/no such (table|column)/i.test(String(error2))) throw error2;
        row = await lookup(false, false, false);
      }
    } else {
    // A database that has not applied the cohort chain has no user_cohorts;
    // the legacy column is then the only cohort there is. Any other failure
    // propagates — a broken read must not demote a token to invalid.
    if (!/no such (table|column)/i.test(String(error))) throw error;
    // Drop only the piece that is missing: a missing deletion table must
    // not cost the membership cohort (legacy column may be a stale batch).
    if (/no such table: account_deletion_intents/i.test(String(error))) {
      try {
        row = await lookup(true, false, false);
      } catch (error2) {
        if (!/no such (table|column)/i.test(String(error2))) throw error2;
        row = await lookup(false, false, false);
      }
    } else {
      try {
        row = await lookup(false, true, false);
      } catch (error2) {
        if (!/no such table: account_deletion_intents/i.test(String(error2))) throw error2;
        row = await lookup(false, false, false);
      }
    }
    }
  }
  if (!row) return null;
  const t = nowMs();
  if (row.revoked_at != null || (row.expires_at != null && row.expires_at < t)) return null;
  // The token's owner acts with their effective role, scope rows included, so a
  // revoked scope takes effect on the next call rather than at the next sign-in.
  const role = effectiveRole(row.role, parseScopes(row._scopes));
  // A "student" token is self-service: any cloud-account holder may mint one
  // on themselves, and it can only ever read/organize their OWN data — so the
  // admin-role gate below deliberately does not apply to this scope.
  const actor = await loadActorScope(env.DB, row.id, role).catch(() => null);
  const actorBatches = actor && !actor.scope.global ? actor.batches : null;
  const publishBatches = actor ? (actor.isInstance ? null : actor.batches.filter((c) => actor.canPublish(c))) : null;
  const publishPairs = actor ? (actor.isInstance ? null : actor.publishPairs) : null;
  // A legacy global author has NO pairs (no pair spells every batch);
  // spelling that as [] read as "author nowhere" and hid their own
  // packs. Null is the global spelling, with isGlobalAuthor saying
  // which global tier it is (publishPairs [] keeps publish closed).
  const authorPairs = actor ? (actor.isInstance || actor.isGlobalAuthor ? null : actor.authorPairs) : null;
  const isGlobalAuthor = !!actor?.isGlobalAuthor;
  // Token binding (0077): intersect, never widen. A bound token loses
  // instance/global reach and every pair outside its cohort/semester,
  // even when its owner is a super admin — that is the point of
  // handing an agent a batch-scoped credential.
  const binding = bindingFromRow({ cohort_id: row.token_cohort_id, semester_id: row.token_semester_id, permissions: row.token_permissions });
  const bound = binding.cohortId !== null;
  // A batch-wide pair narrows to the bound semester, never survives
  // as null: null reads as every semester in the pair predicates.
  const inBinding = (pairs: { cohortId: string; semesterId: string | null }[]) =>
    intersectPairsWithBinding(pairs, binding);
  const effActorBatches = bound ? (actorBatches === null ? [binding.cohortId!] : actorBatches.filter((c) => c === binding.cohortId)) : actorBatches;
  const effPublishBatches = bound && binding.semesterId ? [] : bound ? (publishBatches === null ? [binding.cohortId!] : publishBatches.filter((c) => c === binding.cohortId)) : publishBatches;
  const effPublishPairs = bound ? (publishPairs === null ? [{ cohortId: binding.cohortId!, semesterId: binding.semesterId }] : inBinding(publishPairs)) : publishPairs;
  const effAuthorPairs = bound ? (authorPairs === null ? [{ cohortId: binding.cohortId!, semesterId: binding.semesterId }] : inBinding(authorPairs)) : authorPairs;
  const effIsInstance = bound ? false : !!actor?.isInstance;
  const effGlobalAuthor = bound ? false : isGlobalAuthor;
  if (row.scopes === "student") {
    return { tokenId: row.token_id, userId: row.id, username: row.username, displayName: row.display_name, role, cohortId: binding.cohortId ?? row.membership_cohort_id ?? row.cohort_id ?? null, syncShard: row.sync_shard ?? null, scope: "student", actorBatches: effActorBatches, publishBatches: effPublishBatches, publishPairs: effPublishPairs, authorPairs: effAuthorPairs, isInstance: effIsInstance, isGlobalAuthor: effGlobalAuthor, binding };
  }
  // Authoring needs staff power NOW: legacy tier or a live cohort grant.
  // A batch_admin's token is content_admin scope confined to their batch;
  // only a global instance admin holds the admin scope.
  if (!actor?.isStaff) return null;
  const scope: "admin" | "content_admin" =
    effIsInstance && (row.scopes === "admin" || row.scopes === "full_admin") ? "admin" : "content_admin";
  return { tokenId: row.token_id, userId: row.id, username: row.username, displayName: row.display_name, role, cohortId: binding.cohortId ?? row.membership_cohort_id ?? row.cohort_id ?? null, syncShard: row.sync_shard ?? null, scope, actorBatches: effActorBatches, publishBatches: effPublishBatches, publishPairs: effPublishPairs, authorPairs: effAuthorPairs, isInstance: effIsInstance, isGlobalAuthor: effGlobalAuthor, binding };
}

const nowMs = () => Date.now();

/**
 * Best-effort "last used" usage stamp. Never rejects (a broken update must
 * never fail the RPC response) and never throws synchronously.
 *
 * Returns the underlying promise instead of firing-and-forgetting it: on
 * Cloudflare Workers, a promise that is neither awaited nor registered with
 * `ExecutionContext.waitUntil()` can be cancelled by the runtime once the
 * response has been returned to the client, which would silently drop this
 * write under load. Callers should pass the returned promise to
 * `ctx.waitUntil()` (see `McpHost.waitUntil` in `mcp/index.ts`); if no such
 * hook is available (e.g. tests), the promise is still safe to ignore since
 * it can never throw.
 */
export function touchToken(env: McpEnv, tokenId: string): Promise<void> {
  return env.DB.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
    .bind(nowMs(), tokenId)
    .run()
    .then(() => undefined)
    .catch(() => undefined);
}

/**
 * Revoke every api token an account holds.
 *
 * An api token is a credential in its own right — student scope for a
 * student, authoring scope for staff, up to years of life — and a stolen
 * session can mint one. Recovery that revoked only browser sessions left
 * that token answering for the "recovered" account indefinitely.
 *
 * Callers run this BEFORE the password/email write it accompanies: if that
 * write then fails, the tokens stay dead and the user re-mints — the safe
 * direction. A database with no api_tokens table holds no tokens to
 * revoke (none could verify against it either), so that one failure is
 * answered as zero instead of breaking recovery on an unmigrated instance.
 */
export async function revokeApiTokens(db: D1Database, userId: string, at: number): Promise<D1Result | null> {
  try {
    return await db
      .prepare("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .bind(at, userId)
      .run();
  } catch (error) {
    if (/no such table: api_tokens/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}

/**
 * Delete the pending artifacts that mint fresh credentials: an unexchanged
 * MCP OAuth code (exchanges for a new api token), a Google handoff ticket
 * (mints a session), an outstanding login/address code, and any other
 * password-reset link. Best-effort per table: a database that has not
 * taken a table's migration yet must not fail the recovery itself, and
 * each artifact is short-lived on its own.
 */
export async function revokePendingCredentials(db: D1Database, userId: string): Promise<void> {
  for (const table of ["mcp_oauth_codes", "auth_handoffs", "login_codes", "password_reset_tokens"]) {
    await db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(userId).run().catch(() => undefined);
  }
}
