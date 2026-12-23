#!/usr/bin/env node
/**
 * The admin assistant's proactive alerts - `npm run test:admin-assistant-alerts`.
 *
 * On first open the window may show two quiet cards: a support ticket
 * untouched too long, a JS error repeating. The claims a screenshot
 * cannot prove, and this script can:
 *
 *   - a card appears only past its threshold (a ticket untouched 2 days,
 *     the same error 5 times in 24h) - below it, silence;
 *   - the output is counts and ages only: a grouped error row carrying a
 *     message, or a stats payload carrying anything else, cannot smuggle
 *     text into an alert;
 *   - missing or malformed inputs (an older Worker, a failed fetch)
 *     yield no card rather than a wrong one;
 *   - dismissal keys are stable per kind, so closing a card is respected
 *     for the session.
 *
 * The alerts module is loaded directly (Node strips the types), so what
 * runs here is the same code the browser runs.
 */
const CLAIM =
  "runs: the assistant proactive-alert derivation (thresholds, aggregate-only output, dismissal keys)";

import { readFileSync } from "node:fs";

const alerts = await import(
  new URL("../src/components/osler/admin/admin-assistant-alerts.ts", import.meta.url).href
);
const { deriveAssistantAlerts, assistantAlertDismissKey, STALE_TICKET_MS, REPEATED_JS_ERROR_COUNT } =
  alerts;

const failures = [];
const check = (ok, label) => {
  if (!ok) failures.push(label);
};
const eq = (actual, expected, label) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (!same) failures.push(`${label}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
};

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/* ── 1. Silence by default ────────────────────────────────────────────── */

eq(deriveAssistantAlerts({}, NOW), [], "no inputs, no cards");
eq(
  deriveAssistantAlerts({ ticketCount: 0, stalestActiveTicketAt: NOW - 30 * DAY, jsErrors: [] }, NOW),
  [],
  "no active tickets, no ticket card however old the timestamp",
);
eq(
  deriveAssistantAlerts({ ticketCount: 3, stalestActiveTicketAt: NOW - STALE_TICKET_MS + 1 }, NOW),
  [],
  "a ticket just under the stale threshold stays quiet",
);
eq(
  deriveAssistantAlerts(
    { jsErrors: [{ count: REPEATED_JS_ERROR_COUNT - 1, affectedSessions: 9, lastSeen: NOW }] },
    NOW,
  ),
  [],
  "an error just under the repeat threshold stays quiet",
);
eq(
  deriveAssistantAlerts({ ticketCount: 3 }, NOW),
  [],
  "an older Worker without the timestamp yields no ticket card",
);

/* ── 2. Past the threshold ────────────────────────────────────────────── */

eq(
  deriveAssistantAlerts({ ticketCount: 4, stalestActiveTicketAt: NOW - 5 * DAY - 1000 }, NOW),
  [{ kind: "stale-tickets", activeCount: 4, ageDays: 5 }],
  "a stale ticket card carries the active count and the age in days",
);
eq(
  deriveAssistantAlerts(
    {
      jsErrors: [
        { count: 6, affectedSessions: 2, lastSeen: NOW - 1000 },
        { count: 40, affectedSessions: 7, lastSeen: NOW - 60_000 },
        { count: 9, affectedSessions: 1, lastSeen: NOW },
      ],
    },
    NOW,
  ),
  [{ kind: "repeated-js-error", count: 40, affectedSessions: 7 }],
  "the most repeated error wins, wherever it sits in recency order",
);
eq(
  deriveAssistantAlerts(
    {
      ticketCount: 1,
      stalestActiveTicketAt: NOW - 2 * DAY,
      jsErrors: [{ count: 5, affectedSessions: 1, lastSeen: NOW }],
    },
    NOW,
  ).map((a) => a.kind),
  ["stale-tickets", "repeated-js-error"],
  "both cards together, tickets first, at most two",
);

/* ── 3. Aggregates only ───────────────────────────────────────────────── */

// The grouped rows carry the error message; the window strips it before
// this module, and even if a row arrived whole, nothing but numbers may
// come out the other side.
const withMessage = deriveAssistantAlerts(
  {
    ticketCount: 2,
    stalestActiveTicketAt: NOW - 3 * DAY,
    subject: "secret subject",
    jsErrors: [
      {
        count: 12,
        affectedSessions: 3,
        lastSeen: NOW,
        message: "TypeError: secret detail",
        affectedPaths: 4,
      },
    ],
  },
  NOW,
);
check(
  !JSON.stringify(withMessage).includes("secret"),
  "no subject or error text can reach an alert",
);
eq(
  withMessage,
  [
    { kind: "stale-tickets", activeCount: 2, ageDays: 3 },
    { kind: "repeated-js-error", count: 12, affectedSessions: 3 },
  ],
  "alerts are exactly kind plus numbers",
);

/* ── 4. Malformed input is silence, not a wrong card ─────────────────── */

eq(
  deriveAssistantAlerts(
    {
      ticketCount: "many",
      stalestActiveTicketAt: "yesterday",
      jsErrors: [null, { count: "lots", affectedSessions: 1, lastSeen: NOW }, { count: 99 }],
    },
    NOW,
  ),
  [],
  "non-numeric and incomplete rows are ignored",
);
eq(
  deriveAssistantAlerts(
    { jsErrors: [{ count: 99, affectedSessions: 5, lastSeen: NOW - DAY - 1 }] },
    NOW,
  ),
  [],
  "an error last seen before the 24h window is not repeating now",
);
eq(
  deriveAssistantAlerts(
    { ticketCount: 2, stalestActiveTicketAt: NOW + DAY },
    NOW,
  ),
  [],
  "a future ticket timestamp (clock skew) is not stale",
);

/* ── 5. Dismissal ─────────────────────────────────────────────────────── */

check(
  assistantAlertDismissKey("stale-tickets") !== assistantAlertDismissKey("repeated-js-error"),
  "each kind dismisses independently",
);
check(
  assistantAlertDismissKey("stale-tickets") === assistantAlertDismissKey("stale-tickets"),
  "the dismissal key is stable across opens",
);

/* ── 6. The window keeps its side of the bargain ──────────────────────── */

// Read as source, the way the status test re-derives its catalogue: the
// fetch happens on open, once, from the two existing admin reads, and
// the error message is stripped at the boundary.
const windowSource = readFileSync(
  new URL("../src/components/osler/admin/admin-assistant-window.tsx", import.meta.url),
  "utf8",
);
check(windowSource.includes("adminApi.stats()"), "the ticket card reads the existing stats endpoint");
check(
  windowSource.includes('analyticsApi.errors("24h", 20)'),
  "the error card reads 20 grouped-error rows, so recency ordering cannot hide the most repeated",
);
check(
  !/setInterval|setTimeout/.test(windowSource.split("alertsFetched")[1]?.split("visibleAlerts")[0] ?? ""),
  "no polling timer drives the alerts",
);
check(
  windowSource.includes("writeSession(assistantAlertDismissKey(kind)"),
  "dismissal is written to session storage",
);

if (failures.length) {
  console.error(`✗ ${CLAIM}`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`✓ ${CLAIM}`);
