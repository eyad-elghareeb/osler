/**
 * Osler MCP server — public barrel.
 *
 * `handleMcpRequest` is the single entry point wired into the worker's fetch
 * handler at POST /v1/mcp. Authentication is via API tokens minted from the
 * web admin panel (see auth.ts) — never interactive sessions. Token
 * management helpers are consumed by the /v1/admin/tokens routes in index.ts.
 */

import { AccountDeletionRefused, deletionGuardSql, generateApiToken, insertUnlessDeleting, touchToken, verifyApiToken, type McpEnv, type TokenScope } from "./auth";
import { isStaffRole, paidGuardBucket } from "../pack-access";
import { DEFAULT_COHORT, studentCohortAllowed } from "../tenant";
import { ledgerFrom, type OpLedger } from "../backfill-scope";
import { safeParseJSON } from "../http";
import { SERVER_NAME, SERVER_VERSION } from "./instructions";
import { ERR_PARSE, handleRpc, MAX_BODY_BYTES } from "./rpc";
import { validOrigin, type ContentDeleteClaim, type McpCtx } from "./tools";
import { bindingFromRow, type TokenBinding } from "./token-binding";

export { AccountDeletionRefused, deletionGuardSql, insertUnlessDeleting, TOKEN_PREFIX, verifyApiToken, touchToken, revokeApiTokens, revokePendingCredentials } from "./auth";
export { SERVER_NAME, SERVER_VERSION };

/** Host-side helpers injected from index.ts (avoids a circular import). */
export interface McpHost {
  auditLog(env: any, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null): Promise<void>;
  r2Get(env: any, key: string): Promise<string | null>;
  /** Raw bytes for binary assets (r2Get decodes to text). Optional — the
   *  context falls back to a direct bucket read when the host omits it. */
  r2GetBinary?(env: any, key: string): Promise<Uint8Array | null>;
  r2Put(env: any, key: string, text: string | Uint8Array, contentType?: string): Promise<void>;
  r2Delete?(env: any, key: string): Promise<void>;
  r2List?(env: any, prefix: string, limit?: number, cursor?: string): Promise<{ keys: string[]; truncated: boolean; cursor?: string }>;
  /** Student-scope sync store: the host binds the worker's own sync helpers
   *  (getDocumentsBatch / applySyncPush) so student organize tools reuse the
   *  exact merge the app pushes through. Both are gated to student tokens in
   *  createCtx — authoring scopes never get the bindings at all. */
  studentSyncRead?(env: any, user: { id: string; sync_shard: number | null }, kinds: readonly string[]): Promise<{
    docs: Record<string, { records: Record<string, any>; updatedAt: number }>;
    quota: { usedBytes: number; limitBytes: number };
  }>;
  studentSyncWrite?(env: any, user: { id: string; sync_shard: number | null }, body: Record<string, Record<string, any>>, opts: { sinceByKind?: Record<string, number> }): Promise<{
    response: Record<string, { updatedAt: number }> & { errors?: Record<string, string> };
    quota: { usedBytes: number; limitBytes: number };
  }>;
  validateContent(contentType: string, parsed: unknown): string[];
  publishObject?(env: any, objectId: string, reviewerId: string, targetPath?: string | null, opts?: { allowMove?: boolean; force?: boolean; silent?: boolean; requireStatus?: string }): Promise<{ ok: boolean; hybridKeys: string[]; moved: boolean; previousKey: string | null; publishedKey: string; assetsCopied?: number; assetsFailed?: number; assetsTruncated?: boolean; assetsSkipped?: number; assetsFailedKeys?: string[] }>;
  unpublishObject?(env: any, objectId: string, actorId: string): Promise<{ ok: boolean }>;
  deleteObject?(env: any, objectId: string, actorId: string, claim?: ContentDeleteClaim): Promise<{ ok: boolean; gone?: boolean }>;
  updateManifestIncremental?(env: any, category: string, touchedPaths?: string[], ledger?: OpLedger): Promise<any>;
  regenerateManifestScope?(env: any, category: string, scopeFolder: string, preloaded?: Map<string, string>, ledger?: OpLedger): Promise<{ manifest: any; partial: boolean; staleFolders: string[]; listingTruncated?: boolean }>;
  getConfig?(env: any): Promise<any>;
  putConfig?(env: any, config: any): Promise<void>;
  mutateConfig?(env: any, mutate: (cfg: Record<string, any>) => void): Promise<void>;
  /** Read-only observability hooks for the MCP context tools. */
  readContentVersion?(env: any): Promise<string | null>;
  getAuditTrail?(env: any, opts: { page?: number; limit?: number; action?: string }): Promise<{ items: any[]; total: number }>;
  getAnalyticsOverview?(env: any, days: number): Promise<Record<string, unknown>>;
  getJsErrors?(env: any, opts: { since: number; limit: number }): Promise<any[]>;
  /**
   * Registers a promise to keep running after the Response is returned
   * (`ExecutionContext.waitUntil`). When absent, best-effort background work
   * (e.g. the token usage stamp) is left un-awaited as before — correct but
   * not guaranteed to finish under load.
   */
  waitUntil?(promise: Promise<unknown>): void;
  /**
   * Per-token rate limit, checked once a request is authenticated. Returns
   * false when the token has exceeded its budget. This is in addition to
   * (not a replacement for) the host's own per-IP gate: the IP gate protects
   * the endpoint from pre-auth abuse, while this protects the shared IP
   * budget from a single noisy or compromised token, and protects a single
   * token from being starved by unrelated traffic on the same IP.
   */
  rateLimitToken?(tokenId: string): boolean;
}

