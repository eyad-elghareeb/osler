/**
 * MCP OAuth 2.1 — browser-based authorization for MCP clients.
 *
 * Lets an admin, a content admin, or any student connect Claude
 * (web/desktop), Cursor, or any spec-compliant MCP client by pasting the
 * server URL: the client discovers this server's OAuth metadata, registers
 * itself dynamically, and opens a browser window where the signed-in user
 * approves access with their normal Osler session — no hand-minted tokens
 * required. Manual tokens (mcp/auth.ts) remain supported.
 *
 * Implemented surface (all on the worker origin):
 *   GET  /.well-known/oauth-protected-resource   RFC 9728 resource metadata
 *   GET  /.well-known/oauth-authorization-server RFC 8414 server metadata
 *   POST /v1/mcp/oauth/register                  RFC 7591 dynamic registration
 *   GET  /v1/mcp/oauth/authorize                 validates params → consent page
 *   POST /v1/mcp/oauth/consent-info              web session → authoritative consent display
 *   POST /v1/mcp/oauth/authorize                 web session approves → mint code
 *   POST /v1/mcp/oauth/token                     code + PKCE → api_tokens bearer
 *
 * Design decisions:
 *  - Authorization codes are stored SHA-256 hashed, single-use (atomic
 *    conditional UPDATE), 10-minute TTL, and bound to client_id + redirect_uri
 *    + PKCE challenge (S256 only — the MCP spec forbids `plain`).
 *  - Codes exchange for rows in the SAME api_tokens table manual tokens use,
 *    so OAuth-granted access shows up (and is revocable) in the existing
 *    admin panel list. The granted scope is chosen by the approver on the
 *    consent page: `content_admin` requested by default, the unrestricted
 *    `admin` tier — but only an approver who is themselves `admin` can grant
 *    `admin`: a `content_admin` approver is capped at granting
 *    `content_admin`, so privilege can never escalate through OAuth. Students
 *    (plain user accounts) can only grant `student` — the self-scoped
 *    client-requested authoring scopes are downgraded server-side — so a
 *    student's connected agent never sees more than their own study data.
 *  - The consent step reuses the SPA's normal session auth on the Pages
 *    origin: GET authorize redirects there with the original params; the
 *    consent page POSTs them back with the user's bearer token. Nothing
 *    sensitive travels through the browser — only client_id, redirect_uri,
 *    state, and the PKCE challenge (public by design).
 */

import type { RateLimitBucket } from "../rate-buckets";
import { BodyRefusalError, readJsonBody, requestBodyText } from "../http";
import { caseVariantQueryParam, conflictingQueryParam } from "../core";
import { deletionGuardSql, insertUnlessDeleting, type McpEnv } from "./auth";
import { effectiveRole, parseScopes } from "../roles";
import { cleanDisplayName, validDisplayName } from "../request-helpers";
import { loadActorScope } from "../staff-scope";

const CODE_TTL_MS = 10 * 60 * 1000;
/** Lifetime of a token minted through OAuth. Hand-minted tokens have no expiry
 *  (an operator chose to make one); an OAuth token is created by whoever can
 *  talk an admin through a consent page, so it gets a bound: 60 days is long
 *  enough to set-and-forget a client and short enough that a mistake, or a
 *  consent given to the wrong redirect host, stops being a permanent key. */
export const OAUTH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000;

export interface McpOAuthEnv extends McpEnv {
  /** Pages-site origin the consent page lives on. */
  ALLOWED_ORIGIN?: string;
}

/** Capabilities index.ts injects (avoids importing the 5k-line index). */
export interface McpOAuthHost {
  /** Verifies any signed-in session bearer and returns the user, or null. */
  requireWebSession(request: Request): Promise<{ id: string; username: string; displayName: string; role: string } | null>;
  rateLimit(key: string, bucket: RateLimitBucket): boolean;
  sha256(value: string): Promise<string>;
  auditLog(actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null): Promise<void>;
  now(): number;
}

// ─── Small helpers ───────────────────────────────────────────────────────────

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function sha256B64Url(value: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function randomId(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function oauthJson(body: unknown, status: number, origin: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      pragma: "no-cache",
      ...corsHeaders(origin),
      ...extraHeaders,
    },
  });
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    ...(origin ? { "access-control-allow-origin": origin } : {}),
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

