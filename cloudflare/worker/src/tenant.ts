/**
 * Cohorts — the tenant dimension inside one deployment.
 *
 * A deployment is one school: one Worker, one core database, one exams
 * database, one content bucket. A **cohort** is one batch inside it (2026,
 * 2027, …), and it is the unit everything a batch owns hangs off: its content
 * tree, its search slice, its question banks, its invites, its guest
 * credentials. Several years, each with several content types, is therefore
 * cohort × category — not a deployment per year.
 *
 * Three rules keep this cheap and keep the single-cohort instance byte-for-byte
 * unchanged:
 *
 * 1. **The default cohort is the instance.** `tenantPrefix()` returns "" for
 *    it, so every storage key, cache key and credential minted on today's
 *    instance stays exactly as it is. A cohort only ever adds a prefix.
 * 2. **The host is the only input.** The cohort is resolved once per request
 *    from the Host header, out of the same cached config read the plan flag
 *    already does, so a new cohort is a config row and not a deploy. An
 *    unmapped host resolves to the default cohort, which is the behaviour the
 *    instance has always had.
 * 3. **Isolation is decided in one place per surface.** Storage keys go
 *    through `scopedBucket`, credentials carry a cohort claim checked by
 *    `cohortClaimMatches`, and cache keys go through `cohortCacheKey`. Nothing
 *    else is allowed to build a tenant-scoped key by hand.
 */

export const DEFAULT_COHORT = "default";

/** Cohort ids become part of storage and cache keys, so they are constrained
 *  to what is unambiguous there: lowercase, digits and dashes. */
const COHORT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The instance config is the one document that must never be prefixed: it is
 *  the file that says which cohorts exist, so a cohort host reading its own
 *  prefix would find nothing and fall back to defaults — which is how
 *  invite-only would silently switch itself off on a subdomain. Everything
 *  else, including the curriculum doc, may be per cohort. */
const INSTANCE_KEY = /^_osler\.config\.json$/;

export interface CohortSettings {
  /** The cohort an unmapped host resolves to. `default` unless configured. */
  defaultCohort: string;
  /** Lowercased hostname → cohort id. */
  hosts: Record<string, string>;
  /** Every cohort id this instance knows, default first. Used by the cron
   *  sweep so a non-default cohort's index is refreshed like the others. */
  ids: string[];
}

export const EMPTY_COHORTS: CohortSettings = { defaultCohort: DEFAULT_COHORT, hosts: {}, ids: [DEFAULT_COHORT] };

export function normalizeHost(host: string): string {
  return (host || "").trim().toLowerCase().replace(/\.$/, "").replace(/:\d+$/, "");
}

/** A hostname that can actually arrive in a Host header. A config entry that
 *  cannot is dropped rather than kept as a mapping that never matches (and
 *  never explains itself). */
const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

export function normalizeCohort(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return COHORT_ID.test(id) ? id : null;
}

/**
 * Parse `worker.cohorts` out of the instance config.
 *
 * Every failure is a fallback, never a throw: an instance that has never
 * configured cohorts, or one with a typo in it, keeps working as the
 * single-cohort instance it was. That is the same rule invite-only mode
 * follows, and for the same reason — a config typo must not be able to lock a
 * running instance.
 */
export function parseCohortSettings(raw: unknown): CohortSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_COHORTS;
  const config = raw as { default?: unknown; hosts?: unknown };
  const defaultCohort = normalizeCohort(config.default) ?? DEFAULT_COHORT;
  const hosts: Record<string, string> = {};
  if (config.hosts && typeof config.hosts === "object" && !Array.isArray(config.hosts)) {
    for (const [rawHost, rawId] of Object.entries(config.hosts as Record<string, unknown>)) {
      const host = normalizeHost(rawHost);
      const id = normalizeCohort(rawId);
      if (!host || !HOSTNAME.test(host) || !id) continue;
      hosts[host] = id;
    }
  }
  const ids: string[] = [defaultCohort];
  for (const id of Object.values(hosts)) if (!ids.includes(id)) ids.push(id);
  return { defaultCohort, hosts, ids };
}

/**
 * The write-side twin of parseCohortSettings, for the config doors. The
 * reader drops a mapping it cannot use, so a typo'd host or cohort id saved
 * cleanly and that host served the default cohort instead. Absent/null
 * keeps the single-cohort default.
 */
