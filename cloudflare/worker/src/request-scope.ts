/**
 * The request's scope, resolved once.
 *
 * This is the single call site the whole design leans on: the reader is turned
 * into a batch and a semester here, before any route runs, and every route
 * below consumes `env.COHORT` / `env.SEMESTER`. There is no host lookup and no
 * default cohort to fall back to, so a request with no cohort in the path and
 * no credential that carries one is refused rather than guessed.
 *
 * WHY ONE PLACE
 * An endpoint that resolves its own scope is how a guard becomes decoration.
 * `resolveRequestScope` is called once in `fetch`, its result is memoized on the
 * Request, and `src/__tests__/request-scope-guard.test.ts` fails if a route
 * comparison ever appears above the call or if a second call is added.
 *
 * IDENTITY IS NOT RE-RESOLVED
 * The identity comes from `requestReader` (pack-access.ts), which already
 * memoizes per Request and already answers "guest, media, session or nobody".
 * This module adds only what the scope needs on top: the memberships, the staff
 * grants, the semester pointer and the semester history, in ONE D1
 * statement.
 *
 * The credentials `requestReader` does not know — MCP API tokens, the realtime
 * ticket, the exam-asset ticket, support access tokens — are classified centrally in
 * `seam-identities.ts` (shape B): a valid one becomes the same account/guest
 * identity a session or guest credential becomes, and the batch is decided
 * here from memberships and grants, never inside the route. The one explicit
 * exemption is the MCP OAuth surface below: it mints identities and carries
 * none of its own.
 */

import type { Env } from "./env";
import { requestReader, type ContentReader } from "./pack-access";
import { classifySeamIdentity } from "./seam-identities";
import { rawBucket, scopedBucket, semesterScopedBucket, tenantPrefix, withCohort, type TenantEnv } from "./tenant";
import { accessSettings } from "./worker-plan";
import { adminWriteKind } from "./admin-cohort";
import type { AccessSettings } from "./access";
import { normalizeAccessPolicy, type AccessPolicy } from "./cohort-context";
import {
  normalizeCohortId,
  normalizeSemesterId,
  resolveCohortContext,
  scopeFromPath,
  pathWithoutCohort,
  type CohortRefusalCode,
  type CohortResolutionOk,
  type ReaderIdentity,
} from "./cohort-context";

/** API routes that answer without a scope. Everything else under `/v1/` needs
 *  one, and every path outside `/v1/` is the app shell or a static asset. */
const PUBLIC_API: RegExp[] = [
  /^\/v1\/health$/,
  // The guest picker's list: batches/semesters a guest may enter. It names
  // only listed, guest-open, active rows and grants nothing by itself —
  // minting still re-checks the claim in resolveGuestClaim.
  /^\/v1\/cohorts$/,
  /^\/v1\/config$/,
  // The documented public curriculum sheet. It is the same tree /v1/config
  // already embeds anonymously, so this exposes nothing new — without it
  // the public-metadata handler for the route was unreachable signed-out.
  /^\/v1\/curriculum$/,
  // No handler answers this yet: it is the declared-modules read the module
  // registry and the Instance Manager design name (scripts/modules/registry.mjs,
  // docs/cohort-native-schema.md §9), public by design because a module-id
  // list is what the app needs before anyone signs in. It stays listed so
  // the probe an older Instance Manager makes gets the auth gate's answer
  // rather than a scope refusal, and so the handler, when it lands, is born
  // public on purpose instead of by accident. Exact path only — a sibling
  // or child is an ordinary scoped path (pinned in request-scope.test.ts).
  /^\/v1\/instance\/modules$/,
  /^\/v1\/content-version$/,
  /^\/v1\/auth\//,
  // Both guest doors are pre-auth: `token` mints the credential and
  // `verify` is the Turnstile check a fresh guest passes to get one, so
  // neither caller holds an identity the seam could scope yet. The
  // handlers keep their own guards (rate limit, Turnstile, invite-mode
  // closure, guest-claim check). `renew` has no handler today — renewal
  // rides `token` — but stays listed so an older client naming it gets
  // the auth gate's answer rather than a scope refusal.
  /^\/v1\/guest\/(token|verify|renew)$/,
  /^\/v1\/webhooks\//,
  // The MCP OAuth surface, exempt explicitly: the token endpoint exchanges a
  // code + PKCE verifier for an identity and has none of its own to scope,
  // registration and the authorize redirect are anonymous by design, and
  // authorize-POST checks the web session itself. None of it touches
  // cohort-scoped state. The identity it mints — an api_tokens row — is
  // scoped by the seam when it is used at /v1/mcp (seam-identities.ts).
  /^\/v1\/mcp\/oauth\//,
  // Requesting access to a private instance is pre-auth by design — the
  // person asking has no identity to scope, and the row it writes grants
  // nothing. The exemption is safe only while the handler keeps all three
  // of its guards: the per-IP `access:request` rate limit, the Turnstile
  // check, and the uniform answer that never says whether the address is
  // already known. Remove one and this line has to go with it. (The exam
  // asset door is deliberately NOT here: its handler reads `env.CONTENT`
  // with database keys, so its ticket is classified as an account in
  // seam-identities.ts instead of exempted raw.)
  /^\/v1\/access\/request$/,
];

/**
 * Does this path answer without a cohort?
 *
 * The rule is deliberately about the PATH, not about whether a credential
 * happens to be present: a public route that later wants a scope asks for one
 * explicitly, and a scoped route can never become public by omitting a header.
 */
