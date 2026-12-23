/**
 * Proactive alerts for the admin assistant, as pure functions.
 *
 * When the assistant window opens it may surface at most two quiet cards -
 * a support ticket left untouched too long, a JS error repeating - above
 * the conversation, without the admin having to ask. The cards carry
 * counts and ages only: this module's inputs are already aggregates (the
 * stats counters and the grouped error rows reduced to their numbers),
 * and its outputs are numbers, so no ticket subject, message, user, or
 * error text can reach a card through here. The detail stays where it
 * already lives - behind the assistant's own read tools, which run only
 * when the admin taps "Ask the assistant" on a card.
 *
 * No imports, so `scripts/test-admin-assistant-alerts.mjs` can load the
 * exact module the browser runs.
 */

/** A ticket untouched this long is stale, not merely open. Two days: a
 *  ticket filed Friday evening is not an alert on Sunday morning, and one
 *  still untouched on Monday is. */
export const STALE_TICKET_MS = 2 * 24 * 60 * 60 * 1000;

/** The same JS error this many times inside 24h is a pattern, not noise.
 *  One broken tab retrying can reach it alone, which is why the card also
 *  reports how many sessions it touched. */
export const REPEATED_JS_ERROR_COUNT = 5;

const DAY_MS = 24 * 60 * 60 * 1000;

export type AssistantAlert =
  | { kind: "stale-tickets"; activeCount: number; ageDays: number }
  | { kind: "repeated-js-error"; count: number; affectedSessions: number };

/** The numeric slice of the grouped error rows the alert reads. The rows
 *  also carry the error message; it is deliberately not part of this
 *  shape, so it cannot be rendered by accident. */
export interface JsErrorAggregate {
  count: number;
  affectedSessions: number;
  lastSeen: number;
}

export interface AssistantAlertInputs {
  /** Active (open + in_progress) tickets, from `/v1/admin/stats`. */
  ticketCount?: number | null;
  /** `MIN(updated_at)` over those tickets - the longest untouched. Absent
   *  on older Workers, which simply means no ticket card. */
  stalestActiveTicketAt?: number | null;
  /** Grouped JS errors from the last 24h, numbers only. */
  jsErrors?: readonly JsErrorAggregate[] | null;
}

function positiveInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/**
 * The alerts worth showing right now, stale tickets first. Anything
 * missing, malformed, or below threshold yields no card - silence is the
 * default, and a failed fetch must never turn into a nag.
 */
export function deriveAssistantAlerts(
  inputs: AssistantAlertInputs,
  now: number,
): AssistantAlert[] {
  const alerts: AssistantAlert[] = [];

  const activeCount = positiveInt(inputs.ticketCount);
  const stalestAt = inputs.stalestActiveTicketAt;
  if (
    activeCount > 0 &&
    typeof stalestAt === "number" &&
    Number.isFinite(stalestAt) &&
    stalestAt > 0 &&
    now - stalestAt >= STALE_TICKET_MS
  ) {
    alerts.push({
      kind: "stale-tickets",
      activeCount,
      ageDays: Math.floor((now - stalestAt) / DAY_MS),
    });
  }

  // The most repeated error still seen inside the last day. Rows arrive
  // ordered by recency, not by count, so the maximum is taken here; a row
  // whose last sighting is older than the window (a stale cache, a clock
  // skew) does not count as repeating now.
  let worst: { count: number; affectedSessions: number } | null = null;
  for (const row of inputs.jsErrors ?? []) {
    if (!row || typeof row !== "object") continue;
    const count = positiveInt(row.count);
    const lastSeen = row.lastSeen;
    if (count < REPEATED_JS_ERROR_COUNT) continue;
    if (typeof lastSeen !== "number" || !Number.isFinite(lastSeen)) continue;
    if (now - lastSeen > DAY_MS || lastSeen > now + DAY_MS) continue;
    if (!worst || count > worst.count) {
      worst = { count, affectedSessions: positiveInt(row.affectedSessions) };
    }
  }
  if (worst) alerts.push({ kind: "repeated-js-error", ...worst });

  return alerts;
}

/** Dismissal is per kind for the whole browser session: closing a card
 *  means "not again today", even if the count moves a little. A worse
 *  situation tomorrow is a new session and may speak again. */
export function assistantAlertDismissKey(kind: AssistantAlert["kind"]): string {
  return `osler.adminAssistant.alertDismissed.${kind}`;
}
