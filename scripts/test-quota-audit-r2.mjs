#!/usr/bin/env node
/** Quota audit round 2 client guards — `npm run test:quota-audit-r2`.
 *
 * Two client-side burns, source-level like the rest of this repo's
 * frontend guards:
 * CLAIM: source: qbank-studio/index.tsx and notifications.ts contain the unchanged-payload skip and the account-fetch throttle guards named below.
 * 1. Exam autosave PUT the identical answers every 20s while the student
 *    sat thinking (plus a force-send per hide/pagehide/beforeunload) —
 *    each a Worker request and a billed D1 row write. An unchanged
 *    payload must be skipped, and a failed send must clear the marker so
 *    the next tick retries.
 * 2. Notification refresh hit tickets + exam-results on every focus /
 *    visibility flip while announcements and edit-events were already
 *    throttled to a minute. Both account reads share that throttle now.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: qbank-studio/index.tsx and notifications.ts contain the unchanged-payload skip and account-fetch throttle guards";

const failures = [];
const qbank = readFileSync("src/components/osler/qbank-studio/index.tsx", "utf8");
const notif = readFileSync("src/lib/osler/notifications.ts", "utf8");
const has = (src, needle, label) => { if (!src.includes(needle)) failures.push(label); };

has(qbank, "const examPushedRef = React.useRef", "exam autosave must remember the last pushed payload");
has(qbank, "pushed.payload === payload) return;", "unchanged exam answers must not be re-PUT");
has(qbank, "examPushedRef.current = null;", "a failed autosave must clear the marker so it retries");
// The skip must come before the network call, not after it.
if (qbank.indexOf("pushed.payload === payload") > qbank.indexOf("void saveExamProgress")) {
  failures.push("the unchanged-payload skip must precede saveExamProgress");
}

has(notif, "const ACCOUNT_FETCH_THROTTLE_MS = 60_000;", "account reads need the minute throttle");
has(notif, "Date.now() - ticketsLastFetchAt < ACCOUNT_FETCH_THROTTLE_MS", "tickets fetch must be throttled");
has(notif, "Date.now() - examResultsLastFetchAt < ACCOUNT_FETCH_THROTTLE_MS", "exam-results fetch must be throttled");

if (failures.length) {
  console.error("quota-audit-r2 guards failed:\n- " + failures.join("\n- "));
  process.exit(1);
}
console.log("quota-audit-r2 guards ok");
