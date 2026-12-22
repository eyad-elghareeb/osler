/**
 * The identities the scope seam recognises beyond session/guest/media.
 *
 * Shape B (docs/cohort-native-schema/decisions.md): the seam is taught the
 * MCP API token, the realtime ticket and the support access token HERE, in
 * one classifier, instead of exempting their paths and letting each route
 * derive a cohort itself. A valid credential resolves to the same account /
 * guest identity a session or guest credential resolves to, so
 * `resolveCohortContext` decides the batch from memberships and grants in
 * exactly one place and `env.COHORT` is always the reader's batch — which is
 * what keeps `authoringCohort` (mcp/tools.ts) meaningful.
 *
 * THREE RULES
 *
 * 1. **A credential is only an identity on its own door.** An MCP token is an
 *    account at `/v1/mcp` (and its upload route) and nothing anywhere else; a
 *    realtime ticket is an account at the WebSocket upgrade and nothing
 *    anywhere else; a support token is a guest on the support reads and
 *    nothing anywhere else. Classifying any of them globally would widen a
 *    narrow credential into a general session, so the table below binds
 *    credential to path, centrally.
 *
 * 2. **An absent or invalid credential is the route's refusal, not the
 *    seam's.** `route-owned` means: no identity was established, bind no
 *    scope, and let the route answer with the refusal shape its clients
 *    already parse — MCP's 405 / 401-with-`WWW-Authenticate` (OAuth
 *    discovery depends on that header), realtime's 401, support's 404 (a
 *    thread that is not yours and a thread that does not exist must read the
 *    same) and its empty guest list. This is not the shape-A exemption: a
 *    credential that DOES verify is always scoped here, before the route,
 *    and a valid credential whose account covers no batch is refused here
 *    too. Only callers who get nothing reach the route unscoped, and the
 *    route gives them nothing.
 *
 * 3. **The OAuth endpoints are exempt, explicitly.** They live in
 *    `PUBLIC_API` (request-scope.ts), not in this table: the token endpoint
 *    mints an identity and has none of its own (the code + PKCE verifier is
 *    the credential), registration and the authorize redirect are anonymous
 *    by design, and authorize-POST checks the web session itself. None of
 *    them reads or writes cohort-scoped state, so there is no scope to bind.
 */

import type { Env } from "./env";
import { sha256, timingSafeEqual } from "./core";
import { verifyApiToken } from "./mcp/auth";
import { verifyRealtimeTicket } from "./realtime-hub";
import { SHARED_COHORT, isCohortSlug, pathWithoutCohort } from "./cohort-context";

export type SeamIdentity =
  /** An account credential: scope resolves from memberships/grants, exactly
   *  as a session's does. `sessionId` is set only for the realtime ticket,
   *  whose session row carries the active batch. */
  | { kind: "account"; userId: string; sessionId: string | null; via: "mcp-token" | "realtime-ticket" }
  /** A support credential: a guest scoped to the thread's batch (or to the
   *  shared instance cohort when the thread names none — see below). */
  | { kind: "guest"; cohortId: string; via: "support-token" | "support-filing" }
  /** No identity established on a route that owns its refusal shape. */
  | { kind: "route-owned" };

/**
 * Classify a request the session/guest/media reader left anonymous.
 *
 * Returns null when the path carries no seam identity at all — the caller
 * then refuses `no_identity` as before. A thrown read propagates: a database
 * failure while verifying a credential is a failure (503 upstream), never a
 * demotion to anonymous or to the route's refusal.
 */
