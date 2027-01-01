// ---------------------------------------------------------------------------
// Rate limiting and login lockout.
//
// Two mechanisms with different jobs. The in-memory limiter below is per
// isolate and therefore approximate: it smooths bursts and stops loops, and it
// is deliberately generous because a lecture hall leaves through one address.
// The D1-backed lockout is the one that resists distributed credential
// stuffing, because every isolate sees the same failure count.
// ---------------------------------------------------------------------------

import { RATE_LIMIT_MAX, windowStart, type RateLimitBucket } from "./rate-buckets";
import { planLimits } from "./plan-limits";
import { now } from "./core";
import type { Env } from "./env";



export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_BUCKETS = new Map<string, { count: number; expiresAt: number }>();
/**
 * Which rate-limit bucket an admin request spends.
 *
 * Bulk routes are inherently many requests — an auto-looper re-invokes a
 * budget-bounded run until it reports complete, which is 200+ calls for a large
 * folder on a Workers Free plan. Sharing the interactive `admin` bucket meant a
 * long import ate the operator's own budget and their clicks and page loads
 * started 429ing while a background job ran.
 *
 * Exported and pure so it can be pinned by a test: a regex typo here would
 * silently put every bulk loop back on the interactive budget, which is the
 * exact regression the split exists to prevent, and nothing else would notice.
 */
export function adminRateBucket(path: string): "admin" | "admin:bulk" {
  return /^\/v1\/admin\/content\/(adopt-folder|backfill|copy-prefix|gc-orphans|discard-staged|regenerate-manifest|verify-prefix|r2-delete-prefix|upload-multipart|upload-file|publish-staged|r2-rename-prefix)(\/|$|\?)/.test(path) ||
    // NOT \b: a hyphen is a non-word character, so `/^\/v1\/mcp\b/` also matches
    // `/v1/mcp-authorize` — the interactive OAuth page — and charged it to the
    // bulk bucket.
    /^\/v1\/mcp(\/|$|\?)/.test(path)
    ? "admin:bulk"
    : "admin";
}
/** Buckets whose ceiling is a security number, not a capacity one: brute-force
 *  resistance for login and registration, bot-check and credential mints, and
 *  the exam hall's per-user budget. A bigger Cloudflare plan does not make
 *  guessing cheaper or make one student's exam traffic safer to allow, so the
 *  plan multiplier leaves these exactly where they are. */