export function isPublicPath(pathname: string): boolean {
  const path = pathWithoutCohort(pathname);
  if (!path.startsWith("/v1/")) return true; // app shell, static assets, manifests
  return PUBLIC_API.some((re) => re.test(path));
}

/** `rate_limited` is the seam's own refusal, not a cohort resolution: the
 *  per-IP classification budget (seam-identities.ts) was spent before any
 *  identity work ran. */
export type ScopeRefusal = { ok: false; code: CohortRefusalCode | "rate_limited" };

export type RequestScope =
  | ScopeRefusal
  | { ok: true; kind: "public" }
  | { ok: true; kind: "scoped"; cohortId: string; semesterId: string | null; resolution: CohortResolutionOk; identity: ReaderIdentity };

const REFUSAL_STATUS: Record<ScopeRefusal["code"], number> = {
  rate_limited: 429,
  no_identity: 401,
  no_membership: 403,
  cohort_forbidden: 403,
  semester_forbidden: 403,
  cohort_unknown: 404,
  email_unverified: 403,
  policy_unavailable: 503,
  scope_unavailable: 503,
  workspace_required: 400,
  cohort_conflict: 400,
};

/** What a refused request is told. The code is the machine-readable half: a
 *  client branches on `email_unverified` to open the verification screen, and
 *  on the others to show "ask your admin" rather than a login form. */
export function refusalResponse(code: ScopeRefusal["code"], extraHeaders: Record<string, string> = {}): Response {
  const message =
    code === "no_identity" ? "This route needs a session or a guest credential"
    : code === "no_membership" ? "This account is not in a batch"
    : code === "cohort_forbidden" ? "You cannot open that batch"
    : code === "semester_forbidden" ? "You cannot open that semester"
    : code === "cohort_unknown" ? "No such batch"
    : code === "policy_unavailable" ? "This instance cannot read its access policy right now"
    : code === "scope_unavailable" ? "This instance cannot resolve your batch right now"
    : code === "workspace_required" ? "Name the batch workspace for this write (/c/<batch>/… or ?cohort=<batch>)"
    : code === "cohort_conflict" ? "The path and ?cohort= name different batches — name one workspace"
    : code === "rate_limited" ? "Too many requests"
    : "Verify your email address to continue";
  return new Response(JSON.stringify({ error: message, code }), {
    status: REFUSAL_STATUS[code],
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(code === "rate_limited" ? { "retry-after": "60" } : {}),
      ...extraHeaders,
    },
  });
}

/** The identity the scope needs, on top of what requestReader already knows. */
interface AccountScopeRows {
  memberships: { cohortId: string; role: "student" | "teacher"; isPrimary: boolean; semesterId: string | null }[];
  grants: { cohortId: string | null; role: "instance_admin" | "batch_admin" | "content_admin" }[];
  activeCohortId: string | null;
  activeSemesterId: string | null;
  semesterId: string | null;
  semesterHistory: string[];
  semesterCohorts: Record<string, string>;
  emailVerified: boolean;
}

/** The user/session fields a caller that already resolved the session holds.
 *  Passing them skips re-reading those two rows: `requireUser` returns
 *  `u.*` (semester pointer, email verification) and the session's active
 *  cohort, so reading them again in the scope read would be pure
 *  repetition on every scoped request. */
export interface KnownAccountFields {
  /** Must come from `requireUser` for this same user and session — these
   *  fields are trusted, not re-checked. */
  semesterId: string | null;
  emailVerified: boolean;
  activeCohortId: string | null;
  activeSemesterId?: string | null;
}

export interface LoadAccountScopeOptions {
  /** Memoize on this Request: the scope resolution and a handler that asks
   *  again (announcements, cohort/semester switches) share one read. The
   *  Request is the boundary — nothing is cached across requests, so a
   *  revoked grant still takes effect on the next one. */
  request?: Request;
  known?: KnownAccountFields;
}

const accountScopeCache = new WeakMap<Request, Map<string, { db: D1Database; resolved: Promise<AccountScopeRows> }>>();

export function loadAccountScope(
  env: Env,
  userId: string,
  sessionId: string | null,
  opts: LoadAccountScopeOptions = {},
): Promise<AccountScopeRows> {
  if (!opts.request) return readAccountScope(env, userId, sessionId, opts.known);
  let perRequest = accountScopeCache.get(opts.request);
  if (!perRequest) {
    perRequest = new Map();
    accountScopeCache.set(opts.request, perRequest);
  }
  const key = JSON.stringify([userId, sessionId]);
  const cached = perRequest.get(key);
  if (cached && cached.db === env.DB) return cached.resolved;
  const resolved = readAccountScope(env, userId, sessionId, opts.known);
  perRequest.set(key, { db: env.DB, resolved });
  // Evict a rejection: a transient D1 failure must not become this
  // request's permanent answer where a retry could succeed.
  resolved.catch(() => {
    if (perRequest.get(key)?.resolved === resolved) perRequest.delete(key);
  });
  return resolved;
}

