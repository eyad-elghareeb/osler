import { DEFAULT_ALLOWANCE } from "./ai-policy";
import {
  allowanceForPlan,
  storageLimitFor,
  TOKENS_PER_ANSWER,
  type BillingSettings,
  type ResolvedAccess,
} from "./entitlements";

/* What the plan screen is allowed to say.
 *
 * GET /v1/me/plan used to answer `{plan: null, ai: null, storage: null,
 * packs: []}` whenever the student had no PLAN — including when the instance
 * sells packs and they bought one. The screen then told a paying student they
 * owned nothing, while the content layer (which resolves the same rows through
 * resolveAccess) happily opened the pack they paid for. A plan screen that
 * disagrees with enforcement is the one a student takes to support, so the
 * view is derived from the same ResolvedAccess the routes enforce, once, here.
 */

export interface PlanView {
  plan: {
    id: string;
    name: string;
    priceLabel: string;
    answersPerDay: number;
    storageBytes: number | null;
    expiresAt: number | null;
  } | null;
  ai: { answersPerDay: number; tokensPerDay: number; usdPerDay: number } | null;
  storage: { limitBytes: number } | null;
  packs: string[];
}

/**
 * @param baseStorageBytes the instance's free storage budget; a plan can only
 *   raise it, so this is the floor every account has.
 */
export function planViewFor(access: ResolvedAccess, baseStorageBytes: number): PlanView {
  const allowance = allowanceForPlan(DEFAULT_ALLOWANCE, access);
  const plan = access.plan;
  const answersPerDay = plan?.answersPerDay ?? Math.round(allowance.tokensPerDay / TOKENS_PER_ANSWER);
  return {
    plan: plan
      ? {
          id: plan.id,
          name: plan.name,
          priceLabel: plan.priceLabel,
          answersPerDay,
          storageBytes: plan.storageBytes ?? null,
          expiresAt: access.planExpiresAt,
        }
      : null,
    // The free tier is a real allowance, not "nothing": with no plan in force
    // these are the numbers the AI route will actually enforce.
    ai: { answersPerDay, tokensPerDay: allowance.tokensPerDay, usdPerDay: allowance.usdPerDay },
    storage: { limitBytes: storageLimitFor(baseStorageBytes, access) },
    // Packs follow from the same resolution the content routes use, so a pack
    // the student owns outright survives a plan that lapsed.
    packs: [...access.packs].sort(),
  };
}

/** Billing configured but nothing live: the screen still owes the student the
 *  free tier and any pack they own. */
export function emptyBillingView(): PlanView {
  return { plan: null, ai: null, storage: null, packs: [] };
}

export type { BillingSettings };
