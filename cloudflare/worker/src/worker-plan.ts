// ---------------------------------------------------------------------------
// Plan-aware budget sizing.
//
// Historically the only paid-plan signal was a wrangler [vars] number
// (`BULK_OP_BUDGET`), which meant an operator had to redeploy the Worker to
// unlock the larger per-invocation subrequest ledger. The instance config in
// R2 already has an allowlisted `worker` section, so `worker.paidPlan: true`
// can size the ledger at runtime — no redeploy, and free instances stay on
// the free-safe 40-op budget.
//
// The explicit numeric var still wins when present (it is the documented
// override for tuning), but is clamped to 900: above ~1000 subrequests a paid
// invocation can die mid-loop, which is worse than converging over two runs.
// ---------------------------------------------------------------------------

import { clearWorkerConfigMemo, coalesce, readConfigForRequest } from "./caching";
import { ACCESS_OPEN, parseAccessSettings, type AccessSettings } from "./access";
import { EMPTY_COHORTS, allowedOriginSet, parseCohortSettings, validateCohortSettings, validateWorkerOrigins, type CohortSettings } from "./tenant";
import { EMPTY_BILLING, parseBillingSettings, validateBillingSettings, type BillingSettings } from "./entitlements";
import { DEFAULT_PLUGIN_SETTINGS, parsePluginSettings, validatePluginSettings, type PluginPlatformSettings } from "./plugin-platform";
import {
  categoryEnabledIn,
  engineEnabledIn,
  parseEngineSettings,
  validateEngineSettings,
  type EngineId,
  type EngineSettings,
} from "./engine-gate";

export interface PlanEnv {
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
  COHORT?: string;
  SEMESTER?: string | null;
  BULK_OP_BUDGET?: string | number;
  /** The deployment's primary origin. The allowed-origin set is built around
   *  it, so it has to be visible to the cached read. */
  ALLOWED_ORIGIN?: string;
}

export const FREE_SAFE_BUDGET = 40;
export const PAID_BUDGET = 900;
export const MAX_BUDGET = 900;
const PLAN_TTL_MS = 60_000;
const PLAN_FAILURE_RETRY_MS = 5_000;
let retryPlanAt = 0;

let planMemory: { paid: boolean; guestEpoch: number; access: AccessSettings; cohorts: CohortSettings; origins: Set<string>; emailProvider: EmailProviderChoice | null; billing: BillingSettings; engines: EngineSettings; plugins: PluginPlatformSettings; at: number } | null = null;

/** The engine toggles before the first config read — the defaults, so an
 *  instance is never briefly missing a surface it has always had. */
const DEFAULT_ENGINES: EngineSettings = parseEngineSettings(null);

/** The delivery provider an operator has chosen, or null for "whatever is
 *  configured". Kept as the literal strings the email module understands. */
export type EmailProviderChoice = "cloudflare" | "binding" | "relay" | "resend";

/**
 * Read `worker.email.provider` from the instance config.
 *
 * Unset is the important case: it means the precedence the code has always
 * used (a configured Cloudflare binding first, then the relay, then Resend), so
 * an instance that never sets this key takes exactly the path it took before
 * the key existed. An unrecognized value is also "unset" — a typo must not
 * silently pick a provider, the same rule invite mode and the cohort map
 * follow.
 */
export function parseEmailProvider(raw: unknown): EmailProviderChoice | null {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).provider : raw;
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  return name === "cloudflare" || name === "binding" || name === "relay" || name === "resend" ? name : null;
}

/**
 * The write-side check for the sections refreshWorkerPlan reads, for the
 * two config doors (admin PUT, MCP update_config). `ai` and `worker.access`
 * have their own validators; this covers the rest of the same document,
 * whose readers are all lenient by design: `paidPlan: "true"` read as a
 * free instance, a `guestEpoch` that is not a whole number read as epoch
 * 0/1 and quietly un-revoked every guest credential, and billing, cohort,
 * origin and engine entries the parsers drop or rewrite (see each
 * validator). Absent sections keep their defaults; unknown `worker` keys
 * are left alone for the sections other validators own.
 */