async function readAccountScope(
  env: Env,
  userId: string,
  sessionId: string | null,
  known?: KnownAccountFields,
): Promise<AccountScopeRows> {
  // One statement for the whole identity. This ran as a batch of three
  // (memberships, grants, semester history) — five without a known session,
  // which re-read the user and session rows too — on EVERY scoped request,
  // so it was the most-executed read in the worker after the session check
  // itself. The UNION ALL branches return exactly the rows those statements
  // returned (same billed rows), tagged by source; the ORDER BY keeps the
  // membership order the batch guaranteed (primary, then joined, then id).
  // Nothing is cached across requests: a revoked grant or a left batch
  // still takes effect on the very next request.
  const build = (level: "full" | "pre-0073" | "pre-0070" | "pre-0059" | "legacy") => {
    const branches = [
      level === "legacy"
        ? `SELECT 'm' AS tag, cohort_id, role, 0 AS flag, NULL AS semester_id, 0 AS joined_at
             FROM user_cohorts WHERE user_id = ? AND left_at IS NULL`
        : `SELECT 'm' AS tag, cohort_id, role, is_primary AS flag,
                  ${level === "full" || level === "pre-0073" || level === "pre-0070" ? "semester_id" : "NULL AS semester_id"}, joined_at
             FROM user_cohorts WHERE user_id = ? AND left_at IS NULL`,
      `SELECT 'g', cohort_id, role, 0, ${level === "full" ? "semester_id" : "NULL"}, 0
         FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL`,
      level === "legacy"
        ? `SELECT 's', NULL, NULL, 0, semester_id, 0 FROM user_semesters WHERE user_id = ?`
        : `SELECT 's', s.cohort_id, NULL, 0, us.semester_id, 0 FROM user_semesters us
             LEFT JOIN semesters s ON s.id = us.semester_id WHERE us.user_id = ?`,
    ];
    const binds: string[] = [userId, userId, userId];
    if (!known) {
      branches.push(
        `SELECT 'u', NULL, NULL, (email_verified_at IS NOT NULL), semester_id, 0
           FROM users WHERE id = ?`,
        sessionId
          ? level === "full"
            ? `SELECT 'x', active_cohort_id, NULL, 0, active_semester_id, 0 FROM sessions WHERE id = ?`
            : `SELECT 'x', active_cohort_id, NULL, 0, NULL, 0 FROM sessions WHERE id = ?`
          : `SELECT 'x', NULL, NULL, 0, NULL, 0`,
      );
      binds.push(userId);
      if (sessionId) binds.push(sessionId);
    }
    const sql = `SELECT tag, cohort_id, role, flag, semester_id, joined_at FROM (
        ${branches.join("\n        UNION ALL\n        ")}
      ) ORDER BY CASE tag WHEN 'm' THEN 0 ELSE 1 END, flag DESC, joined_at, cohort_id`;
    return env.DB.prepare(sql).bind(...binds);
  };
  let rows: Record<string, unknown>[];
  try {
    rows = (await build("full").all<Record<string, unknown>>()).results ?? [];
  } catch (error) {
    // A database that has not applied 0059 has no per-membership semester
    // column; one that predates 0044 also has no is_primary/joined_at or
    // semesters table. Retry the same read at the older shape rather
    // than refusing every scoped request until migrations land.
    if (!/no such (column|table)/i.test(error instanceof Error ? error.message : String(error))) throw error;
    try {
      // Pre-0073: no staff_grants.semester_id yet; every grant reads
      // whole-batch, which is what its absence already meant.
      rows = (await build("pre-0073").all<Record<string, unknown>>()).results ?? [];
    } catch (preSemesterGrantError) {
      if (!/no such (column|table)/i.test(preSemesterGrantError instanceof Error ? preSemesterGrantError.message : String(preSemesterGrantError))) throw preSemesterGrantError;
      try {
      // Pre-0070: no sessions.active_semester_id yet. The switched-to
      // semester then lives only in the scoped URL, as before.
      rows = (await build("pre-0070").all<Record<string, unknown>>()).results ?? [];
    } catch (retryError) {
      if (!/no such (column|table)/i.test(retryError instanceof Error ? retryError.message : String(retryError))) throw retryError;
      try {
        rows = (await build("pre-0059").all<Record<string, unknown>>()).results ?? [];
      } catch (legacyError) {
        if (!/no such (column|table)/i.test(legacyError instanceof Error ? legacyError.message : String(legacyError))) throw legacyError;
        rows = (await build("legacy").all<Record<string, unknown>>()).results ?? [];
      }
      }
    }
  }
  const byTag = (tag: string) => rows.filter((r) => r.tag === tag);
  const userRow = byTag("u")[0] ?? {};
  const sessionRow = byTag("x")[0] ?? {};
  const semesterCohorts: Record<string, string> = {};
  for (const r of byTag("s")) {
    if (r.cohort_id) semesterCohorts[String(r.semester_id)] = String(r.cohort_id);
  }
  return {
    memberships: byTag("m").map((r) => ({
      cohortId: String(r.cohort_id),
      role: r.role === "teacher" ? "teacher" as const : "student" as const,
      isPrimary: Number(r.flag) === 1,
      semesterId: r.semester_id ? String(r.semester_id) : null,
    })),
    grants: byTag("g").map((r) => ({
      cohortId: r.cohort_id === null || r.cohort_id === undefined ? null : String(r.cohort_id),
      semesterId: r.semester_id === null || r.semester_id === undefined ? null : String(r.semester_id),
      role: (r.role === "instance_admin" || r.role === "batch_admin" ? r.role : "content_admin") as AccountScopeRows["grants"][number]["role"],
    })),
    activeCohortId: known ? known.activeCohortId : sessionRow.cohort_id ? String(sessionRow.cohort_id) : null,
    activeSemesterId: known ? known.activeSemesterId ?? null : sessionRow.semester_id ? String(sessionRow.semester_id) : null,
    semesterId: known ? known.semesterId : userRow.semester_id ? String(userRow.semester_id) : null,
    semesterHistory: byTag("s").map((r) => String(r.semester_id)),
    semesterCohorts,
    emailVerified: known ? known.emailVerified : Number(userRow.flag) === 1,
  };
}
/** The batch/semester a guest-mint body NAMES, strictly. Absent, null
 *  and "" name none (the client omits empty picks); every other present
 *  spelling must be a slug. A non-string or malformed name used to
 *  normalise to null and read as "named none", so the mint answered ok
 *  with a credential for the DEFAULT batch — or, for a semester, a
 *  batch-wide claim wider than the one asked for. */