export const PLAN_FIXED_BUCKETS = new Set<RateLimitBucket>([
  "auth:login",
  "auth:register",
  "access:request",
  "auth:reset",
  "auth:code:request",
  "auth:code",
  "auth:google:start",
  "auth:google:consume",
  "auth:refresh",
  "guest",
  "guest:token",
  "media:token",
  "exam_user",
  "realtime_user",
  "account:export",
  "account:mutation",
  // AI ceilings stop a loop; they are not capacity, so a paid plan must not
  // widen them. The daily token allowance is the capacity knob.
  "ai:chat",
  "ai:chat:ip",
  "ai:key",
  // A voice session mint and an admin-assistant turn spend provider quota /
  // the instance AI allowance, not D1 capacity.
  "ai:voice",
  "ai:assistant",
  "ai:discover",
  // A PDF parse is CPU, not capacity: doubling it on paid doubles the most
  // expensive invocation a student can ask for.
  "pdf:text",
  "pdf:text_user",
  // Gemini proxy/live spend the caller's upstream quota and hold the
  // invocation open; the plan flag is about this account's D1/R2 budget, not
  // about how hard one user may lean on a provider key.
  "gemini:proxy",
  "gemini:proxy:ip",
  "push:test",
  // A D1-write ceiling, not capacity: a paid plan must not widen how
  // fast one account can burn rows through preference saves.
  "push:write",
  // Same D1-write reasoning as push:write.
  "plugin:data",
  "gemini:live",
  "gemini:live:ip",
  // OAuth client registration, authorize and token exchange mint
  // credentials; MCP token minting does the same. Credential surfaces never
  // widen with the plan.
  "mcp:register",
  "mcp:authorize",
  "mcp:token",
  "mcp_token_mint",
  // Support filing is a flood surface (a queue a human works through), and
  // the seam bucket charges pre-auth classification work.
  "ticket",
  "ticket_user",
  "seam:ticket",
]);
/** The ceiling for one bucket on this instance's plan. */
export function bucketCap(bucket: RateLimitBucket): number {
  const base = RATE_LIMIT_MAX[bucket];
  if (PLAN_FIXED_BUCKETS.has(bucket)) return base;
  return base * planLimits().rateMultiplier;
}
export function rateLimit(ip: string, bucket: RateLimitBucket): boolean {
  const ipKey = `ip:global:${ip}`;
  const bucketKey = `${bucket}:${ip}`;
  const t = now();
  let ipEntry = RATE_LIMIT_BUCKETS.get(ipKey);
  if (!ipEntry || ipEntry.expiresAt < t) ipEntry = { count: 0, expiresAt: t + RATE_LIMIT_WINDOW_MS };
  // The plan multiplier widens the CAPACITY buckets on a paid instance: those
  // ceilings exist to protect a free account's invocation and row budgets, and
  // a paid instance carries more of both. It never narrows anything, so a wrong
  // flag reading as free is the only failure mode, and that one is safe.
  const planMultiplier = planLimits().rateMultiplier;
  ipEntry.count += 1;
  RATE_LIMIT_BUCKETS.set(ipKey, ipEntry);
  if (ipEntry.count > RATE_LIMIT_MAX["ip:global"] * planMultiplier) return false;
  let entry = RATE_LIMIT_BUCKETS.get(bucketKey);
  if (!entry || entry.expiresAt < t) entry = { count: 0, expiresAt: t + RATE_LIMIT_WINDOW_MS };
  entry.count += 1;
  RATE_LIMIT_BUCKETS.set(bucketKey, entry);
  if (RATE_LIMIT_BUCKETS.size > RATE_LIMIT_MAX_ENTRIES) pruneRateLimitBuckets(t);
  return entry.count <= bucketCap(bucket);
}
/** Per-USER rate limit for authenticated routes. Same window/prune as
 *  rateLimit, but keyed on the user id so a NAT-shared exam hall can't
 *  starve itself: one student's burst never consumes another's budget.
 *  The caller should still apply a loose per-IP check for abuse. */
export function rateLimitUser(userId: string, bucket: RateLimitBucket): boolean {
  const key = `user:${bucket}:${userId}`;
  const t = now();
  let entry = RATE_LIMIT_BUCKETS.get(key);
  if (!entry || entry.expiresAt < t) entry = { count: 0, expiresAt: t + RATE_LIMIT_WINDOW_MS };
  entry.count += 1;
  RATE_LIMIT_BUCKETS.set(key, entry);
  if (RATE_LIMIT_BUCKETS.size > RATE_LIMIT_MAX_ENTRIES) pruneRateLimitBuckets(t);
  return entry.count <= bucketCap(bucket);
}
// ---------------------------------------------------------------------------
// The appeal: the only path in this file that spends a Durable Object request.
//
// `rateLimit` and `rateLimitUser` above are per isolate, so their ceiling is
// not the ceiling enforced — each isolate keeps its own map and a recycled
// instance forgets it. The appeal is how a call site asks the shared counter
// (rate-window.ts) what this caller's TRUE count is, and it runs ONLY after
// the local map has already refused the request. Normal traffic never reaches
// it, which is the whole point: the free plan allows 100,000 Durable Object
// requests a day across the account and the sync hub already spends some.
//
// Two properties keep that budget honest:
//   * a verdict is memoised, so a caller who is already over the line costs one
//     request for the rest of the window instead of one per request;
//   * the memo is per isolate, so a caller spread across N isolates can cost up
//     to N times as much. See the cost note on the TTLs below.
// ---------------------------------------------------------------------------

