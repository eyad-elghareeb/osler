// ---------------------------------------------------------------------------
// HTTP plumbing: responses, CORS, logging, request bodies and origin checks.
//
// Every route in the Worker answers through `json()` and reads through one of
// the body helpers here, so the security headers, the CORS shape, the
// Server-Timing stamp and the body size caps exist once. A route that builds a
// Response by hand is how a header goes missing on exactly one endpoint.
// ---------------------------------------------------------------------------

import { SYNC_KINDS, RETIRED_SYNC_KINDS, gunzipBytesBounded } from "./sync-docs";
import { allowedOrigins } from "./worker-plan";
import { admittedOrigin, allowedOriginSet } from "./tenant";
import { clampInt } from "./r2-keys";
import { unb64url } from "./core";
import type { Env, Logger } from "./env";

/** A body the reader refused on purpose — duplicate key, case-variant
 *  known field, too large, too deep — as opposed to a body that merely
 *  failed to parse. The distinction is the whole point: an empty or
 *  malformed optional body may fall back to defaults, but a refusal
 *  names a field the caller sent and the route must not proceed as if
 *  it had never arrived. `{"category":"questions","category":"all"}`
 *  swallowed into `{}` reindexed every category; a publish body
 *  swallowed the same way published with default switches; a push
 *  unsubscribe swallowed into null deleted every subscription. Every
 *  catch around a body reader therefore rethrows this type (see
 *  bodyFallback / rethrowBodyRefusal), and the fetch entry answers it
 *  with its own status and message. */
export class BodyRefusalError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "BodyRefusalError";
    this.status = status;
  }
}
/** The catch handler for an optional body: empty/malformed falls back,
 *  a refusal rethrows. Use instead of `.catch(() => null)` / `({})`,
 *  which cannot tell the two apart. */
export function bodyFallback<T>(fallback: T): (error: unknown) => T {
  return (error) => {
    if (error instanceof BodyRefusalError) throw error;
    return fallback;
  };
}
/** Same rule inside a try/catch that has its own fallback assignment. */
export function rethrowBodyRefusal(error: unknown): void {
  if (error instanceof BodyRefusalError) throw error;
}

/** Read a request body as text, transparently decompressing gzip bodies
 *  (sent by the sync client when the payload is large enough to be worth it).
 *  `maxTextBytes` bounds the DECOMPRESSED size. */