export function parseGuestClaimNames(body: unknown):
  | { ok: true; namedCohort: string | null; namedSemester: string | null }
  | { ok: false; field: "cohort" | "semester" } {
  const r = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const named = (value: unknown, normalize: (v: unknown) => string | null) => {
    if (value === undefined || value === null || value === "") return { ok: true as const, value: null };
    const slug = normalize(value);
    return slug ? { ok: true as const, value: slug } : { ok: false as const, value: null };
  };
  const cohort = named(r.cohort, normalizeCohortId);
  if (!cohort.ok) return { ok: false, field: "cohort" };
  const semester = named(r.semester, normalizeSemesterId);
  if (!semester.ok) return { ok: false, field: "semester" };
  return { ok: true, namedCohort: cohort.value, namedSemester: semester.value };
}


/**
 * What a guest credential may be minted for.
 *
 * A guest credential names a batch and (when one was picked) a semester. Both
 * are claims the content gate trusts on their own, so both are checked HERE,
 * once, instead of at each endpoint that mints one.
 *
 * The batch is whatever the guest asked for, not the instance's own. The picker
 * exists for guests: on an instance that serves a whole college, the guest is
 * choosing which batch they belong to, and pinning them to one instance-wide
 * batch would mean a guest could only ever enter one. What closes a batch to
 * guests is `cohorts.guest_open`, which an admin sets — closing is the
 * exception, so the column defaults to open and a fresh instance has no batch
 * that silently refuses everyone.
 *
 * A claim the credential ALREADY carries is not re-read. It was checked when it
 * was minted, which is what a signed claim is for, and a weekly renewal must not
 * grow a D1 read; the same rule is why a closed batch keeps its existing guests
 * until their credential lapses, exactly as the instance-wide guest switch does.
 *
 * Naming none is not carrying one. A fresh guest who picks no batch is making
 * a first claim on the instance's own batch, so that batch is checked like a
 * named one — otherwise closing the default batch to guests could be undone
 * by omitting the field the picker would have sent.
 */
export async function resolveGuestClaim(
  env: Env,
  input: {
    /** The instance's own batch: what a guest gets when they name none. */
    instanceCohort: string;
    namedCohort: string | null;
    namedSemester: string | null;
    /** What the credential being renewed already carries. */
    carriedCohort: string | null;
    carriedSemester: string | null;
  },
): Promise<{ ok: true; cohort: string; semester: string | null } | { ok: false; code: "cohort_unknown" | "cohort_guest_closed" | "semester_unknown" }> {
  const cohort = input.namedCohort ?? input.carriedCohort ?? input.instanceCohort;
  const semester = input.namedSemester ?? input.carriedSemester;
  // New means "not the claim already carried", not "named": the unnamed
  // fall-through to the instance batch is a first mint, and only a carried
  // claim equal to the resolved batch renews without the registry read.
  const cohortIsNew = cohort !== input.carriedCohort;
  const semesterIsNew = !!input.namedSemester && input.namedSemester !== input.carriedSemester;
  if (!cohortIsNew && !semesterIsNew) return { ok: true, cohort, semester };

  // One read for both halves: the batch row, and the semester row when the
  // claim names a new one.
  const row = await env.DB.prepare(
    `SELECT c.id AS cohort_id, c.guest_open AS cohort_guest_open, c.status AS cohort_status,
            s.id AS semester_id, s.guest_open AS semester_guest_open, s.status AS semester_status
       FROM cohorts c
       LEFT JOIN semesters s ON s.cohort_id = c.id AND s.id = ?
      WHERE c.id = ?`,
  ).bind(semesterIsNew ? semester : null, cohort).first<{
    cohort_id: string; cohort_guest_open: number | null; cohort_status: string | null;
    semester_id: string | null; semester_guest_open: number | null; semester_status: string | null;
  }>();
  if (!row) return { ok: false, code: "cohort_unknown" };
  if (Number(row.cohort_guest_open) !== 1 || row.cohort_status !== "active") return { ok: false, code: "cohort_guest_closed" };
  if (semesterIsNew && (!row.semester_id || Number(row.semester_guest_open) !== 1 || row.semester_status !== "active")) {
    return { ok: false, code: "semester_unknown" };
  }
  return { ok: true, cohort, semester };
}

/** The session shape the scope reads: identity plus the user/session fields
 *  `loadAccountScope` would otherwise re-read (see KnownAccountFields). */
interface ScopeSession {
  user: { id: string; role: string; cohort_id?: string | null; semester_id?: string | null; email_verified_at?: number | null };
  sessionId: string;
  activeCohortId?: string | null;
  activeSemesterId?: string | null;
}

/** Memoized per Request: the scope is one answer, and a second caller gets the
 *  same promise rather than a second set of D1 reads. */
