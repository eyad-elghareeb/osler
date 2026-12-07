import { describe, it, expect } from "vitest";
import { TICKET_SOURCE_VALUES, asTicketSource } from "../support-ticket-sources";
import { TICKET_SOURCES } from "../../../../src/lib/osler/support-ticket-sources";

/**
 * The ticket `source` allowlist exists twice — once in the client, once in this
 * worker — and neither can check the other at runtime: they run in different
 * isolates behind an HTTP boundary.
 *
 * When they disagree the symptom is not a crash. `handleSupportTicketCreate`
 * normalises an unknown source to `null`; a `null` source makes the entire
 * payload invalid; the report is refused with "Invalid ticket payload" and the
 * user sees a generic failure. Nothing points at the allowlist. That is exactly
 * how flashcard reports would have failed had the worker list not been widened
 * before the client shipped, so the duplication is pinned here.
 *
 * Lives with the worker tests because this is where a vitest setup exists;
 * the frontend has none (no runner, no `test` script).
 */
describe("ticket source allowlist", () => {
  it("client and worker agree on every source", () => {
    expect([...TICKET_SOURCES].sort()).toEqual([...TICKET_SOURCE_VALUES].sort());
  });

  it("accepts every source on the list", () => {
    for (const s of TICKET_SOURCE_VALUES) {
      expect(asTicketSource(s), `${s} must be accepted`).toBe(s);
    }
  });

  // Bare equality would still pass if BOTH sides dropped flashcard together, so
  // assert the specific values the shipped report surfaces need.
  it("includes every source the app can file from", () => {
    for (const s of ["settings", "qbank", "library", "flashcard"]) {
      expect(TICKET_SOURCES as readonly string[]).toContain(s);
      expect(TICKET_SOURCE_VALUES as readonly string[]).toContain(s);
    }
  });

  it("rejects an unknown source instead of coercing it", () => {
    // Anything off the list becomes null, which invalidates the whole payload.
    expect(asTicketSource("admin")).toBeNull();
    expect(asTicketSource("")).toBeNull();
    expect(asTicketSource(null)).toBeNull();
    expect(asTicketSource(undefined)).toBeNull();
    expect(asTicketSource(42)).toBeNull();
    expect(asTicketSource(["qbank"])).toBeNull();
    // Case and whitespace are NOT normalised, so a near-miss still fails. This
    // is why the client must send the exact literal.
    expect(asTicketSource("QBANK")).toBeNull();
    expect(asTicketSource(" qbank ")).toBeNull();
  });
});
