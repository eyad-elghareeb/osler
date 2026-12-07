/** Sources a support ticket may be filed from.
 *
 * This list is the contract between the client's report surfaces and the
 * worker's payload validation, and it has to agree at both ends. The failure
 * mode is silent: `handleSupportTicketCreate` normalises an unrecognised
 * source to `null`, and a `null` source makes the entire payload invalid, so
 * the report is rejected with "Invalid ticket payload" and the user sees a
 * generic failure. Nothing says "you forgot to register this source".
 *
 * Lives in its own module so both the worker's validation and its test can
 * read it without importing the worker's entrypoint (which has side effects at
 * module scope). `src/components/osler/support-ticket-sources.ts` in the
 * frontend is the client-side mirror; `src/__tests__/ticket-source.test.ts`
 * pins the two against each other.
 *
 * Adding a report surface means adding its source in BOTH files in the same
 * change, then deploying the worker before the client ships — until the worker
 * accepts it, the client sends a value the worker refuses.
 */
export const TICKET_SOURCE_VALUES = ["settings", "qbank", "flashcard", "library"] as const;

/** The wire shape of `source` on a ticket payload. */
export type TicketSource = (typeof TICKET_SOURCE_VALUES)[number];

const ALLOWED = new Set<string>(TICKET_SOURCE_VALUES);

/** Narrow an untrusted string to a TicketSource, or null if not one. */
export function asTicketSource(value: unknown): TicketSource | null {
  return typeof value === "string" && ALLOWED.has(value) ? (value as TicketSource) : null;
}
