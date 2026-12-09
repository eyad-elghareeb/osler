/** Sources a support ticket may be filed from — the CLIENT half of a
 *  two-sided contract.
 *
 * The worker's copy is `cloudflare/worker/src/support-ticket-sources.ts`. The
 * two cannot check each other at runtime (different isolates, an HTTP boundary),
 * so the list is deliberately duplicated and `ticket-source.test.ts` pins the
 * copies together.
 *
 * The failure mode this guards is silent, not a crash: the worker normalises an
 * unrecognised `source` to `null`, a `null` source makes the whole payload
 * invalid, and the report is refused with "Invalid ticket payload" while the
 * user sees a generic failure. Nothing points at the allowlist.
 *
 * Adding a report surface therefore means adding its source here AND in the
 * worker file in the same change, and deploying the worker BEFORE the client
 * ships — until the worker accepts the value, the client sends something the
 * worker refuses.
 *
 * `cloudflare/worker/src/__tests__/ticket-source.test.ts` pins the two copies
 * against each other. It lives there because that is the only vitest setup in
 * the repo; the frontend has no test runner.
 */
export const TICKET_SOURCES = ["settings", "qbank", "flashcard", "library"] as const;

/** The wire shape of `source` on a ticket payload. */
export type TicketSource = (typeof TICKET_SOURCES)[number];
