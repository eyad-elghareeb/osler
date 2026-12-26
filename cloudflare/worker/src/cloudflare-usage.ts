/**
 * Cloudflare account usage: the live GraphQL numbers, the R2 bucket walk and
 * the admin panel's read of both.
 *
 * Moved out of `index.ts` after the shared leaves it needed - `cohortOf`,
 * `percentile`, the edge-cache JSON pair and the daily ledger - went below the
 * seams. Nothing here touches product data: it reads Cloudflare's API and R2
 * metadata, and its only effect is a number an admin sees.
 *
 * The one cache in the file (`cfLiveCache`) is per-isolate and TTL'd; there is
 * no second copy, because a second copy would mean two panels disagreeing
 * about the same account's usage.
 */
import type { Env } from "./env";
import { now } from "./core";
import { json } from "./http";
import { cohortOf } from "./tenant";
import { measureR2Bytes } from "./r2-size";
import { fetchCfLiveSections, CF_SECTIONS_NONE, type CfLiveSections } from "./cloudflare-live";

export const CF_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
export const CF_LIVE_TTL_MS = 5 * 60 * 1000;
export const CF_GRAPHQL_TIMEOUT_MS = 8000;

export interface CfLiveUsage {
  connected: boolean;
  /** Isolate timestamp of the (possibly cached) live fetch, null when estimated. */
  at: number | null;
  workersRequestsToday: number | null;
  cpuP50Ms: number | null;
  r2ClassAOpsMonth: number | null;
  r2ClassBOpsMonth: number | null;
  r2Bytes: number | null;
  /** Real per-database file sizes (REST /d1/database list — needs the token
   *  to also carry D1 Read). Null when the query failed or the token lacks
   *  the permission. */
  d1Databases: D1DbUsage[] | null;
  /** The reads that are not quota gauges - D1 row metering, Worker errors,
   *  Turnstile outcomes and deployments. Each carries its own verdict so the
   *  panel can name the failure instead of showing a grey badge. */
  sections: CfLiveSections;
}

/**
 * Why the panel is (or is not) showing live numbers.
 *
 * The panel previously had a single boolean, so every distinct cause — a
 * typo in the account id, a missing secret, an expired token, a token
 * without Analytics:Read, a GraphQL error, a timeout — rendered as the same
 * "connect API for live data" badge. This is surfaced to the admin so the
 * next failure is self-diagnosing.
 */
export interface CfLiveDiag {
  /** Both CF_ACCOUNT_ID and an API token are present. */
  configured: boolean;
  accountConfigured: boolean;
  tokenConfigured: boolean;
  /** account id is present and the shape Cloudflare expects (32 hex). */
  accountIdValid: boolean | null;
  /** HTTP status from the probe, null when no request was made or it failed
   *  below the HTTP layer (timeout / network). */
  status: number | null;
  /** Human-readable cause, already phrased as the fix. */
  error: string | null;
}

export const CF_LIVE_NONE: CfLiveUsage = {
  connected: false, at: null, workersRequestsToday: null, cpuP50Ms: null,
  r2ClassAOpsMonth: null, r2ClassBOpsMonth: null, r2Bytes: null,
  d1Databases: null,
  // No token means every section reports `missing_token`, which is a
  // different sentence from "this Worker does not have that field yet".
  sections: CF_SECTIONS_NONE,
};
export let cfLiveCache: { at: number; data: { usage: CfLiveUsage; diag: CfLiveDiag } } | null = null;

/** Result of one Cloudflare API call: the payload plus WHY it failed.
 *  Previously both helpers collapsed every outcome to `null`, so a missing
 *  account id, a bad token (401), a token without the permission (403), a
 *  GraphQL error and a network timeout were indistinguishable. The admin
 *  panel could only say "connect API", leaving no way to tell a typo from
 *  a missing scope. The status/error pair makes the cause reportable. */
export interface CfCallResult<T> {
  data: T;
  /** HTTP status when the request completed, null on network/timeout. */
  status: number | null;
  /** Short machine-ish reason, safe to surface to an admin. */
  error: string | null;
}

export function cfCallFail<T>(error: string, status: number | null = null): CfCallResult<T> {
  return { data: null as T, status, error };
}

