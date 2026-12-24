/**
 * The deferred-admin-section auto-load decision, as one pure function so the
 * gate hook (opt-in-data.tsx), the Settings toggle and the tests all read
 * the same rule.
 *
 * Order of authority:
 *  1. A route the admin already clicked "Load data" on this browser session
 *     stays open for the session (the click was the consent).
 *  2. The persisted Admin → Settings → Behavior choice, when the admin has
 *     made one: `true` always auto-loads, `false` always waits for a click.
 *     An explicit `false` wins even on a paid instance — it is the admin
 *     deliberately restoring the click-to-load bar.
 *  3. No choice made yet (`undefined`): a paid instance
 *     (`worker.paidPlan: true`, surfaced staff-only as
 *     `instance.paidPlan` on `GET /v1/admin/me`) auto-loads on arrival,
 *     because its Cloudflare quota carries idle admin visits; a free
 *     instance keeps the click-to-load bar exactly as before.
 *
 * `settingsHydrated` guards rule 3 against the provider's boot state: the
 * settings context starts at the built-in default (no choice) and hydrates
 * the persisted choice in an effect, so deciding before hydration would
 * auto-load over a stored explicit `false`. The session route (rule 1)
 * needs no settings and may fire immediately.
 */
export interface AutoPrimeInput {
  /** Persisted tri-state preference; `undefined` = never chosen. */
  autoLoadSections: boolean | undefined;
  /** The admin clicked "Load data" on this route earlier this session. */
  sessionRoute: boolean;
  /** Staff-only paid-plan flag from the admin identity; absent = free. */
  paidPlan: boolean | undefined;
  /** False until the persisted admin settings have been read. */
  settingsHydrated: boolean;
}

export function shouldAutoPrime({ autoLoadSections, sessionRoute, paidPlan, settingsHydrated }: AutoPrimeInput): boolean {
  if (sessionRoute) return true;
  if (!settingsHydrated) return false;
  if (autoLoadSections !== undefined) return autoLoadSections;
  return paidPlan === true;
}

/** What the Settings toggle shows: the stored choice, or the paid default
 *  when no choice has been made yet. */
export function effectiveAutoLoad(autoLoadSections: boolean | undefined, paidPlan: boolean | undefined): boolean {
  return autoLoadSections ?? (paidPlan === true);
}
