// The Cloudflare plan the instance runs on, as declared by the osler config.
//
// Workers Free allows ~50 subrequests per invocation and 10ms of CPU; a paid
// plan allows ~1000 subrequests and 30s of CPU. Every bounded loop in the
// bulk surface draws from ONE per-invocation ledger, so the plan decides how
// much work a single invocation may do before it has to be re-invoked.
//
// The flag lives in `_osler.config.json` under `worker.paidPlan` — the same
// document the admin panel edits — so an instance owner can declare it
// without a redeploy. A missing, malformed or absent flag means FREE: the
// safe side of the cap.

/** Which per-invocation limits the worker sizes itself against. */
export type WorkerPlan = "free" | "paid";

/** The config document the flag is read from. */
export const PLAN_CONFIG_KEY = "_osler.config.json";

/** Subrequests a Workers Free invocation may make. */
export const FREE_SUBREQUEST_CAP = 50;

/** Subrequests a paid-plan invocation may make. */
export const PAID_SUBREQUEST_CAP = 1000;

/** How long a resolved plan stays valid before the config is re-read. */
const PLAN_TTL_MS = 60_000;

let cachedPlan: WorkerPlan = "free";
let cachedAt = 0;

/**
 * Read the plan out of a parsed config document.
 *
 * Only an explicit `true` counts: a missing section, a string, or any other
 * shape means the free-safe default. The flag declares a fact about the
 * Cloudflare account, so it has to be unambiguous — a typo must never buy a
 * bigger budget than the plan actually grants.
 */
export function planFromConfig(raw: unknown): WorkerPlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "free";
  const worker = (raw as { worker?: unknown }).worker;
  if (!worker || typeof worker !== "object" || Array.isArray(worker)) return "free";
  return (worker as { paidPlan?: unknown }).paidPlan === true ? "paid" : "free";
}

/** The plan this isolate last resolved (free until a config says otherwise). */
export function currentPlan(): WorkerPlan {
  return cachedPlan;
}

/**
 * Forget the cached plan so the next resolve re-reads the config.
 *
 * Called after the config is written: a toggle must take effect on the next
 * bulk call, not up to a minute later.
 */
export function invalidatePlan(): void {
  cachedAt = 0;
}

/**
 * Resolve the plan from the instance config, cached for a minute.
 *
 * The read is one R2 get. Caching keeps it off the hot path of every bulk
 * call — and off student traffic entirely, since only bulk callers resolve
 * it. A failed read keeps the last known plan: a transient R2 error must not
 * silently demote a paid instance to the free budget in the middle of an
 * import.
 */
export async function refreshPlan(env: { CONTENT?: R2Bucket }): Promise<WorkerPlan> {
  const now = Date.now();
  if (cachedAt && now - cachedAt < PLAN_TTL_MS) return cachedPlan;
  try {
    const obj = await env.CONTENT?.get(PLAN_CONFIG_KEY);
    // A document that exists but says nothing about the plan means FREE; only
    // a failed READ keeps the last known plan, because a transient R2 error
    // must not silently demote a paid instance to the free budget in the
    // middle of an import.
    cachedPlan = obj ? planFromConfig(JSON.parse(await obj.text())) : "free";
  } catch {
    // Keep the last known plan.
  }
  cachedAt = now;
  return cachedPlan;
}