const scopeCache = new WeakMap<Request, Promise<RequestScope>>();

/**
 * Resolve the scope for one request. Call this exactly once, in `fetch`,
 * before any route comparison.
 */
export function resolveRequestScope(args: {
  request: Request;
  env: Env;
  url: URL;
  session: () => Promise<ScopeSession | null>;
}): Promise<RequestScope> {
  const cached = scopeCache.get(args.request);
  if (cached) return cached;
  const resolved = resolveScope(args).catch((error): RequestScope => {
    // A failure here used to answer `no_identity`, which is a 401 — so a
    // database that was missing a scope table told every signed-in reader they
    // were not signed in, and the app would show a login form to someone whose
    // session was perfectly good. A failure must read as a failure.
    console.error("scope resolution failed", { path: args.url.pathname, error: String(error) });
    return { ok: false, code: "scope_unavailable" };
  });
  scopeCache.set(args.request, resolved);
  return resolved;
}

/** An account identity with everything the resolution reads, in the one
 *  batched read — the same shape whether the account arrived by session, by
 *  MCP token or by realtime ticket. */
async function accountIdentity(
  env: Env,
  userId: string,
  sessionId: string | null,
  request: Request,
  session?: ScopeSession | null,
): Promise<ReaderIdentity> {
  const rows = await loadAccountScope(env, userId, sessionId, {
    request,
    // Only when the session row is this account's: a seam identity (MCP
    // token, ticket) has no session object here and reads them itself.
    known: session && session.user.id === userId && session.sessionId === sessionId
      ? {
          semesterId: session.user.semester_id ? session.user.semester_id : null,
          emailVerified: session.user.email_verified_at != null,
          activeCohortId: session.activeCohortId ?? null,
          activeSemesterId: session.activeSemesterId ?? null,
        }
      : undefined,
  });
  return {
    kind: "account",
    userId,
    memberships: rows.memberships,
    grants: rows.grants,
    activeCohortId: rows.activeCohortId,
    activeSemesterId: rows.activeSemesterId,
    semesterId: rows.semesterId,
    semesterHistory: rows.semesterHistory,
    semesterCohorts: rows.semesterCohorts,
    emailVerified: rows.emailVerified,
  };
}