const draftKey = (base: string) => `${base}/draft.json`;
const pendingKey = (base: string) => `${base}/pending.json`;
const publishedKey = (base: string) => `${base}/published.json`;

function rpcResponse(payload: unknown[] | unknown | null, origin: string): Response {
  if (!payload) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // MCP clients are non-browser agents; CORS is unnecessary but harmless.
      ...(origin ? { "access-control-allow-origin": origin } : {}),
      "access-control-allow-headers": "authorization, content-type",
      "cache-control": "no-store",
    },
  });
}

function jsonError(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
}

/**
 * Reads a request body up to `maxBytes`, rejecting the request as soon as
 * that many bytes have been seen rather than trusting the `Content-Length`
 * header. A header-only check can be bypassed by a request that omits
 * Content-Length (e.g. chunked transfer-encoding) or simply lies about it —
 * either way `request.json()` would still buffer the whole body in memory
 * before any check ran. Streaming the cap instead bounds worst-case memory
 * and CPU regardless of what the client claims.
 */
async function readLimitedBody(request: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, text: "" };
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false };
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(buf) };
}

/**
 * Handles one MCP HTTP request end-to-end:
 * method check → bearer-token auth → JSON-RPC dispatch → tool execution → response.
 */
/** Everything a tool handler may touch, built once for one identity. Both the
 *  MCP endpoint and the admin assistant use this, so the two paths cannot drift
 *  in what a tool is given - or in whose authority it runs under. */