function oauthError(status: number, error: string, description: string, origin: string): Response {
  return oauthJson({ error, error_description: description }, status, origin);
}

const SUPPORTED_SCOPES = ["content_admin", "admin", "student"];

/**
 * Redirect URIs we accept at registration:
 *  - https:// anywhere (web clients: claude.ai, chatgpt.com, …)
 *  - http:// on loopback only (desktop clients / mcp-remote)
 *  - custom app schemes (e.g. cursor://) for installed desktop apps
 * Fragment-carrying URIs are always invalid (RFC 6749 §3.1.2).
 */
export function isValidRedirectUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    // Userinfo in a redirect URI (https://claude.ai@evil.example/cb)
    // reads as the familiar host in every place a human glances at it,
    // while the code is delivered to the host after the @. The consent
    // page leads with the real host, but a callback that needs embedded
    // credentials is not a callback any MCP client registers.
    if (u.hash || !u.protocol || u.username || u.password) return false;
    if (u.protocol === "https:") return !!u.hostname;
    if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.hostname.endsWith(".localhost");
    // Custom application schemes are needed by installed MCP clients, but
    // browser-executable and ambient schemes must never become OAuth sinks.
    const scheme = u.protocol.slice(0, -1).toLowerCase();
    return /^[a-z][a-z0-9+.-]{1,31}$/.test(scheme)
      && !new Set(["javascript", "data", "vbscript", "file", "blob", "about", "mailto", "tel", "sms", "intent"]).has(scheme);
  } catch {
    return false;
  }
}

/** OAuth form/JSON bodies are a handful of short fields. Bounded at the
 *  worker's standard 1 MB body cap: these endpoints are pre-auth, and the
 *  old unbounded reads buffered whatever a caller sent before the rate
 *  limiter's verdict could matter. An oversized body reads as empty,
 *  which every caller already answers as a 400. */
type OAuthBody = { params: URLSearchParams } | { ambiguous: string } | { refusal: BodyRefusalError };

async function readBody(request: Request): Promise<OAuthBody> {
  const type = request.headers.get("content-type") ?? "";
  let params: URLSearchParams;
  if (type.includes("application/json")) {
    try {
      const body = await readJsonBody(request, 1_000_000);
      // OAuth fields are strings. String()-coercing the JSON form read
      // scope:["admin"] as an admin grant, scope:null as "no scope
      // named" (the staff default), and grant_type:["authorization_code"]
      // as a code exchange — a different grant than the payload named.
      // A present field that is not a string refuses, as does a body
      // that is not an object of fields at all.
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new BodyRefusalError("Body must be an object of string fields");
      }
      for (const [k, v] of Object.entries(body)) {
        if (typeof v !== "string") {
          throw new BodyRefusalError(`${/^[A-Za-z0-9_-]{1,64}$/.test(k) ? k : "field"} must be a string`);
        }
      }
      params = new URLSearchParams(Object.entries(body) as [string, string][]);
    } catch (error) {
      // A refused JSON body (duplicate/case-variant field, oversized)
      // is not an empty one: empty answered as a missing-field 400,
      // or worse, granted the default scope the variant named past.
      if (error instanceof BodyRefusalError) return { refusal: error };
      params = new URLSearchParams();
    }
  } else {
    try {
      params = new URLSearchParams(await requestBodyText(request, 1_000_000));
    } catch (error) {
      if (error instanceof BodyRefusalError) return { refusal: error };
      params = new URLSearchParams();
    }
  }
  // A field repeated with conflicting values (scope=student&scope=admin,
  // two redirect_uri/code values) read first-value-wins through .get,
  // while the consent page or client believed the other value was the
  // grant — the query-string ambiguity the fetch entry refuses, in the
  // one body no entry guard can see. A case variant (Scope=admin) was
  // ignored outright and the default scope granted instead. An
  // identical repeat is unambiguous and keeps answering.
  const ambiguous = conflictingQueryParam(params) ?? caseVariantQueryParam(params);
  return ambiguous === null ? { params } : { ambiguous };
}

/** The ambiguous field's name for the refusal, when it is safe to echo. */
function ambiguousName(name: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : "parameter";
}

// ─── Metadata documents ──────────────────────────────────────────────────────

function workerOrigin(request: Request): string {
  return new URL(request.url).origin;
}

export function resourceUrl(request: Request): string {
  return `${workerOrigin(request)}/v1/mcp`;
}