/** How long an "allowed" verdict is trusted. This is the number that bounds
 *  the cost of a hostile caller: someone hammering while still under the true
 *  ceiling is re-checked at most every two seconds, so one identity seen by
 *  one isolate costs at most 30 Durable Object requests per 60-second window,
 *  when that isolate also has local grace left. A "denied" verdict is held
 *  until the shared window ends. The isolate limiter is still authoritative
 *  about the hard outer IP limit and the local grace ceiling. */
export const RATE_LIMIT_APPEAL_ALLOW_TTL_MS = 2_000;
/** An "unavailable" verdict is re-tried this soon: fast enough that a blip
 *  does not stretch the local ceiling for long, slow enough that an outage
 *  costs at most 12 requests per window per identity instead of one per
 *  request. */
export const RATE_LIMIT_APPEAL_OUTAGE_TTL_MS = 5_000;
/** A Durable Object call that has not answered in this long is treated as an
 *  outage. The object is in the same colo and does three small SQL statements,
 *  so a healthy call is single-digit milliseconds; this rides out a cold start
 *  without holding a student's request open. */
export const RATE_LIMIT_APPEAL_TIMEOUT_MS = 100;
/** What the local ceiling becomes while the shared counter is unreachable.
 *
 *  FAILING OPEN IS NOT A FREE PASS: the local gate has already refused this
 *  request, so the appeal is an appeal, not the gate. Stretching the local
 *  ceiling by half lets a legitimate burst through a Cloudflare blip, while a
 *  caller who keeps going still hits a wall at 1.5x the configured ceiling on
 *  each isolate — exactly the behaviour this file had before the appeal
 *  existed, plus 50%. An outage therefore degrades the limiter to "advisory,
 *  as today"; it never turns into an unlimited window, and it never locks a
 *  student out of a route the local map would have let through. */
export const RATE_LIMIT_OUTAGE_GRACE = 1.5;

type AppealVerdict = "pending" | "allowed" | "denied" | "unavailable";
interface AppealMemo {
  verdict: AppealVerdict;
  until: number;
}
/** Verdicts keyed `${bucket}:${identity}`, per isolate. Bounded the same way
 *  the bucket map is: expired entries first, then oldest-inserted. */
export const RATE_LIMIT_APPEALS = new Map<string, AppealMemo>();
export const RATE_LIMIT_MAX_APPEALS = 20_000;

/** The shape of the binding, narrow enough that a test can pass a fake. */
export interface RateLimitWindowNamespace {
  getByName(name: string): { recordHit(windowMs: number): Promise<number> };
}
export interface RateLimitEnv {
  RATE_LIMIT_WINDOW?: RateLimitWindowNamespace;
}

/** The local count for this caller, including the request being decided
 *  (`rateLimit` increments before it checks). */
function currentCount(identity: string, bucket: RateLimitBucket, user: boolean): number {
  const key = user ? `user:${bucket}:${identity}` : `${bucket}:${identity}`;
  return RATE_LIMIT_BUCKETS.get(key)?.count ?? 0;
}

function memoizeAppeal(key: string, verdict: AppealVerdict, until: number, at: number): void {
  RATE_LIMIT_APPEALS.set(key, { verdict, until });
  if (RATE_LIMIT_APPEALS.size <= RATE_LIMIT_MAX_APPEALS) return;
  for (const [k, v] of RATE_LIMIT_APPEALS) {
    if (v.until <= at) RATE_LIMIT_APPEALS.delete(k);
  }
  if (RATE_LIMIT_APPEALS.size > RATE_LIMIT_MAX_APPEALS) {
    let i = 0;
    for (const k of RATE_LIMIT_APPEALS.keys()) {
      if (i >= 2000) break;
      RATE_LIMIT_APPEALS.delete(k);
      i += 1;
    }
  }
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("rate_limit_appeal_timeout")), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Ask the shared counter whether this caller is really over the line.
 * Answers `true` (serve the request) or `false` (429), never throws.
 */