export function createMcpCtx(args: {
  env: any & McpEnv;
  log: any;
  host: McpHost;
  identity: { userId: string; username: string; tokenId: string; scope: TokenScope; role?: string | null; cohortId?: string | null; semesterId?: string | null; syncShard?: number | null; actorBatches?: string[] | null; publishBatches?: string[] | null; publishPairs?: import("../staff-scope").ScopePair[] | null; authorPairs?: import("../staff-scope").ScopePair[] | null; isInstance?: boolean; isGlobalAuthor?: boolean; binding?: import("./token-binding").TokenBinding; humanApprovalPregranted?: boolean };
  /** Response shape for this request (from the client's header). Omitted means
   *  the historical shape: text plus structuredContent. */
  responseMode?: McpCtx["responseMode"];
  /** The transport request, carried for per-request memos (see McpCtx). */
  request?: Request;
  /** The admitted origin of the transport request (see McpCtx.origin).
   *  Required in spirit: omitting it once left a bare `origin`
   *  shorthand here, which resolved to workerd's global `origin` —
   *  the string "null" — and every exam tool fabricated
   *  `null/v1/admin/exams`. @cloudflare/workers-types declares that
   *  global, so the compiler never flagged it. */
  origin?: string;
}): McpCtx {
  const { env, log, host, identity, responseMode, request } = args;
  const auth = {
    userId: identity.userId,
    username: identity.username,
    tokenId: identity.tokenId,
    scope: identity.scope,
    role: identity.role ?? null,
    cohortId: identity.cohortId ?? null,
    semesterId: identity.semesterId ?? null,
    syncShard: identity.syncShard ?? null,
  };
  const mcpLedger: OpLedger = ledgerFrom(env as any);
  return {
    env,
    responseMode,
    request,
    userId: auth.userId,
    username: auth.username,
    tokenId: auth.tokenId,
    scope: auth.scope,
    role: auth.role,
    cohortId: auth.cohortId,
    actorBatches: identity.actorBatches ?? null,
    publishBatches: identity.publishBatches ?? null,
    publishPairs: identity.publishPairs ?? null,
    authorPairs: identity.authorPairs ?? null,
    isInstance: !!identity.isInstance,
    isGlobalAuthor: !!identity.isGlobalAuthor,
    binding: identity.binding,
    humanApprovalPregranted: !!identity.humanApprovalPregranted,
    semesterId: auth.semesterId ?? (env as any).SEMESTER ?? null,
    log,
    ledger: mcpLedger,
    audit: (action, targetId, detail) => host.auditLog(env, auth.userId, action, targetId, detail),
    r2Get: (key) => host.r2Get(env, key),
    r2GetBinary: async (key) => {
      if (host.r2GetBinary) return host.r2GetBinary(env, key);
      if (!env.CONTENT) return null;
      const obj: any = await env.CONTENT.get(key);
      if (!obj) return null;
      return new Uint8Array(await obj.arrayBuffer());
    },
    r2Put: (key, text, contentType) => host.r2Put(env, key, text, contentType),
    r2Delete: (key) => (host.r2Delete ? host.r2Delete(env, key) : env.CONTENT?.delete(key) ?? Promise.resolve()),
    r2List: async (prefix, limit, cursor) => {
      // Every list is a subrequest and the MCP ledger is shared with the tools
      // themselves — an unbudgeted walk here can exhaust the invocation before
      // the tool that asked for it does any work. Charged on both the host and
      // fallback paths so the count is the same either way.
      mcpLedger.used += 1;
      if (host.r2List) return host.r2List(env, prefix, limit, cursor);
      if (!env.CONTENT) return { keys: [], truncated: false };
      const listed: any = await env.CONTENT.list({ prefix, limit: limit ?? 1000, cursor });
      return { keys: (listed?.objects || []).map((o: any) => o.key), truncated: !!listed?.truncated, cursor: listed?.cursor };
    },
    draftKey,
    pendingKey,
    publishedKey,
    validateContent: host.validateContent,
    publishObject: host.publishObject ? (objectId, targetPath, opts) => host.publishObject!(env, objectId, auth.userId, targetPath, opts) : undefined,
    unpublishObject: host.unpublishObject ? (objectId) => host.unpublishObject!(env, objectId, auth.userId) : undefined,
    deleteObject: host.deleteObject ? (objectId, claim) => host.deleteObject!(env, objectId, auth.userId, claim) : undefined,
    updateManifestIncremental: host.updateManifestIncremental ? (category, paths) => host.updateManifestIncremental!(env, category, paths, mcpLedger) : undefined,
    regenerateManifestScope: host.regenerateManifestScope ? (category, folder, preloaded) => host.regenerateManifestScope!(env, category, folder, preloaded, mcpLedger) : undefined,
    getConfig: host.getConfig ? () => host.getConfig!(env) : undefined,
    putConfig: host.putConfig ? (cfg) => host.putConfig!(env, cfg) : undefined,
    mutateConfig: host.mutateConfig ? (mutate) => host.mutateConfig!(env, mutate) : undefined,
    readContentVersion: host.readContentVersion ? () => host.readContentVersion!(env) : undefined,
    getAuditTrail: host.getAuditTrail ? (opts) => host.getAuditTrail!(env, opts) : undefined,
    getAnalyticsOverview: host.getAnalyticsOverview ? (days) => host.getAnalyticsOverview!(env, days) : undefined,
    getJsErrors: host.getJsErrors ? (opts) => host.getJsErrors!(env, opts) : undefined,
    // The student sync store binds for EVERY scope: it is owner-bound
    // (auth.userId → the token holder's own shard), so an authoring token
    // gets the same own-data-only surface the student tier gets. Students
    // are barred from the authoring tools instead — nobody crosses into
    // anyone else's data either way.
    syncRead: host.studentSyncRead ? (kinds) => host.studentSyncRead!(env, { id: auth.userId, sync_shard: auth.syncShard }, kinds) : undefined,
    syncWrite: host.studentSyncWrite ? (body, opts) => host.studentSyncWrite!(env, { id: auth.userId, sync_shard: auth.syncShard }, body, opts) : undefined,
    uuid: () => crypto.randomUUID(),
    origin: validOrigin(args.origin),
    waitUntil: host.waitUntil ? (promise) => host.waitUntil!(promise) : undefined,
  };
}