/** RFC 9728 — where MCP clients learn that this resource uses us for auth. */
export function handleProtectedResource(request: Request, origin: string): Response {
  const base = workerOrigin(request);
  return oauthJson(
    {
      resource: `${base}/v1/mcp`,
      authorization_servers: [base],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ["header"],
    },
    200,
    origin,
  );
}

/** RFC 8414 — server metadata the MCP client auto-discovers. */
export function handleServerMetadata(request: Request, origin: string): Response {
  const base = workerOrigin(request);
  return oauthJson(
    {
      issuer: base,
      authorization_endpoint: `${base}/v1/mcp/oauth/authorize`,
      token_endpoint: `${base}/v1/mcp/oauth/token`,
      registration_endpoint: `${base}/v1/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: SUPPORTED_SCOPES,
    },
    200,
    origin,
  );
}

// ─── Dynamic client registration (RFC 7591) ──────────────────────────────────

export async function handleRegister(request: Request, env: McpOAuthEnv, origin: string, ip: string, host: McpOAuthHost): Promise<Response> {
  if (!host.rateLimit(ip, "mcp:register")) return oauthError(429, "rate_limited", "Too many registration attempts", origin);
  if (request.method !== "POST") return oauthError(405, "invalid_request", "Registration is POST-only", origin);

  let body: any;
  try {
    body = await readJsonBody(request, 1_000_000);
  } catch (error) {
    if (error instanceof BodyRefusalError) return oauthError(error.status, "invalid_client_metadata", error.message, origin);
    return oauthError(400, "invalid_client_metadata", "Body must be JSON", origin);
  }
  // A non-string entry used to drop silently, registering a callback
  // set the client did not ask for; the whole list must be strings.
  const redirectUris: string[] = Array.isArray(body?.redirect_uris) && body.redirect_uris.every((u: unknown) => typeof u === "string") ? body.redirect_uris : [];
  // Registration is pre-auth and stores this list verbatim in D1, one row
  // per call; the cron sweep prunes registrations that never authorized
  // after 90 days (cron.ts). A real client registers one to three
  // callbacks; cap the count and each URI's length so one call cannot
  // store an unbounded row.
  if (
    !redirectUris.length ||
    redirectUris.length > 10 ||
    redirectUris.some((u) => u.length > 2048) ||
    !redirectUris.every(isValidRedirectUri)
  ) {
    return oauthError(400, "invalid_redirect_uri", "redirect_uris must be https, loopback http, or custom app-scheme URIs without fragments", origin);
  }
  // Most OAuth clients (Claude included) request ["authorization_code",
  // "refresh_token"] at registration. We only issue long-lived access
  // tokens and implement no refresh flow, so grant just the code flow here
  // (RFC 7591: the server returns the granted subset) instead of rejecting
  // the registration outright — rejecting broke Claude with a bare
  // "Couldn't register" error.
  if (body?.grant_types !== undefined && !(Array.isArray(body.grant_types) && body.grant_types.every((g: string) => g === "authorization_code" || g === "refresh_token"))) {
    return oauthError(400, "invalid_client_metadata", "Only the authorization_code grant is supported", origin);
  }
  // Metadata with no supported value in it must not register the flow
  // it never asked for: grant_types:["refresh_token"] and
  // response_types:["token"] both used to land as code-flow clients,
  // and a client_secret auth method as a public client. A superset
  // that includes the supported value still registers, with the
  // granted subset returned below (the refresh_token case above).
  if (Array.isArray(body?.grant_types) && !body.grant_types.includes("authorization_code")) {
    return oauthError(400, "invalid_client_metadata", "grant_types must include authorization_code", origin);
  }
  if (body?.response_types !== undefined && !(Array.isArray(body.response_types) && body.response_types.includes("code"))) {
    return oauthError(400, "invalid_client_metadata", "response_types must include code", origin);
  }
  if (body?.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") {
    return oauthError(400, "invalid_client_metadata", "Only the none token endpoint auth method is supported", origin);
  }

  // The name is what the authorizing admin reads to decide: a coerced
  // "[object Object]" or a clipped look-alike must refuse, not store.
  if (body?.client_name !== undefined && body?.client_name !== null && !validDisplayName(body.client_name)) {
    return oauthError(400, "invalid_client_metadata", "client_name must be 1-80 characters without control or bidi marks", origin);
  }
  const clientId = `osler_mc_${randomId(16)}`;
  const clientName = typeof body?.client_name === "string" && body.client_name.trim() ? body.client_name.trim() : "MCP client";
  await env.DB.prepare("INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
    .bind(clientId, clientName, JSON.stringify(redirectUris), host.now())
    .run();

  return oauthJson(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(host.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "content_admin",
    },
    201,
    origin,
  );
}

// ─── Authorize ───────────────────────────────────────────────────────────────

interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  state: string;
  /** Null when absent (the approver's default applies); a present-but-
   *  blank scope is a different spelling and refuses in validation. */
  scope: string | null;
  /** Null when absent; only "code" is implemented. */
  responseType: string | null;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
}

function paramsFromSearch(search: URLSearchParams): AuthorizeParams {
  return {
    clientId: search.get("client_id") ?? "",
    redirectUri: search.get("redirect_uri") ?? "",
    state: search.get("state") ?? "",
    scope: search.get("scope"),
    responseType: search.get("response_type"),
    codeChallenge: search.get("code_challenge") ?? "",
    codeChallengeMethod: search.get("code_challenge_method") ?? "",
    resource: (search.get("resource") ?? "").replace(/\/$/, ""),
  };
}

/** Shared validation for both authorize steps; returns the client row or an error code. */
async function validateAuthorize(env: McpOAuthEnv, params: AuthorizeParams, expectedResource: string): Promise<{ client_name: string } | { error: string; description: string }> {
  // response_type was never read, so response_type=token ran the code
  // flow answering ok; a blank scope read as "none named" and granted
  // the staff default. Both refuse before any client lookup.
  if (params.responseType !== null && params.responseType !== "code") {
    return { error: "unsupported_response_type", description: "Only response_type=code is supported" };
  }
  if (params.scope !== null && !params.scope.trim()) {
    return { error: "invalid_scope", description: "scope must name a scope or be omitted" };
  }
  if (!params.clientId) return { error: "invalid_request", description: "client_id is required" };
  if (params.resource && params.resource !== expectedResource) {
    return { error: "invalid_target", description: "resource must be the Osler MCP endpoint URL" };
  }
  const client = await env.DB.prepare("SELECT client_name, redirect_uris FROM mcp_oauth_clients WHERE client_id = ?").bind(params.clientId).first<any>();
  if (!client) return { error: "invalid_client", description: "Unknown client_id — the app must register first" };
  let uris: string[] = [];
  try {
    uris = JSON.parse(client.redirect_uris);
  } catch {
    return { error: "invalid_client", description: "Client registration is corrupt" };
  }
  if (!uris.includes(params.redirectUri)) return { error: "invalid_request", description: "redirect_uri is not registered for this client" };
  if (!params.codeChallenge) return { error: "invalid_request", description: "PKCE code_challenge is required" };
  if (params.codeChallengeMethod !== "S256") return { error: "invalid_request", description: "Only S256 PKCE is supported" };
  // An S256 challenge is the base64url SHA-256 of the verifier: exactly
  // 43 unreserved characters. Anything else can never verify at the
  // token endpoint, so refuse it at consent time instead of parking a
  // code whose exchange is doomed (RFC 7636 section 4.2).
  if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) {
    return { error: "invalid_request", description: "code_challenge must be the base64url SHA-256 of the verifier" };
  }
  if (params.scope && !params.scope.split(/[\s+]/).every((s) => SUPPORTED_SCOPES.includes(s))) {
    return { error: "invalid_scope", description: `Only ${SUPPORTED_SCOPES.join(", ")} is supported` };
  }
  // Cleaned on read too: a row stored before registration refused
  // spoofing marks must not reach the consent screen verbatim.
  return { client_name: cleanDisplayName(client.client_name, "MCP client") };
}

/** The api_tokens name an OAuth grant writes for a client. Both the mint and
 *  the consent page's "has this app been authorized here before" check use it,
 *  so the two can never drift: the only durable record that a client was
 *  authorized on this instance is the token row it got. */
function oauthTokenName(clientName: unknown): string {
  // Cleaned, not just sliced: a client row stored before the
  // registration check existed must not carry its spoofing marks into
  // the token list's revoke dialog.
  return `MCP · ${cleanDisplayName(clientName, "client").slice(0, 64)}`;
}

/** Host of a redirect URI, for showing on the consent page. */
export function redirectHostOf(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return "";
  }
}

/** True when the redirect target is this deployment's own site: same
 *  ORIGIN, not merely the same host. A custom app scheme can spell our
 *  hostname (`evilapp://app.example/cb`) and the code is delivered to
 *  that app's handler, not to this site — comparing hosts alone let it
 *  skip the typed-host confirmation and read as our own callback. A
 *  custom scheme's origin is opaque ("null"), so it is never ours. */
function isOwnRedirectOrigin(env: McpOAuthEnv, raw: string): boolean {
  try {
    const redirect = new URL(raw);
    return redirect.origin !== "null" && redirect.origin === new URL(env.ALLOWED_ORIGIN || "").origin;
  } catch {
    return false;
  }
}

/**
 * GET /v1/mcp/oauth/authorize — the MCP client's browser lands here. We
 * validate what we can server-side, then hand the request to the consent
 * page on the Pages origin (the SPA re-authenticates the admin there with
 * its normal session and POSTs the params back to the authorize endpoint).
 *
 * The page is told the redirect HOST and whether this client has ever been
 * authorized before, because the host is the part of an OAuth consent that an
 * attacker controls: a registered-looking client name plus a redirect to
 * somewhere else is the whole phishing pattern. The page leads with it.
 */
export async function handleAuthorizeGet(request: Request, env: McpOAuthEnv, origin: string, ip: string, host: McpOAuthHost): Promise<Response> {
  if (!host.rateLimit(ip, "mcp:authorize")) return oauthError(429, "rate_limited", "Too many attempts", origin);
  const url = new URL(request.url);
  const params = paramsFromSearch(url.searchParams);
  const consentBase = (env.ALLOWED_ORIGIN || "").replace(/\/$/, "");
  if (!consentBase) return oauthError(503, "server_error", "ALLOWED_ORIGIN is not configured", origin);

  // Send NO display state with the redirect: client_name,
  // first_time and error were query params the page rendered, and a
  // hand-built link straight to the consent page (skipping this GET)
  // could set first_time=0 and a familiar client_name over an
  // attacker-registered client — the not-first-time reassurance this
  // flow binds to client_id, spoofed by URL. The page now fetches
  // the authoritative display from POST /consent-info with the
  // approver's session, and derives the host from redirect_uri.
  const next = new URLSearchParams();
  for (const [key, value] of [
    ["client_id", params.clientId], ["redirect_uri", params.redirectUri],
    ["state", params.state], ["scope", params.scope ?? ""],
    ["response_type", params.responseType ?? "code"],
    ["code_challenge", params.codeChallenge],
    ["code_challenge_method", params.codeChallengeMethod],
  ] as const) {
    if (value) next.set(key, value);
  }
  return Response.redirect(`${consentBase}/mcp-authorize?${next.toString()}`, 302);
}

/** "Has this app been authorized on this instance before?" — bound to
 *  the client_id, the one identity registration cannot spoof. Keying
 *  it on the client NAME let an attacker register as "Claude" and
 *  inherit the real Claude's not-first-time reassurance. A used code
 *  for this client is the evidence; the per-client expired-code
 *  cleanup may eventually erase it, which only makes the warning
 *  louder. A failed lookup reads as first-time (the louder state)
 *  rather than silently reassuring the approver. */
async function clientAuthorizedBefore(env: McpOAuthEnv, clientId: string): Promise<boolean> {
  try {
    const seen = await env.DB.prepare(
      "SELECT 1 AS ok FROM mcp_oauth_codes WHERE client_id = ? AND used_at IS NOT NULL LIMIT 1",
    ).bind(clientId).first<any>();
    return !!seen;
  } catch {
    return false;
  }
}

/**
 * POST /v1/mcp/oauth/consent-info — the consent page asks, with the
 * approver's web session, what it may truthfully display: the
 * registered client name and whether this client_id has ever been
 * authorized here. These used to ride the authorize redirect as
 * query params, which a hand-built link straight to the consent
 * page could spoof (first_time=0, a familiar client_name) over an
 * attacker-registered client. Display state the approver decides
 * on now comes only from this authenticated answer; the page
 * renders no consent until it lands, and fails closed without it.
 */
export async function handleConsentInfo(request: Request, env: McpOAuthEnv, origin: string, ip: string, host: McpOAuthHost): Promise<Response> {
  if (!host.rateLimit(ip, "mcp:authorize")) return oauthError(429, "rate_limited", "Too many attempts", origin);
  const session = await host.requireWebSession(request);
  if (!session) return oauthError(401, "access_denied", "Sign in to the Osler site first", origin);

  const read = await readBody(request);
  if ("refusal" in read) return oauthError(read.refusal.status, "invalid_request", read.refusal.message, origin);
  if ("ambiguous" in read) {
    return oauthError(400, "invalid_request", `${ambiguousName(read.ambiguous)} must appear once, with one value, in its exact spelling`, origin);
  }
  const params = paramsFromSearch(read.params);
  const check = await validateAuthorize(env, params, resourceUrl(request));
  if ("error" in check) return oauthError(400, check.error, check.description, origin);
  return oauthJson({
    client_name: check.client_name,
    first_time: !(await clientAuthorizedBefore(env, params.clientId)),
  }, 200, origin);
}

/**
 * POST /v1/mcp/oauth/authorize — called by the consent page with the
 * admin's web-session bearer. Mints a single-use authorization code bound
 * to the approving user, the client, the redirect_uri, and the PKCE
 * challenge, then returns the callback URL for the browser to follow.
 */
export async function handleAuthorizePost(request: Request, env: McpOAuthEnv, origin: string, ip: string, host: McpOAuthHost): Promise<Response> {
  if (!host.rateLimit(ip, "mcp:authorize")) return oauthError(429, "rate_limited", "Too many attempts", origin);
  const session = await host.requireWebSession(request);
  if (!session) return oauthError(401, "access_denied", "Sign in to the Osler site first", origin);

  const read = await readBody(request);
  if ("refusal" in read) return oauthError(read.refusal.status, "invalid_request", read.refusal.message, origin);
  if ("ambiguous" in read) {
    return oauthError(400, "invalid_request", `${ambiguousName(read.ambiguous)} must appear once, with one value, in its exact spelling`, origin);
  }
  const body = read.params;
  const params = paramsFromSearch(body);
  const check = await validateAuthorize(env, params, resourceUrl(request));
  if ("error" in check) return oauthError(400, check.error, check.description, origin);

  // The approver picks the granted scope on the consent page (exactly one).
  // Anti-escalation: only an `admin` approver may grant the unrestricted
  // `admin` tier; a `content_admin` approver can only grant `content_admin`.
  // A plain (student) account can only grant `student` — authoring scopes a
  // client requested are downgraded server-side, so a student's connected
  // agent never sees more than their own study data.
  const requested = params.scope ? params.scope.split(/[\s+]/).filter(Boolean) : [];
  if (requested.length > 1 || (requested.length === 1 && !SUPPORTED_SCOPES.includes(requested[0]))) {
    return oauthError(400, "invalid_scope", `Request exactly one scope: ${SUPPORTED_SCOPES.join(", ")}`, origin);
  }
  const actor = await loadActorScope(env.DB, session.id, session.role).catch(() => null);
  let scope = requested[0] ?? (actor?.isStaff ? "content_admin" : "student");
  let downgraded = false;
  if (scope === "admin" && !actor?.isInstance) {
    return oauthError(403, "access_denied", "Only admins can grant full admin access", origin);
  }
  if (scope === "content_admin" && !actor?.isStaff) {
    scope = "student";
    downgraded = true;
  }

  // Typed confirmation for every scope issued to a host that is not
  // ours. The page asks the approver to type the host; enforcing it
  // HERE is what makes the ask real — a page is only a suggestion,
  // and the request that mints the token is this one.
  //
  // content_admin is not a lesser ask than admin (drafts and answer
  // keys across the instance), and student is not either (the
  // owner's notes, sessions and progress): leaving any scope to a
  // single click made the cheaper-looking consent the one worth
  // phishing for, with a spoofed client name doing the persuading.
  const redirectHost = redirectHostOf(params.redirectUri);
  if (!isOwnRedirectOrigin(env, params.redirectUri)) {
    const typed = (body.get("confirm_host") ?? "").trim().toLowerCase();
    if (!redirectHost || typed !== redirectHost.toLowerCase()) {
      const label = scope === "admin" ? "full admin access"
        : scope === "content_admin" ? "content-admin access (drafts and answer keys)"
        : "student access (your notes, sessions and progress)";
      return oauthError(400, "invalid_request", `Type "${redirectHost}" to confirm granting ${label} to an app on that host`, origin);
    }
  }

  const code = `osler_ac_${randomId(32)}`;
  const codeHash = await sha256B64Url(code);
  const coded = await insertUnlessDeleting((guard) =>
    env.DB.prepare(
      `INSERT INTO mcp_oauth_codes (code_hash, client_id, user_id, scope, redirect_uri, code_challenge, expires_at, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`,
    )
      .bind(...(guard
        ? [codeHash, params.clientId, session.id, scope, params.redirectUri, params.codeChallenge, host.now() + CODE_TTL_MS, host.now(), session.id]
        : [codeHash, params.clientId, session.id, scope, params.redirectUri, params.codeChallenge, host.now() + CODE_TTL_MS, host.now()]))
      .run());
  if (!coded) return oauthError(403, "access_denied", "This account is being deleted", origin);
  await host.auditLog(session.id, "mcp_oauth_authorize", null, { client_id: params.clientId, client_name: check.client_name, redirect_uri: params.redirectUri, redirect_host: redirectHost, scope, ...(downgraded ? { downgraded: true } : {}) });

  // Best-effort cleanup of this client's expired codes (one DELETE, immune to failure).
  void env.DB.prepare("DELETE FROM mcp_oauth_codes WHERE client_id = ? AND expires_at < ?").bind(params.clientId, host.now()).run().catch(() => undefined);

  const sep = params.redirectUri.includes("?") ? "&" : "?";
  return oauthJson({ redirect_to: `${params.redirectUri}${sep}code=${encodeURIComponent(code)}&state=${encodeURIComponent(params.state)}` }, 200, origin);
}

// ─── Token exchange ──────────────────────────────────────────────────────────

/**
 * POST /v1/mcp/oauth/token — the MCP client exchanges code + PKCE verifier
 * for a long-lived bearer (an api_tokens row, visible/revocable in the
 * admin panel like any manual token).
 */
export async function handleToken(request: Request, env: McpOAuthEnv, origin: string, ip: string, host: McpOAuthHost): Promise<Response> {
  if (!host.rateLimit(ip, "mcp:token")) return oauthError(429, "rate_limited", "Too many token requests", origin);
  // Denied exchanges are otherwise invisible in tail (no request detail is
  // logged), so warn with the failing branch and public identifiers only —
  // never the code or verifier.
  const deny = (status: number, error: string, description: string, reason: string, clientId = ""): Response => {
    console.warn(JSON.stringify({ level: "warn", msg: "mcp_token_denied", reason, client_id: clientId || undefined }));
    return oauthError(status, error, description, origin);
  };
  const read = await readBody(request);
  if ("refusal" in read) return deny(read.refusal.status, "invalid_request", read.refusal.message, "body_refusal");
  if ("ambiguous" in read) {
    return deny(400, "invalid_request", `${ambiguousName(read.ambiguous)} must appear once, with one value, in its exact spelling`, "ambiguous_param");
  }
  const body = read.params;
  if (body.get("grant_type") !== "authorization_code") {
    return deny(400, "unsupported_grant_type", "Only authorization_code is supported", "bad_grant_type");
  }
  const code = body.get("code") ?? "";
  const verifier = body.get("code_verifier") ?? "";
  const clientId = body.get("client_id") ?? "";
  const redirectUri = body.get("redirect_uri") ?? "";
  if (!code || !verifier || !clientId || !redirectUri) {
    return deny(400, "invalid_request", "code, code_verifier, client_id and redirect_uri are required", "missing_params", clientId);
  }
  // RFC 7636 section 4.1: the verifier is 43-128 unreserved characters.
  // The challenge is public (it rides the authorize URL), so a short
  // verifier is brute-forceable offline against it by anyone who
  // intercepts the code; refusing the shape here is what makes a
  // client generate a real one. Checked before the code is claimed,
  // so a malformed verifier does not burn a live code.
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    return deny(400, "invalid_request", "code_verifier must be 43-128 unreserved characters", "verifier_shape", clientId);
  }

  // Atomic single-use claim: the conditional UPDATE either claims the code
  // or finds it already used/expired — no double-spend window.
  const claimed = await env.DB.prepare(
    "UPDATE mcp_oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING client_id, user_id, scope, redirect_uri, code_challenge",
  )
    .bind(host.now(), await sha256B64Url(code), host.now())
    .first<any>();
  if (!claimed) return deny(400, "invalid_grant", "Code is invalid, expired, or already used", "claim_miss", clientId);
  if (claimed.client_id !== clientId || claimed.redirect_uri !== redirectUri) {
    return deny(400, "invalid_grant", "Code does not match this client or redirect_uri", "client_mismatch", clientId);
  }
  if ((await sha256B64Url(verifier)) !== claimed.code_challenge) {
    return deny(400, "invalid_grant", "PKCE verification failed", "pkce_mismatch", clientId);
  }

  // The approver's EFFECTIVE role: content_admin is stored as
  // role='student' plus a user_scopes row (roles.ts), and authorize
  // approved the grant under that effective role (the web session carries
  // it). Re-checking the raw column here refused every content_admin
  // exchange — fail-closed, but it made the consent page promise a grant
  // the token endpoint would never mint. A database that has not applied
  // the scopes migration has no such tier, so the column alone decides.
  let user: any;
  try {
    user = await env.DB.prepare(
      "SELECT id, role, (SELECT group_concat(scope) FROM user_scopes WHERE user_id = users.id) AS _scopes FROM users WHERE id = ?",
    ).bind(claimed.user_id).first<any>();
  } catch (error) {
    if (!/no such (table|column)/i.test(String(error))) throw error;
    user = await env.DB.prepare("SELECT id, role FROM users WHERE id = ?").bind(claimed.user_id).first<any>();
  }
  if (!user) {
    return deny(400, "invalid_grant", "Authorizing user no longer exists", "user_invalid", clientId);
  }
  const approverRole = effectiveRole(user.role, parseScopes(user._scopes));
  const approver = await loadActorScope(env.DB, user.id, approverRole).catch(() => null);
  // The granted scope was role-checked at authorize time; re-check here in
  // case the approver was demoted between approval and exchange, and distrust
  // any scope value outside the supported set. `student` is grantable by any
  // signed-in account; `content_admin` needs staff; `admin` needs admin.
  const grantedScope = String(claimed.scope ?? "content_admin");
  const staffScope = grantedScope === "content_admin" && !approver?.isStaff;
  if (!SUPPORTED_SCOPES.includes(grantedScope) || (grantedScope === "admin" && !approver?.isInstance) || staffScope) {
    return deny(400, "invalid_grant", "Granted scope is no longer valid for this user", "scope_invalid", clientId);
  }

  // Mint the api token (same table/format as manual tokens — mcp/auth.ts),
  // with an expiry: this token was created by a consent click, not by an
  // operator who meant to make a standing credential.
  const raw = randomId(32);
  const token = `osler_mcp_${raw}`;
  const client = await env.DB.prepare("SELECT client_name FROM mcp_oauth_clients WHERE client_id = ?").bind(claimed.client_id).first<any>();
  const expiresAt = host.now() + OAUTH_TOKEN_TTL_MS;
  const tokenHash = await sha256B64Url(token);
  const granted = await insertUnlessDeleting((guard) =>
    env.DB.prepare(
      `INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at, expires_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`,
    )
      .bind(...(guard
        ? [crypto.randomUUID(), user.id, oauthTokenName(client?.client_name), token.slice(0, "osler_mcp_".length + 6), tokenHash, grantedScope, host.now(), expiresAt, user.id]
        : [crypto.randomUUID(), user.id, oauthTokenName(client?.client_name), token.slice(0, "osler_mcp_".length + 6), tokenHash, grantedScope, host.now(), expiresAt]))
      .run());
  if (!granted) {
    return deny(400, "invalid_grant", "Authorizing user no longer exists", "deletion_intent", clientId);
  }
  await host.auditLog(user.id, "mcp_oauth_token_grant", null, { client_id: claimed.client_id, scope: grantedScope, redirect_uri: claimed.redirect_uri, expires_at: expiresAt });

  return oauthJson(
    {
      access_token: token,
      token_type: "Bearer",
      scope: grantedScope,
      expires_in: Math.floor(OAUTH_TOKEN_TTL_MS / 1000),
      // Expires like any OAuth token; revocable earlier from the admin panel.
    },
    200,
    origin,
  );
}
