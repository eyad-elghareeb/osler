/**
 * The identities the scope seam recognises beyond session/guest/media.
 *
 * Shape B (docs/cohort-native-schema/decisions.md): the seam is taught the
 * MCP API token, the realtime ticket, the exam-asset ticket, the support
 * access token and the instance endpoints' admin API token HERE, in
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
 *    credential to path, centrally. The exam-asset ticket is an account at
 *    the asset door only, for the same reason: its handler reads
 *    `env.CONTENT` with keys taken from the database, so exempting the path
 *    raw would hand it an unscoped bucket.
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
 *    `POST /v1/access/request` sits beside them on the same terms: pre-auth
 *    by design, and safe only while its handler keeps the Turnstile check,
 *    the per-IP rate limit and the uniform duplicate answer.
 *
 * 4. **Classification is not free work for anonymous callers.** The support
 *    doors charge a per-IP bucket before a body is read or D1 is touched —
 *    the route's own limits run after the seam, so without this the seam
 *    would verify body tokens at whatever rate it was asked to. Body reads
 *    are byte-capped clones, and the entry/token caps are the shared ones
 *    in support-token-caps.ts, so the route can never honour a credential
 *    the seam did not check.
 */

import type { Env } from "./env";
import { sha256, timingSafeEqual } from "./core";
import { verifyApiToken } from "./mcp/auth";
import { verifyRealtimeTicket } from "./realtime-hub";
import { verifyExamAssetTicket } from "./exam-asset-ticket";
import { clientIp, readJsonBody } from "./http";
import { rateLimit } from "./rate-limit";
import {
  SUPPORT_BODY_MAX_BYTES,
  SUPPORT_FILING_BODY_MAX_BYTES,
  SUPPORT_ID_MAX_LENGTH,
  plausibleSupportToken,
  supportBodyTokenEntries,
} from "./support-token-caps";
import { SHARED_COHORT, isCohortSlug, pathWithoutCohort } from "./cohort-context";