/** The response-shape header a client may send. Unrecognised values are
 *  ignored (today's shape), so a typo cannot break a connection. */
function headerResponseMode(request: Request): McpCtx["responseMode"] {
  const raw = request.headers.get("x-osler-mcp-response");
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  return value === "text" || value === "structured" || value === "both" ? (value as McpCtx["responseMode"]) : undefined;
}

export async function handleMcpRequest(request: Request, env: any & McpEnv, origin: string, log: any, host: McpHost): Promise<Response> {
  // Cheap check first: avoids a D1 round-trip (the auth lookup below) for
  // wrong-method scans/bots hitting this public path, which is the common
  // case for unsolicited traffic against it.
  if (request.method !== "POST") return jsonError(405, "MCP transport is POST-only (Streamable HTTP)");

  const auth = await verifyApiToken(env, request);
  if (!auth) {
    // RFC 9728 resource-metadata pointer so OAuth-capable MCP clients
    // (Claude, Cursor, …) auto-discover the authorization flow instead of
    // surfacing a bare 401 to the user.
    const resourceMetadata = `${new URL(request.url).origin}/.well-known/oauth-protected-resource`;
    return jsonError(401, "Valid API token required (Authorization: Bearer osler_mcp_...) — mint one from the web admin panel, or connect via OAuth", {
      "www-authenticate": `Bearer resource_metadata="${resourceMetadata}"`,
    });
  }

  // A student token belongs to its account's cohort, exactly as a student
  // session does at the content gate. The bucket and the search index this
  // request will read are scoped by the HOST, so without this check a
  // student token pointed at another cohort's subdomain read that cohort's
  // manifests, search snippets and question stems — the one door the web
  // gate's refusal did not cover. Staff tokens are exempt for the same
  // reason staff sessions are: they read across cohorts by design, and
  // authoring tools already confine a content_admin token to its cohort.
  // The default host admits every student, as it always has.
  // A seam-bound env (COHORT_DEFAULT "") was already authorized against
  // the token owner's memberships — including a group cohort that is
  // not their home batch, which the primary-cohort check below refused.
  // The check remains for envs built without the seam.
  if (
    auth.scope === "student" &&
    !isStaffRole(auth.role) &&
    env.COHORT_DEFAULT !== "" &&
    !studentCohortAllowed(auth.cohortId, env.COHORT ?? DEFAULT_COHORT, env.COHORT_DEFAULT ?? DEFAULT_COHORT)
  ) {
    return jsonError(403, "This token belongs to a different cohort than this host. Use your own cohort's host.");
  }

  if (host.rateLimitToken && !host.rateLimitToken(auth.tokenId)) {
    return jsonError(429, "Too many MCP requests for this token — slow down, or mint a second token to run parallel workloads");
  }

  const touchPromise = touchToken(env, auth.tokenId);
  if (host.waitUntil) host.waitUntil(touchPromise);

  const bodyRead = await readLimitedBody(request, MAX_BODY_BYTES);
  if (!bodyRead.ok) return jsonError(413, "Request body too large");

  let body: unknown;
  try {
    // The same gate every HTTP body reader uses: a duplicate key
    // (`{"confirm":false,"confirm":true}`) or a case-variant known
    // field (`{"DryRun":true}`) refuses naming the field instead of
    // answering for the spelling the tool never reads.
    body = bodyRead.text ? safeParseJSON(bodyRead.text) : {};
  } catch (e) {
    // Unparseable input can't be a known batch — answer a single error object.
    const named = e instanceof Error &&
      (e.message.startsWith("Duplicate JSON key") || e.message.startsWith("JSON key "))
      ? e.message
      : "Invalid JSON body";
    return rpcResponse({ jsonrpc: "2.0", id: null, error: { code: ERR_PARSE, message: named } }, origin);
  }

  // The same bucket guard the HTTP routes get, built here because this is the
  // first point in an MCP request where the caller is known: a paid pack this
  // token holds no grant for reads as missing, including to a tool that never
  // asks the verdict itself. Staff tokens read everything, as they do on the
  // content route.
  const guardedEnv = env.CONTENT
    ? {
        ...env,
        CONTENT: paidGuardBucket(env.CONTENT, {
          db: env.DB,
          reader: async () => ({
            kind: isStaffRole(auth.role) ? ("staff" as const) : ("student" as const),
            userId: auth.userId,
            role: auth.role,
            cohort: auth.cohortId,
          }),
          scope: env.COHORT ? { cohortId: env.COHORT, semesterId: env.SEMESTER ?? null } : null,
          request,
        }),
      }
    : env;
  const ctx = createMcpCtx({
    env: guardedEnv,
    log,
    host,
    identity: { userId: auth.userId, username: auth.username, tokenId: auth.tokenId, scope: auth.scope, role: auth.role, cohortId: env.COHORT ?? auth.cohortId, semesterId: env.SEMESTER ?? null, syncShard: auth.syncShard, actorBatches: auth.actorBatches, publishBatches: auth.publishBatches, publishPairs: auth.publishPairs, authorPairs: auth.authorPairs, isInstance: auth.isInstance, isGlobalAuthor: auth.isGlobalAuthor, binding: auth.binding },
    // Opt-in only: a client that sends nothing gets exactly what it got before
    // this existed. An unrecognised value is ignored rather than refused.
    responseMode: headerResponseMode(request),
    request,
    origin,
  });

  log.info("mcp_request", { tokenId: auth.tokenId, username: auth.username, scope: auth.scope });
  const payload = await handleRpc(ctx, body).catch((e: any) => (
    { jsonrpc: "2.0", id: null, error: { code: -32000, message: String(e?.message ?? "Internal error") } }
  ));
  return rpcResponse(payload, origin);
}

