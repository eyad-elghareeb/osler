/**
 * Which analytics rows to keep when a daily write budget runs short.
 *
 * ## Why this exists
 *
 * `/v1/analytics/events` writes one D1 row per event, and D1's 100,000
 * rows-written/day ceiling is ACCOUNT-WIDE — shared with auth, sync, and
 * content, and since 2026-09-01 it hard-fails queries on breach rather than
 * degrading. So the handler has to decide what a scarce budget buys.
 *
 * The classes are shed cheapest-information-first, because the panels that
 * consume these rows are diagnostics:
 *
 *  - `ping` carries a single bit ("a tab was open in the last 5 minutes")
 *    and costs the least to store since it upserts the compact
 *    analytics_presence table (1 billed row, no index maintenance).
 *    "Visitors now" degrades to an undercount when pings are sparse.
 *  - `js_error` volume is driven by a DEFECT, not by user activity — one
 *    message thrown per render emits a row per occurrence — and it is the
 *    most expensive class to read back, because
 *    `/v1/admin/analytics/errors` groups by `json_extract(detail,…)`, a
 *    per-row function result no index can serve. A rare genuine error still
 *    lands at the top of the panel long before a per-day sub-cap bites.
 *  - everything else is a measurement (web_vital, api_call, page_view,
 *    route_change). These are shed only when the MAIN event budget is spent,
 *    and only because the alternative is worse: an advisory cap that keeps
 *    writing is exactly how the account limit gets hit, and a breach stops
 *    every query the app makes (auth, sync, content) — not just a panel.
 *    When the main cap bites, the plan reports `droppedEvents` so the client
 *    and the response can see the loss instead of it passing silently.
 *
 * ## Why the indices matter
 *
 * Events arrive in arbitrary order, so ping and js_error rows are
 * interleaved with measurements. A previous version counted the sheddable
 * rows and spliced the last N statements off the batch — which silently
 * removed a MEASUREMENT while keeping a PING, the exact opposite of the
 * intent. This module keys on the row's own class, which makes that
 * unrepresentable.
 */

/** Event classes the budget may shed. Anything else is a measurement. */
export type ShedClass = "ping" | "js_error";

export interface ShedCandidate<T> {
  /** The row to keep or drop. */
  item: T;
  /** Shed class, or null for a measurement (shed only at the main cap). */
  cls: ShedClass | null;
}

export interface ShedResult<T> {
  kept: T[];
  droppedPings: number;
  droppedJsErrors: number;
  /** Measurements refused because the main event-row budget was spent. */
  droppedEvents: number;
}

export interface ShedBudgets {
  /** Main analytics (event-row) budget already spent for the day. */
  analyticsAtCap: boolean;
  /** The js_error sub-cap already spent for the day. */
  jsErrorAtCap: boolean;
  /** The presence (analytics_presence) sub-cap already spent for the day. */
  presenceAtCap: boolean;
}

/**
 * Decide which rows survive. Order is preserved — a measurement keeps its
 * position relative to its neighbours, so the surviving batch is the original
 * batch minus the shed classes.
 */
export function planShed<T>(candidates: ShedCandidate<T>[], budgets: ShedBudgets): ShedResult<T> {
  // Every event row - measurement or js_error - shares the main budget, so a
  // spent main budget stops all of them. Pings live in their own table and are
  // governed by the two caps that own that budget.
  const dropError = budgets.jsErrorAtCap || budgets.analyticsAtCap;
  const dropEvent = budgets.analyticsAtCap;
  const dropPing = budgets.analyticsAtCap || budgets.presenceAtCap;
  const kept: T[] = [];
  let droppedPings = 0;
  let droppedJsErrors = 0;
  let droppedEvents = 0;
  for (const { item, cls } of candidates) {
    if (cls === "js_error" && dropError) { droppedJsErrors += 1; continue; }
    // A ping is only shed once the event classes are already gone: dropping
    // the row that says "someone is online right now" is a smaller loss than
    // dropping the measurement that proves the site got slow.
    if (cls === "ping" && dropPing) { droppedPings += 1; continue; }
    if (cls === null && dropEvent) { droppedEvents += 1; continue; }
    kept.push(item);
  }
  return { kept, droppedPings, droppedJsErrors, droppedEvents };
}
