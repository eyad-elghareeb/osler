/**
 * The public view of the instance config.
 *
 * `/v1/config` answers without authentication, because the app cannot boot
 * without it. That is fine for the teaching plan, the theme and the engines —
 * and it is not fine for two things that happen to live in the same document:
 *
 *   * `worker.cohorts` maps every cohort's hostname to its cohort id. A public
 *     copy of it is a list of every batch's front door, which is exactly what
 *     someone probing for another cohort's content wants.
 *   * `worker.billing.paidPacks` (and the `packIds` a plan bundles) name the
 *     packs that are for sale. Prices and plan names can be public — a shop
 *     shows its prices — but the pack ids are the targeting list for the
 *     content surface, so they stay on the admin route.
 *
 * Everything else is passed through untouched, including the protection
 * switches, because the app renders the copy/print rules from the same
 * document it reads everything else from.
 *
 * The filter is a copy, never a mutation: the same object is cached in the
 * isolate and read by the admin routes, and stripping a key in place would take
 * it out of the operator's own screen.
 */
export function publicWorkerConfig<T>(config: T): T {
  if (!config || typeof config !== "object" || Array.isArray(config)) return config;
  const root = config as Record<string, unknown>;
  const worker = root.worker;
  if (!worker || typeof worker !== "object" || Array.isArray(worker)) return config;

  const source = worker as Record<string, unknown>;
  const nextWorker: Record<string, unknown> = { ...source };
  delete nextWorker.cohorts;

  const billing = source.billing;
  if (billing && typeof billing === "object" && !Array.isArray(billing)) {
    const billingSource = billing as Record<string, unknown>;
    const nextBilling: Record<string, unknown> = { ...billingSource };
    delete nextBilling.paidPacks;
    if (Array.isArray(billingSource.plans)) {
      nextBilling.plans = billingSource.plans.map((plan) => {
        if (!plan || typeof plan !== "object" || Array.isArray(plan)) return plan;
        const { packIds, ...rest } = plan as Record<string, unknown>;
        void packIds;
        return rest;
      });
    }
    nextWorker.billing = nextBilling;
  }

  return { ...root, worker: nextWorker } as T;
}