export async function requestBodyText(request: Request, maxTextBytes: number): Promise<string> {
  const encoding = request.headers.get("content-encoding") ?? "";
  // Reject oversized bodies on Content-Length BEFORE buffering, so a huge
  // plain request never gets read into memory just to be thrown away. gzip is
  // non-expanding (compressed ≤ decompressed), so the same bound holds.
  const declaredLength = Number(request.headers.get("content-length") || "0");
  if (declaredLength > maxTextBytes) throw new BodyRefusalError("Request body is too large", 413);
  if (encoding.includes("gzip")) {
    // Stream rather than buffer: a chunked upload has no content-length to test
    // up front, and request.arrayBuffer() would pull the whole compressed body
    // into isolate memory before the size check could reject it.
    if (!request.body) return "";
    return await gunzipBytesBounded(request.body, maxTextBytes);
  }
  const body = request.body;
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxTextBytes) {
        try { await reader.cancel(); } catch {}
        throw new BodyRefusalError("Request body is too large", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
export async function readJson(request: Request): Promise<any> {
  return readJsonBody(request, 1_000_000);
}
/**
 * Body reader for user-facing routes, which returns null instead of throwing.
 *
 * readJson throws on a malformed body, and a route that lets that escape
 * reaches the top-level catch and answers 500. The user then sees "our servers
 * hiccuped" for what is purely a bad request — one that will fail identically
 * on every retry, which is the worst possible advice to give someone. Used by
 * the auth, account, guest and ticket routes (see audit:body-readers).
 *
 * Callers answer 400. The Google CALLBACK is deliberately not routed through
 * here: it is a browser navigation, so it cannot return a status body and
 * redirects to a failure page instead.
 */
export async function readBodyOrNull(request: Request): Promise<any | null> {
  try {
    return await readJson(request);
  } catch (error) {
    // Null means "no usable body, answer 400" — but a refusal already
    // knows exactly what to answer, and null would let optional-body
    // callers (push unsubscribe, email test, live token) proceed on
    // defaults the caller never chose.
    rethrowBodyRefusal(error);
    return null;
  }
}
/** Like readJson but with an explicit decompressed-size cap. Used by the sync
 *  PUT where gzip'd progress snapshots can legitimately exceed 1MB raw. */
export async function readJsonBody(request: Request, maxBytes: number): Promise<any> {
  const text = await bodyTextOrRefusal(request, maxBytes);
  try { return safeParseJSON(text, 32); } catch (e) { throw bodyParseError(e); }
}
/** requestBodyText, with the gzip path's plain size Error recast as
 *  the same typed refusal the plain path throws. */
async function bodyTextOrRefusal(request: Request, maxBytes: number): Promise<string> {
  try {
    return await requestBodyText(request, maxBytes);
  } catch (e) {
    if (e instanceof Error && /too large/i.test(e.message)) {
      throw new BodyRefusalError("Request body is too large", 413);
    }
    throw e;
  }
}
/** A duplicate-key refusal names the field so the caller can fix the
 *  body; every other parse failure stays the one generic message. */
function bodyParseError(e: unknown): Error {
  return e instanceof BodyRefusalError ? e : new Error("Invalid JSON body");
}
/** Like readJson but for large payloads — used by the file-upload endpoint
 *  where base64-encoded binary assets (PDFs, images, audio) routinely exceed
 *  the 1 MB default cap. Bounded by `maxBytes` so the Worker never buffers
 *  unbounded input. */
export async function readJsonLarge(request: Request, maxBytes = 30_000_000): Promise<any> {
  const text = await bodyTextOrRefusal(request, maxBytes);
  try { return safeParseJSON(text, 32); } catch (e) { throw bodyParseError(e); }
}
export function jsonDepth(text: string): number {
  let depth = 0, max = 0, inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
      if (depth > max) max = depth;
    } else if (ch === '}' || ch === ']') {
      depth--;
    }
  }
  return max;
}
/** The first key repeated inside one JSON object, or null when every
 *  object names each key once. `JSON.parse` reads a repeat
 *  last-value-wins, so `{"dryRun":true,"dryRun":false}` wrote while a
 *  caller — or an audit log reading the body first-value-wins —
 *  believed it was a rehearsal, and `{"cohort":"2026","cohort":"all"}`
 *  widened past the scope the first spelling named. No producer in
 *  this codebase can emit a repeat (`JSON.stringify` cannot), so any
 *  repeat, identical or not, is refused rather than guessed at.
 *  Escaped spellings decode before comparison (`"dry\u0052un"` is
 *  `dryRun`). Malformed text answers null: `JSON.parse` right after
 *  refuses it, and this scan must never invent a verdict on text that
 *  is not JSON. String values are skipped with `indexOf`, so a
 *  multi-megabyte base64 upload costs a native scan, not a JS loop. */
export function duplicateJsonKey(text: string): string | null {
  return scanJson(text)?.duplicate ?? null;
}
/** Body fields a reader looks up by exact spelling where ignoring a
 *  case variant widens, publishes, destroys or mis-scopes instead of
 *  merely failing: `{"DryRun":true}` wrote, `{"Cohort":"2026"}`
 *  answered unscoped, `{"Confirm":true}` never confirmed. Add a new
 *  consequential reader's field here: a name missing from the table
 *  only loses the refusal below, it never breaks the exact spelling.
 *  Deliberately not every field — content data and record-id maps
 *  legitimately carry unknown keys, including keys differing only by
 *  case, and those stay untouched. */
const KNOWN_FIELD_BY_LOWER = new Map(
  [
    "allowMove", "bodyUploadId", "cohort", "cohortId", "confirm",
    "continueToken", "dryRun", "examId", "expectedUpdatedAt", "force",
    "limit", "overwrite", "packUid", "publishImmediately", "role",
    "scope", "semesterId", "status", "subjectId", "undoGuard",
    "uploadId", "userId", "validateFirst",
  ].map((name) => [name.toLowerCase(), name] as const),
);
/** The canonical spelling of the first known field sent under a case
 *  variant, or null when every known field is exact. Same malformed-
 *  text contract as duplicateJsonKey. */
export function caseVariantJsonKey(text: string): string | null {
  return scanJson(text)?.variant?.canonical ?? null;
}
/** One pass answering the questions safeParseJSON asks — duplicate
 *  key, case-variant known field and nesting depth — or null on
 *  malformed text. The depth half used to be jsonDepth's
 *  char-by-char loop over the whole body: 83ms on a 29MB upload body
 *  where this scan, skipping string values with indexOf, measures
 *  1ms (round 82 bench, median of 5). The variant check is one map
 *  lookup per short key; longer keys (record ids) skip it. */