export function validateCohortSettings(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["worker.cohorts must be an object"] };
  }
  const cohorts = raw as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(cohorts)) {
    if (!["default", "hosts"].includes(key)) {
      errors.push(`worker.cohorts.${key}: unknown field (known: default, hosts)`);
    }
  }
  if (cohorts.default !== undefined && normalizeCohort(cohorts.default) !== cohorts.default) {
    errors.push("worker.cohorts.default must be a cohort id (lowercase letters, digits and dashes)");
  }
  if (cohorts.hosts !== undefined) {
    if (!cohorts.hosts || typeof cohorts.hosts !== "object" || Array.isArray(cohorts.hosts)) {
      errors.push("worker.cohorts.hosts must be an object keyed by hostname");
    } else {
      for (const [host, id] of Object.entries(cohorts.hosts as Record<string, unknown>)) {
        if (normalizeHost(host) !== host || !HOSTNAME.test(host)) {
          errors.push(`worker.cohorts.hosts: ${JSON.stringify(host)} is not a bare lowercase hostname`);
        }
        if (normalizeCohort(id) !== id) {
          errors.push(`worker.cohorts.hosts[${JSON.stringify(host)}] must be a cohort id (lowercase letters, digits and dashes)`);
        }
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

/** The cohort a request host belongs to. An unmapped host is the default
 *  cohort — never an error, never an empty site. */
export function cohortForHost(host: string, settings: CohortSettings = EMPTY_COHORTS): string {
  return settings.hosts[normalizeHost(host)] ?? settings.defaultCohort;
}

/** The storage prefix for a cohort, or "" for the default one. */
export function tenantPrefix(cohort: string, settings: CohortSettings = EMPTY_COHORTS): string {
  const id = normalizeCohort(cohort) ?? settings.defaultCohort;
  return id === settings.defaultCohort ? "" : `tenants/${id}/`;
}

/**
 * Does a credential's cohort claim cover this request's cohort?
 *
 * A claim minted before cohorts existed carries no cohort, and means the
 * default cohort: those credentials keep working on the instance-wide content
 * they were issued for, and stop at any other cohort's door.
 */
export function cohortClaimMatches(claimed: string | null | undefined, current: string, defaultCohort: string = DEFAULT_COHORT): boolean {
  const claim = normalizeCohort(claimed) ?? defaultCohort;
  return claim === (normalizeCohort(current) ?? defaultCohort);
}

/**
 * May this identity be handed a credential stamped with the request's cohort?
 *
 * Minting re-stamps the cohort of the host that served the request onto the
 * credential, so the mint is the one place where a credential for one cohort
 * can become a credential for another. A student signed in to 2026 who asks a
 * 2027 host for a media token would otherwise be handed one that opens 2027 —
 * and the content gate accepts a media token on its cohort claim alone, so it
 * would never look at that student's cohort again. Same for a guest credential
 * renewed on the wrong host: a week-long credential, re-stamped.
 *
 * The rule is the one the content gate already applies, asked one step earlier:
 * staff read across cohorts, a guest belongs to the cohort it was minted for,
 * and a student belongs to the cohort on their account.
 */
export function mayMintForCohort(input: {
  staff: boolean;
  kind: "guest" | "session";
  /** The cohort the credential or the account already carries. Null means a
   *  credential minted before cohorts existed, which is the default cohort. */
  cohort: string | null | undefined;
  current: string;
  instanceDefault?: string;
}): boolean {
  const instanceDefault = input.instanceDefault ?? DEFAULT_COHORT;
  if (input.staff) return true;
  if (input.kind === "guest") return cohortClaimMatches(input.cohort, input.current, instanceDefault);
  return studentCohortAllowed(input.cohort, input.current, instanceDefault);
}

/**
 * The cohort part of a content search's WHERE clause.
 *
 * `GET /v1/search` reads the content registry by title, and the registry is
 * cohort-scoped: a row belongs to the cohort that published it. A student on
 * one cohort's host must not be able to enumerate another cohort's titles —
 * a pack title is content, and "2026 Final Exam" is a fact about a batch — so
 * the clause is added for students and only for students.
 *
 * Staff keep the cross-cohort view: they already read across cohorts through
 * the content gate, and the Content Studio is built around seeing everything.
 *
 * On the default cohort the clause is empty, so the query is exactly the one
 * this endpoint has always run. Every row an instance without cohorts writes
 * is `default`, so the answer is the same either way; the empty clause is
 * there so the default deployment's SQL does not change.
 */
export function contentSearchCohortScope(input: {
  staff: boolean;
  userCohort: string | null | undefined;
  current: string;
  instanceDefault?: string;
}): { clause: string; params: string[] } {
  const instanceDefault = input.instanceDefault ?? DEFAULT_COHORT;
  if (input.staff) return { clause: "", params: [] };
  const current = normalizeCohort(input.current) ?? instanceDefault;
  // A student whose cohort is not this host's cohort reads nothing here, the
  // same answer the content gate gives them.
  if (!studentCohortAllowed(input.userCohort, current, instanceDefault)) return { clause: " AND 0", params: [] };
  if (current === instanceDefault) return { clause: "", params: [] };
  return { clause: " AND cohort_id = ?", params: [current] };
}

/**
 * May a signed-in student read this request's content?
 *
 * On the default cohort the answer is yes for any student, which is exactly
 * what the content gate has always done and what keeps an instance that uses
 * `cohort_id` only for exam grouping working untouched. On a cohort host the
 * student's own cohort has to be that cohort. Staff roles are decided by the
 * caller, which owns the role table.
 */
export function studentCohortAllowed(userCohort: string | null | undefined, current: string, defaultCohort: string = DEFAULT_COHORT): boolean {
  if ((normalizeCohort(current) ?? defaultCohort) === defaultCohort) return true;
  return cohortClaimMatches(userCohort, current, defaultCohort);
}

/**
 * A bucket view scoped to one cohort.
 *
 * Every content key in the Worker is built by hand at the call site (there are
 * close to a hundred of them), so scoping them one by one would be a hundred
 * chances to miss one. Wrapping the binding instead means the handlers keep
 * writing `content-files/<category>/…` and cannot tell the difference: reads,
 * writes, deletes, listings and multipart uploads all go through the prefix,
 * and listings come back with the prefix stripped so the key parsing above
 * them keeps working.
 *
 * Instance-level documents (`_osler.*`) pass through unprefixed on purpose —
 * see INSTANCE_KEY.
 */
/** The unscoped binding under a scoped view. A by-id target write whose
 *  row lives in another batch than the request bound must rebind to the
 *  ROW's prefix (request-scope.ts `rebindScope`); wrapping the already
 *  scoped view again would prefix twice and write into a tenant nobody
 *  owns. The symbol is module-private: only `rawBucket` unwraps. */
const RAW_BUCKET = Symbol("osler.rawBucket");

export function rawBucket(bucket: R2Bucket): R2Bucket {
  let current: unknown = bucket;
  for (;;) {
    const raw = (current as Record<symbol, unknown> | null)?.[RAW_BUCKET];
    if (!raw || raw === current) return current as R2Bucket;
    current = raw;
  }
}

export function scopedBucket(bucket: R2Bucket, prefix: string): R2Bucket {
  if (!prefix) return bucket;
  const toKey = (key: string) => (INSTANCE_KEY.test(key) ? key : prefix + key);
  const fromKey = (key: string) => (key.startsWith(prefix) ? key.slice(prefix.length) : key);
  const stripKey = <T>(object: T): T => {
    const key = (object as { key?: unknown } | null)?.key;
    return typeof key === "string" ? ({ ...(object as object), key: fromKey(key) } as T) : object;
  };
  return new Proxy(bucket, {
    get(target, prop, receiver) {
      if (prop === RAW_BUCKET) return bucket;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      switch (prop) {
        case "get":
        case "head":
        case "put":
        case "createMultipartUpload":
        case "resumeMultipartUpload":
          return (key: string, ...rest: unknown[]) => value.call(target, toKey(key), ...rest);
        case "delete":
          return (keys: string | string[], ...rest: unknown[]) =>
            value.call(target, Array.isArray(keys) ? keys.map(toKey) : toKey(keys), ...rest);
        case "list": {
          return async (options: { prefix?: string } & Record<string, unknown> = {}) => {
            const listed = await value.call(target, { ...options, prefix: toKey(options.prefix ?? "") });
            return {
              ...listed,
              objects: (listed?.objects ?? []).map(stripKey),
              delimitedPrefixes: (listed?.delimitedPrefixes ?? []).map(fromKey),
            };
          };
        }
        default:
          return value.bind(target);
      }
    },
  });
}

/** The tenant-scoped view of the Worker environment. `COHORT` is the cohort
 *  this request belongs to; `COHORT_DEFAULT` is the instance's default, so a
 *  handler can tell "instance-wide content" from "a cohort's content" without
 *  another config read. */
export type TenantEnv<T> = T & { COHORT: string; COHORT_DEFAULT: string };

export function withCohort<T extends { CONTENT?: R2Bucket }>(env: T, cohort: string, settings: CohortSettings = EMPTY_COHORTS): TenantEnv<T> {
  const id = normalizeCohort(cohort) ?? settings.defaultCohort;
  const scoped = { ...env, COHORT: id, COHORT_DEFAULT: settings.defaultCohort } as TenantEnv<T>;
  const prefix = tenantPrefix(id, settings);
  if (prefix && env.CONTENT) scoped.CONTENT = scopedBucket(env.CONTENT, prefix);
  return scoped;
}

/**
 * The edge-cache key for a request path.
 *
 * Cache keys are built on a fixed internal origin, so the request's own host is
 * not part of them — two cohorts asking for the same manifest would otherwise
 * share one entry and one of them would be served the other's. The default
 * cohort keeps the bare path (so nothing already cached is stranded); every
 * other cohort gets its own namespace.
 */
export function cohortCacheKeyPath(pathAndQuery: string, cohort: string, defaultCohort: string = DEFAULT_COHORT, semester?: string | null): string {
  const id = normalizeCohort(cohort) ?? defaultCohort;
  const path = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  // A semester always names its batch, even when that batch is the default one.
  // The bare path is the legacy single-cohort namespace, and a semester does not
  // exist in that world — so there is nothing to collide with, and no reason to
  // keep a second "default" shape that only the new code would ever produce.
  const sem = typeof semester === "string" && semester ? semester : "";
  if (sem) return `/c/${id || DEFAULT_COHORT}/s/${sem}${path}`;
  if (id === defaultCohort) return pathAndQuery;
  return `/c/${id}${path}`;
}

/**
 * A bucket view for a semester inside a batch, with the batch-wide fallback.
 *
 * Semester-scoped content lives under `tenants/<batch>/s/<semester>/…` and
 * batch-wide content under `tenants/<batch>/…`. Two prefixes rather than one
 * because the read clause is "this semester OR the whole batch", and a content
 * request must not pay a D1 read to find out which: the key answers it.
 *
 * The fallback is for a MISS only. A read tries the semester prefix first and
 * asks the batch prefix only when the object is not there. A refusal never
 * reaches this layer at all — the scope is resolved and enforced before any
 * route runs — so "you may not have it" can never turn into "here is the
 * batch-wide one".
 *
 * Writes, deletes and listings stay on the semester prefix: content published
 * from a semester URL belongs to that semester, and deleting it must not reach
 * across into batch-wide material that a batch-level publish owns.
 */
export function semesterScopedBucket(bucket: R2Bucket, batchPrefix: string, semesterPrefix: string): R2Bucket {
  if (!semesterPrefix) return scopedBucket(bucket, batchPrefix);
  const semester = scopedBucket(bucket, semesterPrefix);
  const batch = scopedBucket(bucket, batchPrefix);
  // The semester this view is confined to, spelled in its own prefix
  // (`tenants/<batch>/s/<id>/`, or bare `s/<id>/` over a batch view).
  const relative = semesterPrefix.startsWith(batchPrefix)
    ? semesterPrefix.slice(batchPrefix.length)
    : semesterPrefix;
  const ownSemester = /^s\/([^/]+)\/$/.exec(relative)?.[1] ?? null;
  return new Proxy(semester, {
    get(target, prop, receiver) {
      if (prop === RAW_BUCKET) return bucket;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop === "get" || prop === "head") {
        return async (key: string, ...rest: unknown[]) => {
          const hit = await (value as (k: string, ...r: unknown[]) => Promise<unknown>)(key, ...rest);
          if (hit) return hit;
          // `s/<id>/…` is the semester namespace itself, never a
          // batch-wide key: falling back with it would read the named
          // semester's object, so a caller-supplied key (the bank
          // backfill pack source) could spell a sibling semester and
          // ride the fallback straight into it. Only this view's own
          // semester may be spelled out; every other `s/` key stops
          // at the semester prefix above.
          if ((key === "s" || key.startsWith("s/")) && key.split("/")[1] !== ownSemester) return null;
          const batchValue = Reflect.get(batch, prop) as (k: string, ...r: unknown[]) => Promise<unknown>;
          return batchValue.call(batch, key, ...rest);
        };
      }
      return value.bind(target);
    },
  });
}

/* ──────────────────────────── origins ──────────────────────────────────── */

/**
 * The origins this deployment answers to.
 *
 * One instance can now be reached on more than one hostname — a cohort's own
 * subdomain — and the Worker compares origins in five places: CORS, the OAuth
 * return URL, the Google error redirect, the Turnstile hostname and the static
 * OG image redirect. Each of those used to compare against one exact string.
 *
 * They compare against this set instead, and the comparison is exact string
 * equality on a normalized origin. Not a prefix, not a suffix, not a
 * `startsWith`: `https://d2027.example.com.evil.test` and
 * `https://xd2027.example.com` are different origins from
 * `https://d2027.example.com`, and the one place a sloppy match hands out
 * another cohort's session is exactly here.
 *
 * The set is closed. An origin that is not in it is refused, never admitted by
 * falling back to a default — the only exception is the deployment's own
 * primary origin, which is what the set is built around.
 */
export function normalizeOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.endsWith(".localhost");
  // The session bearer and the refresh token ride on every request, so a
  // public origin has to be https. Loopback keeps http so `wrangler dev` works.
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) return null;
  // An origin is scheme + host + port. A path, query or fragment means the
  // operator pasted a URL, and silently accepting it would make the comparison
  // depend on how it was typed.
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  return parsed.origin;
}