export function validateInstanceConfig(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["config must be an object"] };
  }
  const config = raw as Record<string, unknown>;
  const errors: string[] = [];
  const worker = config.worker;
  if (worker !== undefined) {
    if (!worker || typeof worker !== "object" || Array.isArray(worker)) {
      errors.push("worker must be an object");
    } else {
      const section = worker as Record<string, unknown>;
      if (section.paidPlan !== undefined && typeof section.paidPlan !== "boolean") {
        errors.push("worker.paidPlan must be true or false");
      }
      if (
        section.guestEpoch !== undefined &&
        (typeof section.guestEpoch !== "number" || !Number.isSafeInteger(section.guestEpoch) || section.guestEpoch < 0)
      ) {
        errors.push("worker.guestEpoch must be a whole number of at least 0");
      }
      for (const verdict of [
        validatePluginSettings(section.plugins),
        validateBillingSettings(section.billing),
        validateCohortSettings(section.cohorts),
        validateWorkerOrigins(section.origins),
      ]) {
        if (!verdict.ok) errors.push(...verdict.errors);
      }
    }
  }
  const engines = validateEngineSettings(config.engines);
  if (!engines.ok) errors.push(...engines.errors);
  return errors.length ? { ok: false, errors } : { ok: true };
}

let planGeneration = 0;

/** Refresh the cached plan flag from admin config. Call once per request
 *  (await it early in the fetch handler); the TTL keeps it to one read/minute
 *  per isolate, and coalescing keeps a cold-isolate burst to one read total
 *  instead of one per concurrent request. */
export async function refreshWorkerPlan(env: PlanEnv): Promise<void> {
  const now = Date.now();
  if (planMemory && (now < retryPlanAt || now - planMemory.at < PLAN_TTL_MS)) return;
  const generation = planGeneration;
  return coalesce(`worker-plan|g${generation}`, async () => {
  // A twin may have refreshed while this call queued behind it.
  const queuedAt = Date.now();
  if (planMemory && (queuedAt < retryPlanAt || queuedAt - planMemory.at < PLAN_TTL_MS)) return;
  try {
    const cfg = await readConfigForRequest<{ engines?: unknown; worker?: { paidPlan?: unknown; guestEpoch?: unknown; access?: unknown; cohorts?: unknown; origins?: unknown; email?: unknown; billing?: unknown; plugins?: unknown } }>(env);
    // readWorkerConfig returns null on ANY read failure. Keep the last known
    // plan in that case instead of silently dropping a paid instance to the
    // 40-op free ledger for a minute.
    if (cfg === null && planMemory) {
      if (generation === planGeneration) retryPlanAt = Date.now() + PLAN_FAILURE_RETRY_MS;
      return;
    }
    if (generation === planGeneration) retryPlanAt = 0;
    const epoch = Number(cfg?.worker?.guestEpoch);
    const next = {
      paid: cfg?.worker?.paidPlan === true,
      guestEpoch: Number.isFinite(epoch) && epoch > 0 ? Math.floor(epoch) : 0,
      // Invite-only mode rides the same config read: the registration and
      // guest gates check it on the hot path, and a mode change reaches the
      // instance within the same minute as a plan change.
      access: parseAccessSettings(cfg?.worker?.access),
      // Cohorts ride the same read for the same reason: the host→cohort map is
      // needed on the first line of every request, and it must never cost a
      // second R2 read on the hot path.
      cohorts: parseCohortSettings(cfg?.worker?.cohorts),
      // The origins this deployment answers to: the primary one plus any
      // configured cohort hosts. Built here so the five places that compare an
      // origin share one set and one config read.
      origins: allowedOriginSet(env.ALLOWED_ORIGIN, cfg?.worker?.origins),
      // Which provider sends mail, when an operator wants to say. Null — the
      // default — leaves the choice to what is configured, which is the
      // precedence this Worker has always used.
      emailProvider: parseEmailProvider(cfg?.worker?.email),
      // Paid access rides the same read for the same reason: the content gate
      // needs to know which packs are sold before it answers, and that answer
      // must never cost a second R2 read on the hot path.
      billing: parseBillingSettings(cfg?.worker?.billing),
      // Engine toggles ride the same read. The content routes answer 404 for a
      // category whose engines are all off, and that check sits on the hot
      // path — it must never cost a second R2 read per pack request.
      engines: parseEngineSettings(cfg?.engines),
      // Plugin governance + Anki export limits ride the same cached read:
      // the super admin's switch must reach every plugin/Anki route without
      // a second config read per request.
      plugins: parsePluginSettings(cfg?.worker?.plugins),
      at: Date.now(),
    };
    // An invalidation during the read (config write) wins: the pre-write
    // plan must not land afterwards with a fresh timestamp.
    if (generation === planGeneration) planMemory = next;
  } catch {
    // Keep the last known plan and avoid re-reading R2 on every API request
    // while the config is unavailable. Never skip the first lookup.
    if (planMemory) retryPlanAt = Date.now() + PLAN_FAILURE_RETRY_MS;
  }
  });
}