/** POST one GraphQL query. Never throws; reports the failure reason. */
export async function cfGraphql(token: string, query: string, variables: Record<string, unknown>): Promise<CfCallResult<any>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CF_GRAPHQL_TIMEOUT_MS);
  try {
    const res = await fetch(CF_GRAPHQL_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      redirect: "manual",
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const why = cfAuthHint(res.status);
      console.warn(`[cfGraphql] HTTP ${res.status}: ${res.statusText}`);
      return cfCallFail(why, res.status);
    }
    const body = (await res.json()) as { data?: any; errors?: Array<{ message?: string }> };
    if (!body) return cfCallFail("empty response body", res.status);
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      const message = body.errors.map((e) => e?.message).filter(Boolean).join("; ");
      console.warn("[cfGraphql] GraphQL errors:", message);
      // GraphQL can return partial data alongside errors; keep it but still
      // report the error so the panel can explain a half-live section.
      return { data: body.data ?? null, status: res.status, error: message || "graphql error" };
    }
    return { data: body.data ?? null, status: res.status, error: null };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.warn("[cfGraphql] Fetch error:", msg);
    return cfCallFail(/abort|timeout/i.test(msg) ? "request timed out" : `network error: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Turn a Cloudflare auth/permission status into an actionable hint. The
 *  panel shows this verbatim, so it names the fix, not the symptom. */
export function cfAuthHint(status: number): string {
  if (status === 401) return "API token is invalid or expired (HTTP 401) - re-issue it";
  if (status === 403) return "API token lacks the required read permission (HTTP 403) - add Account Analytics:Read, and D1:Read for measured storage";
  if (status === 400) return "Cloudflare rejected the request (HTTP 400) - check CF_ACCOUNT_ID is the 32-character account id";
  if (status === 404) return "account not found (HTTP 404) - check CF_ACCOUNT_ID";
  return `Cloudflare API returned HTTP ${status}`;
}

/** Per-database usage as the quota panel displays it. */
export interface D1DbUsage { name: string; role: string; bytes: number }

/** Role of a D1 database from its name (this instance's naming scheme:
 *  osler-cloud core, osler-sync-N pool shards, osler-telemetry). */
export function d1DbRole(name: string): string {
  if (/-sync-\d+$/.test(name)) return "sync";
  if (/telemetry/.test(name)) return "telemetry";
  return "core";
}

/** Real per-database sizes via the REST API — the same file_size numbers
 *  `wrangler d1 list` shows and the quantity the free-tier per-database
 *  storage ceiling bills. Null when the token lacks D1 Read. */
export async function cfD1Databases(token: string, account: string): Promise<CfCallResult<D1DbUsage[]>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CF_GRAPHQL_TIMEOUT_MS);
  try {
    // The free tier caps accounts at 10 D1 databases; per_page=100 covers
    // any realistic account in one request.
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database?per_page=100`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`[cfD1Databases] HTTP ${res.status}: ${res.statusText}`);
      return cfCallFail(cfAuthHint(res.status), res.status);
    }
    const body = await res.json() as { success?: boolean; result?: Array<{ name?: unknown; file_size?: unknown }> };
    if (!body?.success || !Array.isArray(body.result)) {
      return cfCallFail("unexpected response shape from the D1 database list", res.status);
    }
    const databases: D1DbUsage[] = [];
    for (const db of body.result) {
      const size = Number(db?.file_size);
      if (typeof db?.name === "string" && Number.isFinite(size) && size >= 0) {
        databases.push({ name: db.name, role: d1DbRole(db.name), bytes: size });
      }
    }
    if (!databases.length) return cfCallFail("account has no D1 databases", res.status);
    return { data: databases, status: res.status, error: null };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.warn("[cfD1Databases] Fetch error:", msg);
    return cfCallFail(/abort|timeout/i.test(msg) ? "request timed out" : `network error: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Classify an R2 GraphQL actionType into its billed op class. Deletes are
 *  free (excluded from both). Unknown actions land in Class A — the scarcer
 *  quota — so a new action type can only over-alert, never hide usage. */
export function r2ActionClass(action: unknown): "A" | "B" | "free" {
  const a = String(action ?? "").toLowerCase();
  if (a.includes("delete")) return "free";
  if (a.startsWith("get") || a.startsWith("head")) return "B";
  if (
    a.startsWith("put") || a.startsWith("post") || a.startsWith("copy") ||
    a.startsWith("upload") || a.startsWith("complete") || a.startsWith("abort") ||
    a.startsWith("list")
  ) return "A";
  return "A";
}


export async function fetchCfLiveUsage(
  env: Env,
  dayStartIso: string,
  monthStartIso: string,
  nowIso: string,
): Promise<{ usage: CfLiveUsage; diag: CfLiveDiag }> {
  const token = (
    env.CF_ANALYTICS_TOKEN ??
    env.CLOUDFLARE_API_TOKEN ??
    env.CF_API_TOKEN ??
    env.CLOUDFLARE_ANALYTICS_TOKEN ??
    ""
  ).trim();
  const account = (
    env.CF_ACCOUNT_ID ??
    env.CLOUDFLARE_ACCOUNT_ID ??
    ""
  ).trim();
  // Cloudflare account ids are exactly 32 lowercase hex characters. Checking
  // the shape locally means the most common setup mistake reports as a typo
  // instead of an opaque 400 from the API.
  const accountIdValid = account ? /^[0-9a-f]{32}$/i.test(account) : null;
  if (!token || !account) {
    return {
      usage: CF_LIVE_NONE,
      diag: {
        configured: false,
        accountConfigured: !!account,
        tokenConfigured: !!token,
        accountIdValid,
        status: null,
        error: !account
          ? "CF_ACCOUNT_ID is not set"
          : !token
            ? "CF_ANALYTICS_TOKEN is not set (add it with: wrangler secret put CF_ANALYTICS_TOKEN)"
            : null,
      },
    };
  }
  if (accountIdValid === false) {
    return {
      usage: CF_LIVE_NONE,
      diag: {
        configured: true,
        accountConfigured: true,
        tokenConfigured: true,
        accountIdValid,
        status: null,
        error: "CF_ACCOUNT_ID is not a 32-character hex account id - copy it from the Cloudflare dashboard sidebar",
      },
    };
  }
  const t = now();
  if (cfLiveCache && t - cfLiveCache.at < CF_LIVE_TTL_MS) return cfLiveCache.data;
  const bucket = (
    env.CF_R2_BUCKET ??
    env.CLOUDFLARE_R2_BUCKET ??
    env.R2_BUCKET ??
    ""
  ).trim() || "osler-content";
  const [inv, cpu, ops, stor, d1Dbs] = await Promise.all([
    cfGraphql(token,
      `query W($a: string!, $s: Time, $e: Time){viewer{accounts(filter:{accountTag:$a}){w:workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$s,datetime_leq:$e}){sum{requests errors}}}}}`,
      { a: account, s: dayStartIso, e: nowIso }),
    cfGraphql(token,
      `query C($a: string!, $s: Time, $e: Time){viewer{accounts(filter:{accountTag:$a}){c:workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$s,datetime_leq:$e}){quantiles{cpuTimeP50}}}}}`,
      { a: account, s: dayStartIso, e: nowIso }),
    cfGraphql(token,
      `query R($a: string!, $m: Time, $e: Time, $b: string){viewer{accounts(filter:{accountTag:$a}){r:r2OperationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$m,datetime_leq:$e,bucketName:$b}){sum{requests}dimensions{actionType}}}}}`,
      { a: account, m: monthStartIso, e: nowIso, b: bucket }),
    cfGraphql(token,
      `query S($a: string!, $w: Time, $e: Time, $b: string){viewer{accounts(filter:{accountTag:$a}){s:r2StorageAdaptiveGroups(limit:10000,filter:{datetime_geq:$w,datetime_leq:$e,bucketName:$b}){max{payloadSize}}}}}`,
      { a: account, w: new Date(t - 7 * 24 * 60 * 60 * 1000).toISOString(), e: nowIso, b: bucket }),
    cfD1Databases(token, account),
  ]);
  const out: CfLiveUsage = { ...CF_LIVE_NONE };
  // Every call reports its own failure reason; the first concrete one wins, so
  // a 403 on all four reads as "missing permission" rather than four
  // identical nulls. Order matters: the request-count query is the one an
  // admin is most likely to be missing permission for.
  let diagError: string | null = null;
  let diagStatus: number | null = null;
  // Record a failure even when the call returned partial data. GraphQL can
  // answer with usable numbers *and* an error; the numbers make `acct` truthy,
  // so an else-only check would discard the one diagnostic that explains a
  // half-live section.
  const noteFailure = (res: { status: number | null; error: string | null }) => {
    if (res.error && !diagError) { diagError = res.error; diagStatus = res.status; }
  };
  noteFailure(inv);
  noteFailure(cpu);
  noteFailure(ops);
  noteFailure(stor);
  noteFailure(d1Dbs);
  try {
    const acct = inv.data?.viewer?.accounts?.[0];
    if (acct) {
      out.connected = true;
      const rows = acct.w;
      if (Array.isArray(rows)) {
        if (rows.length === 0) {
          out.workersRequestsToday = 0;
        } else {
          const req = Number(rows[0]?.sum?.requests);
          if (Number.isFinite(req) && req >= 0) {
            out.workersRequestsToday = Math.round(req);
          }
        }
      }
    } else {
      noteFailure(inv);
    }
  } catch { /* estimated fallback */ }
  try {
    const acctC = cpu.data?.viewer?.accounts?.[0];
    if (acctC) {
      out.connected = true;
      const rows = acctC.c;
      if (Array.isArray(rows)) {
        if (rows.length === 0) {
          out.cpuP50Ms = 0;
        } else {
          const q = (rows[0]?.quantiles) ?? {};
          const p50 = Number(q?.cpuTimeP50);
          if (Number.isFinite(p50) && p50 >= 0) {
            out.cpuP50Ms = Math.round(p50 / 10) / 100;
          }
        }
      }
    } else {
      noteFailure(cpu);
    }
  } catch { /* estimated fallback */ }
  try {
    const acctR = ops.data?.viewer?.accounts?.[0];
    if (acctR) {
      out.connected = true;
      const groups = acctR.r;
      if (Array.isArray(groups)) {
        let a = 0, b = 0;
        for (const g of groups) {
          const n = Number(g?.sum?.requests);
          if (!Number.isFinite(n) || n < 0) continue;
          const cls = r2ActionClass(g?.dimensions?.actionType);
          if (cls === "A") a += n; else if (cls === "B") b += n;
        }
        out.r2ClassAOpsMonth = Math.round(a);
        out.r2ClassBOpsMonth = Math.round(b);
      }
    } else {
      // The one live query that had no else, so a failure here (schema drift
      // on r2OperationsAdaptiveGroups, or a bucket that no longer exists)
      // silently downgraded both R2 op counters with no diagnostic at all.
      noteFailure(ops);
    }
  } catch { /* estimated fallback */ }
  try {
    const acctS = stor.data?.viewer?.accounts?.[0];
    if (acctS) {
      out.connected = true;
      const groups = acctS.s;
      if (Array.isArray(groups)) {
        let best: number | null = null;
        for (const g of groups) {
          const v = Number(g?.max?.payloadSize);
          if (Number.isFinite(v) && v >= 0 && (best === null || v > best)) best = v;
        }
        if (best !== null) {
          out.r2Bytes = Math.round(best);
        } else if (groups.length === 0) {
          out.r2Bytes = 0;
        }
      }
    } else {
      noteFailure(stor);
    }
  } catch { /* estimated fallback */ }
  // D1 storage is a REST fetch, not GraphQL — the helper never throws, so a
  // plain null check degrades the section like every other live query.
  if (d1Dbs.data !== null) { out.d1Databases = d1Dbs.data; out.connected = true; }
  else noteFailure(d1Dbs);
  out.sections = await fetchCfLiveSections(env, {
    dayStartIso,
    // The D1 dataset filters on a Date, not a timestamp.
    dayStartDate: dayStartIso.slice(0, 10),
    nowIso,
  });
  out.at = t;
  const diag: CfLiveDiag = {
    configured: true,
    accountConfigured: true,
    tokenConfigured: true,
    accountIdValid,
    status: diagStatus,
    error: diagError,
  };
  // Cache only a clean fetch. A failure is usually a config or token problem
  // the admin is about to fix, and caching the diagnostic would keep showing
  // the stale reason for the full TTL after they do. Re-probing costs one
  // GraphQL round trip per panel load, which is what a failure already costs.
  if (!diagError) cfLiveCache = { at: t, data: { usage: out, diag } };
  return { usage: out, diag };}

/** Cache the expensive fallback (including a result too big to measure)
 * across short-lived quota-card response entries in this isolate. */
export const r2SizeCache = new Map<string, { at: number; bytes: number | null }>();
export async function r2BucketBytes(env: Env): Promise<number | null> {
  if (!env.CONTENT) return null;
  const cohort = cohortOf(env);
  const t = now();
  const cached = r2SizeCache.get(cohort);
  if (cached && t - cached.at < 300_000) return cached.bytes;
  const bytes = await measureR2Bytes(env.CONTENT).catch(() => null);
  r2SizeCache.delete(cohort);
  if (r2SizeCache.size >= 32) {
    const oldest = r2SizeCache.keys().next().value;
    if (oldest !== undefined) r2SizeCache.delete(oldest);
  }
  r2SizeCache.set(cohort, { at: t, bytes });
  return bytes;
}