function scanJson(
  text: string,
): { duplicate: string | null; variant: { key: string; canonical: string } | null; depth: number } | null {
  type Frame = { object: true; keys: Set<string>; expectKey: boolean } | { object: false };
  const stack: Frame[] = [];
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      for (;;) {
        end = text.indexOf('"', end);
        if (end === -1) return null;
        let backslashes = 0;
        for (let k = end - 1; k > i && text[k] === "\\"; k--) backslashes++;
        if (backslashes % 2 === 0) break;
        end++;
      }
      const top = stack[stack.length - 1];
      if (top?.object && top.expectKey) {
        const raw = text.slice(i + 1, end);
        let key = raw;
        if (raw.includes("\\")) {
          try { key = JSON.parse(`"${raw}"`) as string; } catch { return null; }
        }
        if (top.keys.has(key)) return { duplicate: key, variant: null, depth };
        if (key.length <= 18) {
          const canonical = KNOWN_FIELD_BY_LOWER.get(key.toLowerCase());
          if (canonical !== undefined && canonical !== key) {
            return { duplicate: null, variant: { key, canonical }, depth };
          }
        }
        top.keys.add(key);
        top.expectKey = false;
      }
      i = end + 1;
    } else if (ch === "{") {
      stack.push({ object: true, keys: new Set(), expectKey: true });
      if (stack.length > depth) depth = stack.length;
      i++;
    } else if (ch === "[") {
      stack.push({ object: false });
      if (stack.length > depth) depth = stack.length;
      i++;
    } else if (ch === "}" || ch === "]") {
      if (!stack.length) return null;
      stack.pop();
      i++;
    } else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectKey = true;
      i++;
    } else {
      i++;
    }
  }
  return { duplicate: null, variant: null, depth };
}
export function safeParseJSON(text: string, maxDepth = 32): any {
  const scan = scanJson(text);
  if (scan && scan.depth > maxDepth) throw new BodyRefusalError("JSON is too deeply nested");
  const duplicate = scan?.duplicate ?? null;
  if (duplicate !== null) {
    const named = /^[A-Za-z0-9_$-]{1,64}$/.test(duplicate) ? ` "${duplicate}"` : "";
    throw new BodyRefusalError(`Duplicate JSON key${named} must appear once`);
  }
  const variant = scan?.variant ?? null;
  if (variant !== null) {
    // The canonical spelling comes from the table above, so it is
    // always safe to name; the sent spelling is echoed only when it
    // is plain ASCII, never raw caller bytes into an error/log.
    const sent = /^[A-Za-z0-9_$-]{1,64}$/.test(variant.key) ? `"${variant.key}" ` : "";
    throw new BodyRefusalError(`JSON key ${sent}must use its exact spelling "${variant.canonical}"`);
  }
  return JSON.parse(text);
}
export const s = {
  string: (v: unknown, opts?: { min?: number; max?: number }): v is string =>
    typeof v === "string" && (opts?.min === undefined || v.length >= opts.min) && (opts?.max === undefined || v.length <= opts.max),
  number: (v: unknown, opts?: { min?: number; max?: number }): v is number =>
    typeof v === "number" && !isNaN(v) && (opts?.min === undefined || v >= opts.min) && (opts?.max === undefined || v <= opts.max),
  email: (v: unknown): v is string =>
    typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254,
  oneOf: <T>(v: unknown, values: readonly T[]): v is T => values.includes(v as T),
  boolean: (v: unknown): v is boolean => typeof v === "boolean",
};
export interface ValidationRule {
  field: string;
  type: "string" | "number" | "email" | "boolean";
  required?: boolean;
  min?: number;
  max?: number;
  oneOf?: readonly unknown[];
}
export function validate(body: Record<string, unknown> | null | undefined, rules: ValidationRule[]): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!body || typeof body !== "object") return { valid: false, errors: ["Body must be a JSON object"] };
  for (const rule of rules) {
    const value = body[rule.field];
    if (value === undefined || value === null) {
      if (rule.required) errors.push(`${rule.field}: required`);
      continue;
    }
    if (rule.oneOf) {
      if (!s.oneOf(value, rule.oneOf)) errors.push(`${rule.field}: must be one of [${rule.oneOf.join(", ")}]`);
    } else if (rule.type === "email") {
      if (!s.email(value)) errors.push(`${rule.field}: invalid email`);
    } else if (rule.type === "string") {
      if (!s.string(value, { min: rule.min, max: rule.max })) errors.push(`${rule.field}: invalid string${rule.min !== undefined ? ` (min ${rule.min})` : ""}${rule.max !== undefined ? ` (max ${rule.max})` : ""}`);
    } else if (rule.type === "number") {
      if (!s.number(value, { min: rule.min, max: rule.max })) errors.push(`${rule.field}: invalid number${rule.min !== undefined ? ` (min ${rule.min})` : ""}${rule.max !== undefined ? ` (max ${rule.max})` : ""}`);
    } else if (rule.type === "boolean") {
      if (!s.boolean(value)) errors.push(`${rule.field}: must be a boolean`);
    }
  }
  return { valid: errors.length === 0, errors };
}
export function createLogger(_request?: Request, _ctx?: ExecutionContext): Logger {
  const requestId = crypto.randomUUID().slice(0, 8);
  const logFn = (level: string, msg: string, extra: Record<string, unknown> = {}) => {
    console.log(JSON.stringify({ level, msg, requestId, ...extra, timestamp: Date.now() }));
  };
  return {
    info: (msg, extra) => logFn("info", msg, extra),
    warn: (msg, extra) => logFn("warn", msg, extra),
    error: (msg, extra) => logFn("error", msg, extra),
    requestId,
    startedAt: Date.now(),
  };
}
/**
 * Stamp the Worker's own service time onto a response as `Server-Timing`.
 *
 * The client's own `performance.now()` around `fetch` cannot be trusted on a
 * phone: a backgrounded tab freezes timers, so a request that took 300ms
 * reports 180,000ms when the page is finally restored. That artifact is why
 * every endpoint on the live instance shows a p95 10-100x its p50, and why the
 * API-performance dashboard is unusable for finding real regressions. The
 * server's number has no such failure mode — it is what the dashboard should
 * chart, with the client number kept alongside it as the transport half.
 *
 * Re-wraps rather than mutates: `Response.headers` is immutable, and the body
 * is passed through as a stream so nothing is buffered.
 *
 * `origin`, when given, rewrites `access-control-allow-origin` to the current
 * request's origin. Edge-cache HITs are keyed on URL alone, so a cached entry
 * still carries the ACAO of whichever origin populated it — with a single
 * ALLOWED_ORIGIN that is always the same value, but rebuilding it keeps a
 * dev-origin (localhost) request from serving — or receiving — another
 * origin's header, and keeps a future multi-origin setup correct.
 */