// ─── Token administration (wired to /v1/admin/tokens in index.ts) ───────────

export interface ApiTokenView {
  id: string;
  name: string;
  prefix: string;
  scope: TokenScope;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  /** Cohort/semester/permission binding; nulls = legacy unbound. */
  cohortId: string | null;
  semesterId: string | null;
  permissions: string[] | null;
}

export async function listApiTokens(env: McpEnv, userId: string): Promise<ApiTokenView[]> {
  let rows: any;
  try {
    rows = await env.DB.prepare(
      "SELECT id, name, prefix, scopes, created_at, last_used_at, expires_at, revoked_at, cohort_id, semester_id, permissions FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC"
    ).bind(userId).all<any>();
  } catch (e) {
    if (!/(no such column|has no column)/i.test(String(e))) throw e;
    rows = await env.DB.prepare(
      "SELECT id, name, prefix, scopes, created_at, last_used_at, expires_at, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC"
    ).bind(userId).all<any>();
  }
  return (rows.results ?? []).map((r: any) => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scope: (r.scopes === "admin" || r.scopes === "full_admin" ? "admin" : r.scopes === "student" ? "student" : "content_admin") as TokenScope,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at ?? null,
    expiresAt: r.expires_at ?? null,
    revokedAt: r.revoked_at ?? null,
    ...bindingFromRow(r),
  }));
}

export const MAX_TOKEN_EXPIRY_DAYS = 3650;