async function resolveScope(args: {
  request: Request;
  env: Env;
  url: URL;
  session: () => Promise<ScopeSession | null>;
}): Promise<RequestScope> {
  const { request, env, url } = args;
  if (isPublicPath(url.pathname)) return { ok: true, kind: "public" };

  const requested = scopeFromPath(url.pathname);
  const reader: ContentReader = await requestReader({ request, env, url, session: args.session });

  let identity: ReaderIdentity;
  if (reader.kind === "guest" || reader.kind === "media") {
    identity = { kind: "guest", userId: null, guestCohortId: reader.cohort, guestSemesterId: reader.semester ?? null };
  } else if (reader.kind !== "anonymous") {
    // No catch: the reader already resolved through this session, so a throw
    // here is infrastructure, and the outer catch answers scope_unavailable.
    const session = await args.session();
    identity = await accountIdentity(env, reader.userId as string, session?.sessionId ?? null, request, session);
  } else {
    // Nobody the reader knows. The seam's own classifier (seam-identities.ts)
    // decides whether this request carries an MCP token, a realtime ticket
    // or a support token — centrally, bound to its door — and a valid one
    // becomes the same identity shape as above, so the batch is decided by
    // the one resolution below. `route-owned` binds no scope and lets the
    // route answer its own refusal to a caller who established nothing.
    const seam = await classifySeamIdentity({ request, env, url });
    if (!seam) return { ok: false, code: "no_identity" };
    if (seam.kind === "rate-limited") return { ok: false, code: "rate_limited" };
    if (seam.kind === "route-owned") return { ok: true, kind: "public" };
    identity =
      seam.kind === "guest"
        ? { kind: "guest", userId: null, guestCohortId: seam.cohortId, guestSemesterId: null }
        : await accountIdentity(env, seam.userId, seam.sessionId, request);
  }

  // Read here, not before the public check: a public route has no scope to
  // resolve, so it must not pay a database read — and must not fail because the
  // policy row is missing.
  const policy = await loadAccessPolicy(env);
  // A policy that cannot be read is a refusal, not a 500 and not a default.
  if (!policy) return { ok: false, code: "policy_unavailable" };
  // Staff surfaces bind a workspace at the seam, on every request —
  // reads and writes alike. The batch may be named by the path
  // (/c/<batch>/…) or, where the path names none, by ?cohort=<batch>;
  // either way it is only ever a selection among the caller's grants
  // (resolveCohortContext validates it), never a widening.
  //
  // One authority per request: a path batch beside a different
  // ?cohort= (including `all`) is a conflict, refused here rather
  // than letting the seam bind one batch while a handler reads the
  // other. An invalid selector (blank/malformed) refuses too — it
  // used to fall back to home and answer for a batch nobody named.
  //
  // ?cohort=all is a cross-batch READ view. An authoring write under
  // it has no single workspace to land in and refuses; a by-id
  // target write (its row names the batch) and an instance/people
  // write (no batch tree receives it) proceed — see adminWriteKind.
  const barePath = pathWithoutCohort(url.pathname);
  const isMcp = barePath === "/v1/mcp" || barePath.startsWith("/v1/mcp/");
  const isAdmin = barePath === "/v1/admin" || barePath.startsWith("/v1/admin/");
  const staffWorkspace = isMcp || isAdmin;
  const mutating = request.method !== "GET" && request.method !== "HEAD";
  const writeKind = isAdmin ? adminWriteKind(barePath) : null;
  const queryRaw = staffWorkspace ? url.searchParams.get("cohort") : null;
  const queryNamed = queryRaw === null ? null : queryRaw.trim().toLowerCase();
  if (staffWorkspace && requested.cohortId && queryNamed !== null && queryNamed !== requested.cohortId) {
    return { ok: false, code: "cohort_conflict" };
  }
  let queryCohort = "";
  if (staffWorkspace && !requested.cohortId && queryNamed !== null) {
    if (queryNamed === "all") {
      if (mutating && (isMcp || writeKind === "authoring")) {
        return { ok: false, code: "workspace_required" };
      }
    } else if (!normalizeCohortId(queryNamed)) {
      return { ok: false, code: "cohort_unknown" };
    } else {
      queryCohort = queryNamed;
    }
  }
  // A present-but-unusable path segment is a selector that named
  // nothing usable, not an absent one: scopeFromPath normalises
  // `/c/!!!/` and `/c/<batch>/s/!!!/` to null, which used to read as
  // pathless / batch-wide and answer for a workspace nobody named.
  const rawSegments = /^\/c\/([^/]+)(?:\/s\/([^/]+))?(?:\/|$)/.exec(url.pathname);
  if (rawSegments && !normalizeCohortId(rawSegments[1])) return { ok: false, code: "cohort_unknown" };
  if (rawSegments?.[2] && !normalizeSemesterId(rawSegments[2])) return { ok: false, code: "semester_forbidden" };
  const namedCohort = requested.cohortId ?? (queryCohort || null);
  // Phantom workspace: a global identity covers any cohort NAME, so
  // a typo'd selector used to bind a tenant prefix no batch owns and
  // writes landed there. A named batch the caller holds no grant or
  // membership in must exist in the registry. `shared` (the instance
  // library) and the legacy `default` are exempt; a database without
  // the registry table keeps the historical behaviour.
  if (staffWorkspace && namedCohort && namedCohort !== "shared" && namedCohort !== "default"
    && identity.kind === "account"
    && !(identity.grants ?? []).some((g) => g.cohortId === namedCohort)
    && !(identity.memberships ?? []).some((m) => m.cohortId === namedCohort)) {
    try {
      const row = await env.DB.prepare("SELECT id FROM cohorts WHERE id = ?").bind(namedCohort).first();
      if (!row) return { ok: false, code: "cohort_unknown" };
    } catch (error) {
      if (!/no such table:\s*cohorts\b/i.test(error instanceof Error ? error.message : String(error))) {
        return { ok: false, code: "scope_unavailable" };
      }
    }
  }
  // Phantom semester: the cohort half above, one level down. A global
  // or whole-batch identity covers any semester NAME, so
  // `/c/<batch>/s/<typo>/…` used to bind `tenants/<batch>/s/<typo>/`
  // and authoring writes landed in a slice no student can open. A
  // named semester must exist in the registry under the named batch,
  // unless the caller's own grant/membership/history already proves
  // that exact slice. `shared` and `default` get NO exemption here,
  // deliberately unlike the cohort check: the cohort exemption is
  // about a legacy batch row that may not exist, while a semester
  // selector is always a deliberate slice choice — `shared` is the
  // batch-wide library (a semester under it exists only if the
  // registry says so) and a typo'd semester under `default` is the
  // same phantom prefix as under any other batch. A database without
  // the registry table keeps the historical behaviour.
  if (staffWorkspace && namedCohort && requested.semesterId && identity.kind === "account"
    && !(identity.grants ?? []).some((g) => g.cohortId === namedCohort && g.semesterId === requested.semesterId)
    && !(identity.memberships ?? []).some((m) => m.cohortId === namedCohort && m.semesterId === requested.semesterId)
    && !((identity.semesterHistory ?? []).includes(requested.semesterId)
      && (!identity.semesterCohorts?.[requested.semesterId]
        || identity.semesterCohorts[requested.semesterId] === namedCohort))) {
    try {
      const row = await env.DB.prepare("SELECT id FROM semesters WHERE id = ? AND cohort_id = ?")
        .bind(requested.semesterId, namedCohort).first();
      if (!row) return { ok: false, code: "semester_forbidden" };
    } catch (error) {
      if (!/no such table:\s*semesters\b/i.test(error instanceof Error ? error.message : String(error))) {
        return { ok: false, code: "scope_unavailable" };
      }
    }
  }
  const resolution = resolveCohortContext({
    identity,
    policy,
    requested: namedCohort,
    requestedSemester: requested.semesterId,
    staffWorkspace,
    // Authoring writes require a selected workspace, home fallback
    // included. Target writes refuse only the shared fallback (their
    // row is the authority, but its bytes do not live in `shared`).
    // Instance writes and MCP (whose dispatcher gates per tool, so
    // pathless reads keep working) are exempt at the seam.
    requireExplicitWorkspace: mutating && writeKind === "authoring",
    requireWorkspace: mutating && isAdmin && writeKind !== "instance",
  });
  if (!resolution.ok) return { ok: false, code: resolution.code };

  // A path-named admin workspace confines the handlers that read
  // ?cohort= (lists narrow to the named batch instead of answering
  // cross-batch under a /c/<batch>/ URL). The conflict check above
  // proved no different selector is present to overwrite.
  if (isAdmin && requested.cohortId && queryRaw === null) {
    url.searchParams.set("cohort", requested.cohortId);
  }

  return {
    ok: true,
    kind: "scoped",
    cohortId: resolution.cohortId,
    semesterId: resolution.semesterId,
    resolution,
    identity,
  };
}