export function stampServerTiming(res: Response, startedAt: number | undefined, cacheStatus?: string, origin?: string): Response {
  if (!startedAt && !origin) return res;
  const headers = new Headers(res.headers);
  if (startedAt) headers.set("server-timing", `app;dur=${Date.now() - startedAt}`);
  if (cacheStatus) headers.set("x-osler-cache", cacheStatus);
  if (origin) headers.set("access-control-allow-origin", origin);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
/** Swap the shared-cache directive on a response.
 *
 *  `cache.put` refuses a `Cache-Control: private` response — Cloudflare
 *  documents it as a 413 that resolves as an unhandled `undefined` — so a route
 *  that answers the browser with `private` and stores that same response stores
 *  nothing at all, silently, while its comments claim edge hits. The copy handed
 *  to the cache says `public`; the copy a browser receives says `private` again,
 *  because these URLs can carry a credential and nothing between the edge and
 *  the tab should keep them.
 *
 *  Returns the response unchanged when it carries no Cache-Control or already
 *  has the directive asked for. The body is passed through, so callers hand in a
 *  clone whenever they still need the original. */
export function recastCacheScope(response: Response, scope: "public" | "private"): Response {
  const cacheControl = response.headers.get("cache-control");
  if (!cacheControl) return response;
  const from = scope === "public" ? /\bprivate\b/ : /\bpublic\b/;
  if (!from.test(cacheControl)) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", cacheControl.replace(from, scope));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
/**
 * NOTE on the fourth argument: every call site passes the request's `Logger`,
 * not a plain options bag. That works because `Logger` carries exactly the two
 * fields read here — `requestId` and `startedAt` — so Server-Timing is stamped
 * on every json() response with no per-route wiring. Do not "clean up" a call
 * site by dropping the logger: the response would silently lose both headers.
 */
export function json(body: unknown, status = 200, origin = "", options: { cacheControl?: string; csp?: string; requestId?: string; startedAt?: number; retryAfterSec?: number } = {}): Response {
  const headers: Record<string, string> = responseHeaders(origin, options);
  if (options.csp) headers["content-security-policy"] = options.csp;
  return stampServerTiming(
    new Response(JSON.stringify(body), { status, headers }),
    options.startedAt,
  );
}
export function responseHeaders(origin: string, options: { cacheControl?: string; requestId?: string; retryAfterSec?: number } = {}): Record<string, string> {
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": options.cacheControl ?? "no-store",
    ...cors(origin),
  };
  if (options.requestId) headers["x-request-id"] = options.requestId;
  // Lets well-behaved clients back off with jitter instead of hammering a
  // hot bucket for the rest of the window (exam-herd 429 storms).
  if (options.retryAfterSec != null) headers["retry-after"] = String(Math.max(1, Math.floor(options.retryAfterSec)));
  return headers;
}
export function cors(origin: string): Record<string, string> {
  // Derive the per-kind OCC headers from SYNC_KINDS + RETIRED_SYNC_KINDS so a
  // newly added sync kind can never break the CORS preflight again (incident:
  // the hardcoded list missed x-sync-since-videos and every sync PUT carrying
  // it died at preflight, taking the whole sync cycle down with it).
  const allowHeaders = [
    "authorization",
    "content-type",
    "content-encoding",
    "if-none-match",
    "if-unmodified-since",
    "x-osler-realtime-conn",
    // The guest content credential rides as a request header on every
    // cross-origin content fetch (src/lib/osler/guest-credential.ts), and a
    // custom header always triggers a preflight. Missing from this list, the
    // browser refuses the request before it is sent: announcements and
    // notification settings stop working for everyone, and guest presence,
    // analytics and qbank stats silently never arrive. Nothing in the vitest
    // suite can see that, because no test runs a preflight.
    "x-osler-guest",
    "x-support-token",
    ...[...SYNC_KINDS, ...RETIRED_SYNC_KINDS].map((kind) => `x-sync-since-${kind}`),
  ].join(", ");
  return {
    // An empty allow-origin would be a *malformed* header — the browser
    // treats it as absent (it is), but strict tooling flags it and the 403
    // path below is precisely where origin is "". Omit instead of emitting.
    ...(origin ? { "access-control-allow-origin": origin } : {}),
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": allowHeaders,
    "access-control-expose-headers": "x-request-id, content-encoding, content-type, etag, server-timing, x-osler-cache, retry-after, x-osler-cohort",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}
/**
 * The origins a request may come from.
 *
 * Normally the deployment's configured set: its primary origin plus any cohort
 * hosts. Before the cached config read has landed in this isolate — and after a
 * failed one — the set is the primary origin alone, which is exactly the
 * single-origin behaviour every instance has had, so no request takes a
 * different branch while the config is still loading.
 */
export function requestOrigins(env: Env): Set<string> {
  const allowed = allowedOrigins();
  if (allowed.size) return allowed;
  return allowedOriginSet(env.ALLOWED_ORIGIN, []);
}
export function requestOrigin(request: Request, env: Env): string {
  // One rule for every origin check in this file: exact membership of the
  // deployment's own set, no Origin keeps the primary origin, anything else is
  // refused. See admittedOrigin in tenant.ts.
  return admittedOrigin(request.headers.get("origin"), requestOrigins(env), env.ALLOWED_ORIGIN || "");
}
/**
 * A public origin served over plain http is a misconfiguration: the session
 * bearer and the refresh token ride on every request. Refuse to serve until the
 * operator sets an https ALLOWED_ORIGIN. localhost is exempt so `wrangler dev`
 * keeps working.
 */
export function originConfigError(env: Env, request: Request): string | null {
  const allowed = (env.ALLOWED_ORIGIN || "").trim();
  if (!allowed) return "ALLOWED_ORIGIN is not set";
  let parsed: URL;
  try { parsed = new URL(allowed); } catch { return "ALLOWED_ORIGIN is not a valid URL"; }
  const host = parsed.hostname;
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.endsWith(".localhost");
  if (parsed.protocol !== "https:" && !local) return "ALLOWED_ORIGIN must use https for a public host";
  const requestHost = new URL(request.url).hostname;
  const loopbackRequest = requestHost === "localhost" || requestHost === "127.0.0.1" || requestHost === "::1" || requestHost === "[::1]" || requestHost.endsWith(".localhost");
  if (!env.GEMINI_ENCRYPTION_KEY && !loopbackRequest) return "GEMINI_ENCRYPTION_KEY is required outside local development";
  if (env.GEMINI_ENCRYPTION_KEY) {
    try {
      if (unb64url(env.GEMINI_ENCRYPTION_KEY).length < 32) return "GEMINI_ENCRYPTION_KEY must decode to at least 32 bytes";
    } catch {
      return "GEMINI_ENCRYPTION_KEY must be valid base64url";
    }
  }
  return null;
}
export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP")
    || request.headers.get("X-Real-IP")
    || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim()
    || "0.0.0.0";
}
const ADMIN_PAGE_LIMIT_MAX = 100;

export function clampPageSize(raw: string | null, fallback: number): number {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n < 1) return fallback;
  return clampInt(n, fallback, ADMIN_PAGE_LIMIT_MAX);
}