export async function appealRateLimit(
  env: RateLimitEnv,
  identity: string,
  bucket: RateLimitBucket,
  localCount: number,
  cap: number,
  at: number = now(),
): Promise<boolean> {
  const namespace = env.RATE_LIMIT_WINDOW;
  // No binding → exactly today's behaviour: the local map is the only gate.
  if (!namespace) return false;
  const key = `${bucket}:${identity}`;
  const memo = RATE_LIMIT_APPEALS.get(key);
  if (memo && memo.until > at) {
    if (memo.verdict === "pending" || memo.verdict === "denied") return false;
    if (memo.verdict === "allowed") return true;
    return localCount <= cap * RATE_LIMIT_OUTAGE_GRACE;
  }
  // Claim the slot synchronously. Other requests in this isolate must neither
  // duplicate the RPC nor wait on I/O owned by this request's context.
  const pendingUntil = at + RATE_LIMIT_APPEAL_OUTAGE_TTL_MS;
  memoizeAppeal(key, "pending", pendingUntil, at);
  let count: number;
  try {
    count = await within(namespace.getByName(key).recordHit(RATE_LIMIT_WINDOW_MS), RATE_LIMIT_APPEAL_TIMEOUT_MS);
  } catch (err) {
    // Visible, and distinguishable from a granted appeal: a limiter that has
    // quietly gone advisory for hours is exactly what nobody notices.
    console.warn(JSON.stringify({
      event: "rate_limit_appeal_unavailable",
      bucket,
      reason: err instanceof Error ? err.message : String(err),
    }));
    memoizeAppeal(key, "unavailable", at + RATE_LIMIT_APPEAL_OUTAGE_TTL_MS, at);
    return localCount <= cap * RATE_LIMIT_OUTAGE_GRACE;
  }
  const allowed = count <= cap;
  memoizeAppeal(
    key,
    allowed ? "allowed" : "denied",
    allowed ? at + RATE_LIMIT_APPEAL_ALLOW_TTL_MS : windowStart(at, RATE_LIMIT_WINDOW_MS) + RATE_LIMIT_WINDOW_MS,
    at,
  );
  return allowed;
}

/**
 * The call site helper: spend the local budget, and appeal to the shared
 * counter only when the local budget is gone. With no binding configured this
 * returns exactly what `rateLimit`/`rateLimitUser` returned on their own, so
 * an instance that has not been migrated keeps today's behaviour byte for
 * byte.
 */
export async function allowWithAppeal(
  env: RateLimitEnv,
  identity: string,
  bucket: RateLimitBucket,
  opts?: { user?: boolean; at?: number },
): Promise<boolean> {
  const user = opts?.user === true;
  const underLocal = user ? rateLimitUser(identity, bucket) : rateLimit(identity, bucket);
  if (underLocal) return true;
  // The outer IP backstop was checked before (and instead of) the bucket.
  // A bucket-specific appeal cannot grant more budget at that outer gate.
  if (!user && (RATE_LIMIT_BUCKETS.get(`ip:global:${identity}`)?.count ?? 0) > bucketCap("ip:global")) return false;
  const localCount = currentCount(identity, bucket, user);
  const cap = bucketCap(bucket);
  // The object counts appeals, not requests. Even a successful shared verdict
  // may only grant the same finite grace as an unavailable object. Beyond it,
  // skip the RPC as well as the work the bucket was protecting.
  if (localCount > cap * RATE_LIMIT_OUTAGE_GRACE) return false;
  return appealRateLimit(env, identity, bucket, localCount, cap, opts?.at ?? now());
}

/** Entry ceiling for the in-memory rate-limit table, plus the cheap bounded
 * sweep that keeps it there. (The original sweep sorted the ENTIRE map —
 * O(n log n) — on every request once the table grew past its ceiling, which
 * serialized requests under exactly the burst it was meant to smooth over;
 * it now deletes already-expired buckets in a linear scan with no allocation,
 * falling back to evicting oldest-inserted keys since Map preserves insertion
 * order.)
 *
 * Sized for the shared-NAT target, not for one user. Every authenticated
 * request mints up to THREE entries for one person (ip:global, the route
 * bucket, and a per-user bucket), so a 200-student room behind a single
 * egress IP generates ~600 live entries from the IP and route buckets alone,
 * plus per-user keys. At the old 2000 the table crossed its ceiling on
 * essentially every burst, and the oldest-first fallback then deleted windows
 * that were still INSIDE their 60s, which silently disables rate limiting
 * precisely when a burst is happening. 20000 entries costs a few MB at worst
 * and lets a large cohort's windows expire on their own terms. */