export async function classifySeamIdentity(args: {
  request: Request;
  env: Env;
  url: URL;
}): Promise<SeamIdentity | null> {
  const { request, env, url } = args;
  const path = pathWithoutCohort(url.pathname);

  // MCP: the API token is the account. Upload staging shares the credential
  // and the door, so it shares the classification.
  if (path === "/v1/mcp" || path === "/v1/mcp/upload" || path.startsWith("/v1/mcp/upload/")) {
    const auth = await verifyApiToken(env, request);
    if (!auth) return { kind: "route-owned" };
    return { kind: "account", userId: auth.userId, sessionId: null, via: "mcp-token" };
  }

  // Realtime upgrade: the ticket plus the live session row behind it. The
  // route re-checks both (it owns the socket), but the identity the scope
  // needs is decided here, once. A forged ticket or a revoked session is
  // the route's 401, unchanged.
  if (request.method === "GET" && path === "/v1/realtime") {
    const verified = await verifyRealtimeTicket(env, url.searchParams.get("ticket") ?? "");
    if (!verified) return { kind: "route-owned" };
    const row = await env.DB.prepare(
      "SELECT user_id FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?",
    ).bind(verified.sessionId, Date.now()).first<{ user_id: string }>();
    if (!row || row.user_id !== verified.userId) return { kind: "route-owned" };
    return { kind: "account", userId: verified.userId, sessionId: verified.sessionId, via: "realtime-ticket" };
  }

  // Support: the access token is a guest scoped to its thread's batch.
  const threadMatch = /^\/v1\/support\/threads\/([^/]+)$/.exec(path);
  if (request.method === "GET" && threadMatch) {
    const token = request.headers.get("x-support-token") ?? "";
    const cohortId = token ? await supportThreadCohortForToken(env, safeDecode(threadMatch[1]), token) : null;
    if (!cohortId) return { kind: "route-owned" };
    return { kind: "guest", cohortId, via: "support-token" };
  }
  // The guest list / receipt-status reads carry their tokens in the body.
  // One verified token establishes the guest; the route still verifies every
  // token it answers for, so scoping to the first verified thread's batch
  // grants nothing the tokens themselves do not.
  if (
    request.method === "POST" &&
    (path === "/v1/support/threads" || path === "/v1/support/tickets/status")
  ) {
    const cohortId = await supportBodyTokenCohort(env, request, path);
    if (!cohortId) return { kind: "route-owned" };
    return { kind: "guest", cohortId, via: "support-token" };
  }
  if (request.method === "GET" && path === "/v1/support/threads") {
    // Anonymous list: the route answers an empty page. A session or guest
    // credential never reaches the classifier, so this is only the caller
    // with nothing.
    return { kind: "route-owned" };
  }
  if (request.method === "POST" && path === "/v1/support/tickets") {
    // Filing is pre-auth by design — a locked-out student on an instance
    // with guests closed still has to be able to report. A follow-up that
    // proves the thread token scopes to that thread's batch; a fresh report
    // is instance-level, so it scopes to `shared`, which reads no batch's
    // content. A session or guest credential scopes normally and never
    // reaches here.
    const cohortId = await supportFollowUpCohort(env, request);
    return { kind: "guest", cohortId: cohortId ?? SHARED_COHORT, via: "support-filing" };
  }

  return null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function plausibleSupportToken(token: unknown): token is string {
  return typeof token === "string" && token.length >= 16 && token.length <= 512;
}

/** The batch a support thread belongs to, or null when the token does not
 *  verify for it. The route re-verifies before answering; this read decides
 *  only the scope. */
async function supportThreadCohortForToken(env: Env, threadId: string, token: string): Promise<string | null> {
  if (!threadId || threadId.length > 64 || !plausibleSupportToken(token)) return null;
  const row = await env.DB.prepare("SELECT * FROM support_threads WHERE id = ?")
    .bind(threadId)
    .first<Record<string, unknown>>();
  if (!row || row.deleted_at != null) return null;
  if (typeof row.access_token_hash !== "string" || !row.access_token_hash) return null;
  if (!timingSafeEqual(await sha256(token), row.access_token_hash)) return null;
  return supportRowCohort(env, row);
}

/**
 * Which batch a support row acts in.
 *
 * The thread's own `cohort_id` when the schema carries it (the fresh chain
 * does; filing stores the resolved scope there), else the owner's live
 * membership, else the owner's legacy `users.cohort_id`. A guest-filed
 * thread from before the column existed names no batch at all: it scopes to
 * `shared`, the instance cohort, which can read no batch's content — the
 * token remains the whole grant, exactly as it was before the seam.
 */
async function supportRowCohort(env: Env, row: Record<string, unknown>): Promise<string> {
  if (isCohortSlug(row.cohort_id)) return row.cohort_id;
  const userId = typeof row.user_id === "string" && row.user_id ? row.user_id : null;
  if (userId) {
    const membership = await firstOrMissingTable<{ cohort_id: string }>(
      env,
      "SELECT cohort_id FROM user_cohorts WHERE user_id = ? AND left_at IS NULL ORDER BY is_primary DESC LIMIT 1",
      userId,
    );
    if (isCohortSlug(membership?.cohort_id)) return membership.cohort_id;
    const user = await firstOrMissingTable<{ cohort_id: string | null }>(
      env,
      "SELECT cohort_id FROM users WHERE id = ?",
      userId,
    );
    if (isCohortSlug(user?.cohort_id)) return user.cohort_id;
  }
  return SHARED_COHORT;
}

/** A read against a table/column an older chain has not applied yet reads as
 *  "not there"; any other failure propagates as the failure it is. */
async function firstOrMissingTable<T>(env: Env, sql: string, bind: string): Promise<T | null> {
  try {
    return await env.DB.prepare(sql).bind(bind).first<T>();
  } catch (error) {
    if (/no such (table|column)/i.test(String(error))) return null;
    throw error;
  }
}

/** The body-token reads: `{ accessTokens: { [id]: token } }`. The body is
 *  cloned, never consumed — the route reads its own copy. Checks are capped
 *  so the seam's cost stays bounded whatever the body claims; the route's
 *  own verification is the authority for what it answers. */
async function supportBodyTokenCohort(env: Env, request: Request, path: string): Promise<string | null> {
  let body: { accessTokens?: unknown } | null = null;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }
  const accessTokens =
    body?.accessTokens && typeof body.accessTokens === "object"
      ? (body.accessTokens as Record<string, unknown>)
      : {};
  const entries = Object.entries(accessTokens).slice(0, 50);
  for (const [id, token] of entries) {
    if (!plausibleSupportToken(token) || id.length > 64) continue;
    if (path === "/v1/support/threads") {
      const cohortId = await supportThreadCohortForToken(env, id, token);
      if (cohortId) return cohortId;
    } else {
      // Receipt status names tickets, not threads; the ticket row carries
      // the same token hash and its thread id.
      const row = await env.DB.prepare("SELECT * FROM support_tickets WHERE id = ?")
        .bind(id)
        .first<Record<string, unknown>>();
      if (!row || row.deleted_at != null) continue;
      if (typeof row.access_token_hash !== "string" || !row.access_token_hash) continue;
      if (!timingSafeEqual(await sha256(token), row.access_token_hash)) continue;
      if (typeof row.thread_id === "string" && row.thread_id) {
        const thread = await env.DB.prepare("SELECT * FROM support_threads WHERE id = ?")
          .bind(row.thread_id)
          .first<Record<string, unknown>>();
        if (thread) return supportRowCohort(env, thread);
      }
      return supportRowCohort(env, row);
    }
  }
  return null;
}

/** A guest follow-up names its thread in `context.threadId` and proves it
 *  with `threadAccessToken`; that thread's batch is the filing's scope. */
async function supportFollowUpCohort(env: Env, request: Request): Promise<string | null> {
  let body: { context?: { threadId?: unknown }; threadAccessToken?: unknown } | null = null;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }
  const threadId = body?.context?.threadId;
  const token = body?.threadAccessToken;
  if (typeof threadId !== "string" || !plausibleSupportToken(token)) return null;
  return supportThreadCohortForToken(env, threadId, token);
}