/** The instance's access settings (open registration, or invite-only). Reads
 *  the cache the plan flag already fills; before the first successful read the
 *  instance is open, which is the behaviour it has always had. */
export function accessSettings(): AccessSettings {
  return planMemory?.access ?? ACCESS_OPEN;
}

/** The instance's cohort map, from the same cached read. Before the first
 *  successful read — and after a failed one — this is the single default
 *  cohort, which is the behaviour the instance has always had. */
export function cohortSettings(): CohortSettings {
  return planMemory?.cohorts ?? EMPTY_COHORTS;
}

/** The origins this deployment answers to, exact-match only. Before the first
 *  successful read — and after a failed one — this is the primary origin
 *  alone, which is the single-origin behaviour every instance has had. */
export function allowedOrigins(): Set<string> {
  return planMemory?.origins ?? new Set<string>();
}

/** The provider an operator selected, or null for the configured precedence.
 *  Before the first successful config read this is null, so a cold isolate
 *  takes the same path it always did. */
export function emailProviderChoice(): EmailProviderChoice | null {
  return planMemory?.emailProvider ?? null;
}

/**
 * What this instance sells, from the same cached config read.
 *
 * Before the first successful read — and after a failed one — nothing is for
 * sale, which is the behaviour every instance had before billing existed. A
 * failed read therefore fails closed: a paid pack stops opening for anyone
 * rather than opening for everyone.
 */
export function billingSettings(): BillingSettings {
  return planMemory?.billing ?? EMPTY_BILLING;
}

/** The instance's engine toggles, from the same cached read. Before the first
 *  successful read — and after a failed one — every engine is at its default,
 *  which is the behaviour every instance had before the toggles were enforced
 *  server-side. */
export function engineSettings(): EngineSettings {
  return planMemory?.engines ?? DEFAULT_ENGINES;
}

/** True when the engine is on for this instance. */
export function engineEnabled(id: EngineId): boolean {
  return engineEnabledIn(engineSettings(), id);
}

/** True when at least one engine behind a content category is on. Unknown
 *  categories are never gated (see CATEGORY_ENGINES). */
export function engineCategoryEnabled(category: string): boolean {
  return categoryEnabledIn(engineSettings(), category);
}

/** Plugin governance + Anki limits from the cached config read. Before the
 *  first successful read the defaults apply (plugins on, proposed limits). */
export function pluginSettings(): PluginPlatformSettings {
  return planMemory?.plugins ?? DEFAULT_PLUGIN_SETTINGS;
}

export function isPaidPlan(): boolean {
  return planMemory?.paid === true;
}

/** The guest credential epoch this instance is on. Every guest credential and
 *  media token carries the epoch it was minted under, and verification rejects
 *  anything older — so bumping `worker.guestEpoch` in the instance config is a
 *  kill switch for every credential already issued, with no per-request lookup
 *  (this comes from the same config read the plan flag uses, cached a minute
 *  per isolate). A read failure keeps the last known epoch, so a revocation
 *  stays in force rather than silently lapsing. */
export function currentGuestEpoch(): number {
  return planMemory?.guestEpoch ?? 0;
}

/** Effective budget for an explicit override or the cached plan flag. */
export function workerOpBudget(env: PlanEnv): number {
  const raw = env?.BULK_OP_BUDGET;
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (Number.isFinite(n)) return Math.min(MAX_BUDGET, Math.max(20, Math.floor(n)));
  return isPaidPlan() ? PAID_BUDGET : FREE_SAFE_BUDGET;
}

/** Drop the cached flag after an admin config write. The parsed-config memo
 *  goes with it, or the next refresh would re-derive the plan from the
 *  pre-write document it was told to forget. */
export function invalidateWorkerPlan(): void {
  planGeneration += 1;
  retryPlanAt = 0;
  planMemory = null;
  clearWorkerConfigMemo();
}

/** Test seam: set the cached plan and guest epoch without a config read. */
export function __setWorkerPlanForTests(paid: boolean, guestEpoch: number, access: AccessSettings = ACCESS_OPEN, cohorts: CohortSettings = EMPTY_COHORTS, origins: Set<string> = new Set<string>(), emailProvider: EmailProviderChoice | null = null, billing: BillingSettings = EMPTY_BILLING, engines: EngineSettings = DEFAULT_ENGINES, plugins: PluginPlatformSettings = DEFAULT_PLUGIN_SETTINGS): void {
  planGeneration += 1;
  planMemory = { paid, guestEpoch, access, cohorts, origins, emailProvider, billing, engines, plugins, at: Date.now() };
}