export const RATE_LIMIT_MAX_ENTRIES = 20_000;
export function pruneRateLimitBuckets(t: number): void {
  if (RATE_LIMIT_BUCKETS.size <= RATE_LIMIT_MAX_ENTRIES) return;
  let removed = 0;
  for (const [key, entry] of RATE_LIMIT_BUCKETS) {
    if (entry.expiresAt < t) {
      RATE_LIMIT_BUCKETS.delete(key);
      removed += 1;
      if (removed >= 2000) break;
    }
  }
  if (RATE_LIMIT_BUCKETS.size > RATE_LIMIT_MAX_ENTRIES) {
    let i = 0;
    for (const key of RATE_LIMIT_BUCKETS.keys()) {
      if (i >= 2000) break;
      RATE_LIMIT_BUCKETS.delete(key);
      i += 1;
    }
  }
}
export const MAX_LOGIN_FAILURES = 8;
export const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
/** The longest identifier an account can have: a username caps at 32 chars
 *  and an email at 254 (`validUsername` / `validEmail`), so anything longer
 *  can never match an account. It is refused a lockout row rather than
 *  stored verbatim — the row is permanent until it locks, and one invented
 *  megabyte-long identifier per request was a way to grow the table (and
 *  the D1 write bill) with rows that protect nothing. The login route still
 *  answers it with the same generic refusal and dummy hash as any other
 *  unknown identifier; only the storage is skipped. */
export const MAX_LOGIN_IDENTIFIER_CHARS = 254;
/** The lockout row key for a RESOLVED account. Keying failures by the
 *  identifier as typed let one account be guessed at under each of its
 *  spellings in turn — username, then email, then case variants the
 *  lowercasing did not already fold — each with its own failure budget
 *  from the same IP. Once the account is resolved, its id is the only
 *  key; the typed identifier remains the key only for attempts that
 *  resolve to no account. The prefix keeps the two namespaces apart,
 *  so no username can spell another account's row. */
export function loginLockoutKeyForUser(userId: string): string {
  return `user:${userId}`;
}
export async function loginLockoutCheck(env: Env, identifier: string, ip: string): Promise<boolean> {
  if (identifier.length > MAX_LOGIN_IDENTIFIER_CHARS) return true;
  const row = await env.DB.prepare("SELECT locked_until FROM login_failures WHERE identifier = ? AND ip = ?")
    .bind(identifier.toLowerCase(), ip).first<{ locked_until: number | null }>();
  return !row?.locked_until || row.locked_until <= now();
}
export async function loginFailureRecord(env: Env, identifier: string, ip: string): Promise<void> {
  if (identifier.length > MAX_LOGIN_IDENTIFIER_CHARS) return;
  const key = identifier.toLowerCase();
  const t = now();
  await env.DB.prepare(`
    INSERT INTO login_failures (identifier, ip, failures, updated_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT (identifier, ip) DO UPDATE SET
      failures = CASE
        WHEN locked_until IS NOT NULL AND locked_until > ? THEN failures
        WHEN locked_until IS NOT NULL AND locked_until <= ? THEN 1
        ELSE failures + 1 END,
      locked_until = CASE
        WHEN locked_until IS NOT NULL AND locked_until > ? THEN locked_until
        ELSE CASE
          WHEN locked_until IS NOT NULL AND locked_until <= ? THEN NULL
          WHEN failures + 1 >= ? THEN ?
          ELSE NULL END END,
      updated_at = ?
  `).bind(key, ip, t, t, t, t, t, MAX_LOGIN_FAILURES, t + LOGIN_LOCKOUT_MS, t).run();
}
export async function loginFailureClear(env: Env, identifier: string, ip: string): Promise<void> {
  await env.DB.prepare("DELETE FROM login_failures WHERE identifier = ? AND ip = ?")
    .bind(identifier.toLowerCase(), ip).run();
}