/**
 * Bind the scope into the environment, the same way the old chain bound the
 * host's cohort — except that the default cohort is now the empty string, which
 * no real cohort can equal. That is what removes the single-tenant escape hatch
 * structurally: every cohort gets a storage prefix (`tenants/<id>/`) and every
 * cache key a namespace, with no special case left to collapse.
 */
export function withScope<T extends { CONTENT?: R2Bucket }>(
  env: T,
  scope: { cohortId: string; semesterId: string | null; resolution?: { workspaceExplicit?: boolean; workspaceNamed?: boolean; workspaceSemesterNamed?: boolean; workspaceSemester?: string | null } },
): TenantEnv<T> & { SEMESTER: string | null; WORKSPACE_EXPLICIT?: boolean; WORKSPACE_NAMED?: boolean; WORKSPACE_SEMESTER_NAMED?: boolean; WORKSPACE_SEMESTER?: string | null } {
  const bound = withCohort(env, scope.cohortId, { defaultCohort: "", hosts: {}, ids: [scope.cohortId] });
  // `tenantPrefix` returns "" for an id it will not normalise. The scope's id is
  // already normalised by resolveCohortContext, so that cannot happen here — but
  // if it ever did, an empty prefix would mean UNSCOPED storage, which is the
  // one failure worth not risking. The fallback keeps the key scoped either way.
  const batchPrefix = tenantPrefix(scope.cohortId, { defaultCohort: "", hosts: {}, ids: [scope.cohortId] }) || `tenants/${scope.cohortId}/`;
  // Semester-scoped content lives under the semester prefix, and a read that
  // misses there falls back to the batch-wide object — the read clause is "this
  // semester OR the whole batch", answered by the key so a content request never
  // pays a D1 read for it. A refusal never reaches this layer: the scope was
  // resolved and enforced before any route ran.
  const content =
    env.CONTENT && scope.semesterId
      ? semesterScopedBucket(env.CONTENT, batchPrefix, `${batchPrefix}s/${scope.semesterId}/`)
      : bound.CONTENT;
  // The batch-wide view, for the one caller that has to see both prefixes at
  // once: the manifest builder, because a reader in a semester also sees the
  // batch-wide objects. Undefined when there is no semester — then CONTENT
  // already IS the batch-wide view.
  const shared = env.CONTENT && scope.semesterId ? scopedBucket(env.CONTENT, batchPrefix) : undefined;
  return {
    ...bound, CONTENT: content, CONTENT_SHARED: shared, SEMESTER: scope.semesterId,
    // MCP authoring reads this: a workspace nobody selected (global
    // staff fallen back to home/shared) must not silently receive
    // writes. Absent where no seam bound the scope (tests, cron).
    WORKSPACE_EXPLICIT: scope.resolution?.workspaceExplicit,
    WORKSPACE_NAMED: scope.resolution?.workspaceNamed,
    // A named semester confines the workspace to that slice; SEMESTER
    // alone cannot say so, because it also carries the reader's own
    // active/enrolled fallback in a batch-only workspace. The named
    // id rides apart so a later rebind to a row's slice keeps it.
    WORKSPACE_SEMESTER_NAMED: scope.resolution?.workspaceSemesterNamed,
    WORKSPACE_SEMESTER: scope.resolution?.workspaceSemesterNamed
      ? scope.resolution?.workspaceSemester ?? scope.semesterId
      : null,
  };
}

/**
 * Rebind an already-scoped env to a stored row's own (batch, semester).
 *
 * A by-id target write under the pathless/`?cohort=all` staff view
 * acts on a row whose bytes live under the ROW's prefix, while the
 * request bound the caller's home/active prefix: draft/asset writes
 * landed in the wrong tenant, unpublish deleted a same-named key in
 * the wrong tenant and left the pack live, delete orphaned the real
 * bytes. The row is the authority for its bytes, so byte actions
 * rebind — from the RAW bucket (`rawBucket` unwraps the scoped and
 * paid-guard views), never by wrapping the scoped view a second time.
 * Semester mismatch is the same bug one level down, so the row's
 * semester binds too (null = the batch-wide prefix). Callers must
 * already have authorised the row; this only aims the bytes.
 */
export function rebindScope<T extends { CONTENT?: R2Bucket; CONTENT_SHARED?: R2Bucket; WORKSPACE_NAMED?: boolean; WORKSPACE_SEMESTER_NAMED?: boolean; WORKSPACE_SEMESTER?: string | null }>(
  env: T,
  cohortId: string,
  semesterId: string | null,
): TenantEnv<T> & { SEMESTER: string | null; WORKSPACE_EXPLICIT?: boolean; WORKSPACE_NAMED?: boolean; WORKSPACE_SEMESTER_NAMED?: boolean; WORKSPACE_SEMESTER?: string | null } {
  // A hand-built host (direct handler tests, cron) hands over the raw
  // bucket with no bound cohort: its keys already are the row's keys,
  // and prefixing them would aim at a tenant nobody wrote. The seam
  // always binds a scoped view, so this never fires on a real request.
  if (env.CONTENT && rawBucket(env.CONTENT) === env.CONTENT && (env as { COHORT?: string }).COHORT === undefined) {
    return { ...env, SEMESTER: semesterId } as ReturnType<typeof rebindScope<T>>;
  }
  const raw = env.CONTENT ? { ...env, CONTENT: rawBucket(env.CONTENT), CONTENT_SHARED: undefined } : env;
  return withScope(raw, {
    cohortId,
    semesterId,
    resolution: {
      workspaceExplicit: true,
      workspaceNamed: env.WORKSPACE_NAMED,
      workspaceSemesterNamed: env.WORKSPACE_SEMESTER_NAMED,
      workspaceSemester: env.WORKSPACE_SEMESTER ?? null,
    },
  });
}