/** The allowed set: the deployment's primary origin plus any configured ones.
 *  Unusable entries are dropped rather than widened into something that
 *  matches more than they meant. */
export function allowedOriginSet(primary: unknown, extra: unknown = []): Set<string> {
  const set = new Set<string>();
  const first = normalizeOrigin(primary);
  if (first) set.add(first);
  if (Array.isArray(extra)) {
    for (const entry of extra) {
      const origin = normalizeOrigin(entry);
      if (origin) set.add(origin);
    }
  }
  return set;
}

/**
 * The write-side twin of allowedOriginSet's extra list, for the config
 * doors: an entry that is not an origin dropped out of the CORS set at
 * read time, so the cohort host it named was refused with no error at save.
 */
export function validateWorkerOrigins(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, errors: ["worker.origins must be a list of origins"] };
  const errors: string[] = [];
  for (const entry of raw) {
    // A trailing slash is a documented spelling the reader normalizes
    // deterministically; only an entry it drops outright refuses.
    if (normalizeOrigin(entry) === null) {
      errors.push(`worker.origins: ${JSON.stringify(entry)} is not an origin like "https://2027.example.com"`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

/** Exact membership. An empty set admits nothing: fail closed. */
export function originAllowed(origin: string, allowed: Set<string>): boolean {
  if (!origin || !allowed.size) return false;
  return allowed.has(origin);
}

/** The hostnames behind a set of origins, for checks that are host-shaped
 *  (Turnstile reports the hostname a challenge was solved on, not an origin). */
export function hostSetOf(allowed: Set<string>): Set<string> {
  const hosts = new Set<string>();
  for (const origin of allowed) {
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // normalizeOrigin already rejected these; nothing to add.
    }
  }
  return hosts;
}

/**
 * The origin a request is answered as, or "" when it must be refused.
 *
 * This is the one decision every origin check in the Worker funnels through,
 * so it lives here rather than in the handler: a browser origin is admitted
 * only by exact membership of the deployment's set, a request with no Origin
 * header keeps the primary origin it has always been answered as (server to
 * server: curl, a health check, a cron poke — there is no browser session to
 * protect), and everything else is refused rather than defaulted.
 */
export function admittedOrigin(originHeader: string | null, allowed: Set<string>, primary: string): string {
  const origin = (originHeader || "").trim();
  if (!origin) return primary || "";
  return originAllowed(origin, allowed) ? origin : "";
}

import type { Env } from "./env";

export function cohortOf(env: Env): string {
  return env.COHORT ?? DEFAULT_COHORT;
}