/**
 * A token expiry as the mint routes accept it. Absent/null is the one
 * spelling of "never expires"; anything else present must be a real
 * number of days. The routes used to bind `Number(body.expiresInDays)`
 * and drop whatever did not survive to null, so garbage, 0, a negative
 * or `true` minted a never-expiring token and answered ok — and a
 * fractional expiry under a day floored to 0 and did the same. Invites
 * already refuse exactly this shape; tokens now match.
 */
export function parseTokenExpiresInDays(
  value: unknown,
): { ok: true; days: number | null } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, days: null };
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TOKEN_EXPIRY_DAYS) {
    return { ok: false, error: `expiresInDays must be a number of days between 0 and ${MAX_TOKEN_EXPIRY_DAYS}, or null for no expiry` };
  }
  return { ok: true, days: value };
}

/** Mints a token for the user; the plaintext is returned exactly once. */
export async function mintApiToken(
  env: McpEnv,
  userId: string,
  userRole: string,
  name: string,
  expiresInDays: number | null,
  requestedScope: string = "content_admin",
  binding: TokenBinding = { cohortId: null, semesterId: null, permissions: null }
): Promise<{ view: ApiTokenView; token: string }> {
  const { token, prefix, tokenHash } = await generateApiToken();
  const tokenId = crypto.randomUUID();
  const t = Date.now();
  const expiresAt = expiresInDays && expiresInDays > 0 ? Math.floor(t + expiresInDays * 86_400_000) : null;
  // "student" is self-service (any user, own data only). Authoring scopes
  // are mintable only by admin ROLE users choosing their tier in the admin
  // panel — everyone else is forced to "student": a plain account has no
  // other auth option than the web-UI, own-data student tier.
  // Store what the token IS, not what was asked for. A content_admin who asks
  // for "admin" was previously stored as "admin" and resolved back down at
  // verify time — a row that lies in the panel, and one that would silently
  // become a full-admin token the moment that account was promoted.
  const scope: TokenScope =
    requestedScope === "student"
      ? "student"
      : ["admin", "content_admin"].includes(userRole)
        ? requestedScope === "admin" && userRole === "admin" ? "admin" : "content_admin"
        : "student";

  const bound = scope !== "student" ? binding : { cohortId: null, semesterId: null, permissions: null };
  let minted: boolean;
  try {
    minted = await insertUnlessDeleting((guard) =>
      env.DB.prepare(`INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at, expires_at, cohort_id, semester_id, permissions) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`)
        .bind(...(guard
          ? [tokenId, userId, name.slice(0, 80), prefix, tokenHash, scope, t, expiresAt, bound.cohortId, bound.semesterId, bound.permissions ? JSON.stringify(bound.permissions) : null, userId]
          : [tokenId, userId, name.slice(0, 80), prefix, tokenHash, scope, t, expiresAt, bound.cohortId, bound.semesterId, bound.permissions ? JSON.stringify(bound.permissions) : null]))
        .run());
  } catch (e) {
    // Pre-0077 database: a bound mint must refuse loudly, never mint unbound.
    if (!/(no such column|has no column)/i.test(String(e))) throw e;
    if (bound.cohortId || bound.permissions) throw new Error("Token binding needs migration 0077 on this instance");
    minted = await insertUnlessDeleting((guard) =>
      env.DB.prepare(`INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at, expires_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`)
        .bind(...(guard
          ? [tokenId, userId, name.slice(0, 80), prefix, tokenHash, scope, t, expiresAt, userId]
          : [tokenId, userId, name.slice(0, 80), prefix, tokenHash, scope, t, expiresAt]))
        .run());
  }
  if (!minted) throw new AccountDeletionRefused();
  return {
    token,
    view: { id: tokenId, name: name.slice(0, 80), prefix, scope, createdAt: t, lastUsedAt: null, expiresAt, revokedAt: null, cohortId: bound.cohortId, semesterId: bound.semesterId, permissions: bound.permissions },
  };
}

export async function revokeApiToken(env: McpEnv, userId: string, tokenId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT id FROM api_tokens WHERE id = ? AND user_id = ?").bind(tokenId, userId).first<any>();
  if (!row) return false;
  await env.DB.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").bind(Date.now(), tokenId).run();
  return true;
}