/**
 * The instance's access policy, from the one row that holds it.
 *
 * Cached per isolate for 30 seconds: the policy changes when an admin flips a
 * switch, and a request must not pay a D1 read for it every time. The cache is
 * deliberately short and there is no KV copy — a stale "guests closed" is
 * harmless, a stale "guests open" after the door was shut is not, and 30
 * seconds bounds both.
 */
type PolicyState = { policy: AccessPolicy; fromRow: boolean };
/** Keyed by the D1 binding itself: one binding per isolate in production,
 *  and a different database (a test fake, a second instance in one process)
 *  can never be answered from another database's row. The in-flight promise
 *  rides beside the entry so a cold-isolate burst — every scoped request
 *  reads the policy — shares one D1 read instead of one per request. A
 *  rejection is dropped on settle, never memoised: the next caller retries,
 *  exactly as before. */
const policyCache = new WeakMap<object, {
  entry?: PolicyState & { at: number };
  inFlight?: Promise<PolicyState>;
}>();
const POLICY_TTL_MS = 30_000;

async function loadPolicyState(env: Env, nowMs: number = Date.now()): Promise<PolicyState> {
  const slot = policyCache.get(env.DB) ?? {};
  if (slot.entry && nowMs - slot.entry.at < POLICY_TTL_MS) return slot.entry;
  if (slot.inFlight) return slot.inFlight;
  const inFlight = (async (): Promise<PolicyState> => {
    const row = await env.DB.prepare(
      "SELECT access_mode, guests, requests_open, require_email, require_email_verified, guest_renewal_days FROM instance_settings WHERE id = 1",
    ).first<Record<string, unknown>>();
    const state = { policy: normalizeAccessPolicy(row), fromRow: !!row };
    slot.entry = { ...state, at: nowMs };
    return state;
  })();
  slot.inFlight = inFlight;
  policyCache.set(env.DB, slot);
  const drop = () => { if (slot.inFlight === inFlight) slot.inFlight = undefined; };
  inFlight.then(drop, drop);
  return inFlight;
}

export async function loadAccessPolicy(env: Env, nowMs: number = Date.now()): Promise<AccessPolicy | null> {
  try {
    return (await loadPolicyState(env, nowMs)).policy;
  } catch {
    // The row could not be read. That is expected on a database that has not
    // applied this chain — the policy then lives where it always did, in the
    // worker plan — and a policy read that fails must never take the instance
    // down: this is on the path of every scoped request.
    return policyFromPlan();
  }
}

/**
 * The worker plan's access switches, in policy shape: what the operator
 * configured, used when the row cannot be read.
 *
 * Returns null when even the plan cannot be read, and then the caller REFUSES
 * rather than guessing. The one thing that must not happen is falling back to a
 * default that opens a door: "the policy is unreadable" is not "guests are
 * welcome".
 */
function policyFromPlan(): AccessPolicy | null {
  try {
    const plan = accessSettings();
    return {
      accessMode: plan.mode,
      guests: plan.guestsAllowed ? "open" : "closed",
      requestsOpen: plan.requestsOpen,
      requireEmail: plan.emailRequired,
      requireEmailVerified: false,
      guestRenewalDays: plan.guestRenewalDays,
    };
  } catch {
    return null;
  }
}

/**
 * The D1 row in the shape the access helpers already read.
 *
 * The field-by-field mapping, because the two shapes are not the same and a
 * silent mismatch here would be a guest door or an email requirement:
 *
 *   accessMode          → mode            ("open" | "invite")
 *   guests === "open"   → guestsAllowed
 *   requestsOpen        → requestsOpen
 *   requireEmail        → emailRequired
 *   guestRenewalDays    → guestRenewalDays
 *
 * `requireEmailVerified` has no counterpart on purpose: it is not an access
 * setting the helpers act on, it is the gate `resolveCohortContext` applies to a
 * signed-in account, and it is read from the policy directly.
 */
export function accessSettingsFrom(policy: AccessPolicy): AccessSettings {
  return {
    mode: policy.accessMode,
    guestsAllowed: policy.guests === "open",
    requestsOpen: policy.requestsOpen,
    emailRequired: policy.requireEmail,
    guestRenewalDays: policy.guestRenewalDays,
  };
}

/**
 * The one access policy, for the call sites that predate the row.
 *
 * PRECEDENCE: the `instance_settings` row wins, because that is the row an admin
 * actually edits; the worker plan covers an instance that has never had the row
 * written. Same rule as the rest of the design — one source of truth — and it is
 * the only place both sources are read, so there is nowhere else for them to
 * disagree.
 */
export async function loadAccessSettings(env: Env, nowMs: number = Date.now()): Promise<AccessSettings> {
  try {
    const state = await loadPolicyState(env, nowMs);
    return state.fromRow ? accessSettingsFrom(state.policy) : accessSettings();
  } catch {
    return accessSettings();
  }
}