export type SeamIdentity =
  /** An account credential: scope resolves from memberships/grants, exactly
   *  as a session's does. `sessionId` is set only for the realtime ticket,
   *  whose session row carries the active batch. */
  | { kind: "account"; userId: string; sessionId: string | null; via: "mcp-token" | "instance-token" | "realtime-ticket" | "exam-asset-ticket" }
  /** A support credential: a guest scoped to the thread's batch (or to the
   *  shared instance cohort when the thread names none — see below). */
  | { kind: "guest"; cohortId: string; via: "support-token" | "support-filing" }
  /** No identity established on a route that owns its refusal shape. */
  | { kind: "route-owned" }
  /** The per-IP classification budget is spent; refuse before any work. */
  | { kind: "rate-limited" };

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

  // Instance endpoints: the operator desktop app's admin API token is the
  // account at exactly the two routes it may open, and nowhere else in the
  // admin namespace. The route still decides what the token may do there
  // (admin scope only, restore refused); classification only gives the
  // request the batch its account belongs to, so `env.COHORT` is bound the
  // same way it is for a session. A token that does not verify — or a
  // signed-in admin carrying no token — is the route's own gate, unchanged.
  if (path === "/v1/admin/instance/version" || path === "/v1/admin/instance/content-backup") {
    const auth = await verifyApiToken(env, request);
    if (!auth) return { kind: "route-owned" };
    return { kind: "account", userId: auth.userId, sessionId: null, via: "instance-token" };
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

  // Exam assets: the ?t= ticket is the account, exactly as the realtime
  // ticket is at the upgrade. The handler re-verifies it and checks the
  // attempt still exists (it owns the bytes); the identity the scope needs
  // is decided here, so `env.CONTENT` is the student's batch bucket when
  // the handler reads it with database keys. A forged or expired ticket is
  // the route's 401, unchanged. Verification is one HMAC — no D1, no body —
  // so this door needs no classification budget of its own; the handler's
  // per-IP `content` limit still runs before any byte is served.
  const examAssetMatch = /^\/v1\/exams\/([^/]+)\/assets\/(.+)$/.exec(path);
  if (request.method === "GET" && examAssetMatch) {
    if (!env.JWT_SECRET) return { kind: "route-owned" };
    const verified = await verifyExamAssetTicket(env, url.searchParams.get("t") ?? "", examAssetMatch[1]);
    if (!verified) return { kind: "route-owned" };
    return { kind: "account", userId: verified.userId, sessionId: null, via: "exam-asset-ticket" };
  }

  // Support: the access token is a guest scoped to its thread's batch. Every
  // support door that reads a body or D1 charges the classification budget
  // first (rule 4 above); the anonymous list read does neither and is free.
  const supportDoor =
    (request.method === "GET" && /^\/v1\/support\/threads\/[^/]+$/.test(path)) ||
    (request.method === "POST" &&
      (path === "/v1/support/threads" || path === "/v1/support/tickets/status" || path === "/v1/support/tickets"));
  if (supportDoor && !rateLimit(clientIp(request), "seam:ticket")) {
    return { kind: "rate-limited" };
  }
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

/** The batch a support thread belongs to, or null when the token does not
 *  verify for it. The route re-verifies before answering; this read decides
 *  only the scope. */
async function supportThreadCohortForToken(env: Env, threadId: string, token: string): Promise<string | null> {
  if (!threadId || threadId.length > SUPPORT_ID_MAX_LENGTH || !plausibleSupportToken(token)) return null;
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
 *  a byte-capped clone, never the original — the route reads its own copy
 *  under the same cap. The entries are the shared capped set
 *  (support-token-caps.ts) and verification is ONE batched read for the
 *  whole set, not a read per entry: a body naming twenty junk tokens costs
 *  the seam the same as a body naming one. The route's own verification is
 *  still the authority for what it answers. */
async function supportBodyTokenCohort(env: Env, request: Request, path: string): Promise<string | null> {
  let body: { accessTokens?: unknown } | null = null;
  // A refused clone (oversized, duplicate key) classifies as no cohort
  // here on purpose: this read only resolves scope, and the route's
  // own read of the original re-raises the refusal before any action.
  try {
    body = await readJsonBody(request.clone(), SUPPORT_BODY_MAX_BYTES);
  } catch {
    return null;
  }
  const entries = supportBodyTokenEntries(body?.accessTokens);
  if (!entries.length) return null;
  // Receipt status names tickets, not threads; the ticket row carries the
  // same token hash and its thread id.
  const table = path === "/v1/support/threads" ? "support_threads" : "support_tickets";
  const rows = await env.DB.prepare(
    `SELECT * FROM ${table} WHERE id IN (${entries.map(() => "?").join(",")})`,
  ).bind(...entries.map(([id]) => id)).all<Record<string, unknown>>();
  const byId = new Map((rows.results ?? []).map((row) => [String(row.id), row]));
  for (const [id, token] of entries) {
    const row = byId.get(id);
    if (!row || row.deleted_at != null) continue;
    if (typeof row.access_token_hash !== "string" || !row.access_token_hash) continue;
    if (!timingSafeEqual(await sha256(token), row.access_token_hash)) continue;
    if (table === "support_threads") return supportRowCohort(env, row);
    if (typeof row.thread_id === "string" && row.thread_id) {
      const thread = await env.DB.prepare("SELECT * FROM support_threads WHERE id = ?")
        .bind(row.thread_id)
        .first<Record<string, unknown>>();
      if (thread) return supportRowCohort(env, thread);
    }
    return supportRowCohort(env, row);
  }
  return null;
}

/** A guest follow-up names its thread in `context.threadId` and proves it
 *  with `threadAccessToken`; that thread's batch is the filing's scope. */
async function supportFollowUpCohort(env: Env, request: Request): Promise<string | null> {
  let body: { context?: { threadId?: unknown }; threadAccessToken?: unknown } | null = null;
  try {
    body = await readJsonBody(request.clone(), SUPPORT_FILING_BODY_MAX_BYTES);
  } catch {
    return null;
  }
  const threadId = body?.context?.threadId;
  const token = body?.threadAccessToken;
  if (typeof threadId !== "string" || !plausibleSupportToken(token)) return null;
  return supportThreadCohortForToken(env, threadId, token);
}
