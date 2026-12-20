/**
 * The scope read's fallback, and what it must not swallow.
 *
 * The session read carries the scope rows. Before migration 0042 exists the
 * table is missing, and a Worker deployed ahead of its migration must not 500
 * every sign-in - so that one failure falls back to the plain read. Every other
 * failure must propagate: a transient D1 error read as "no scopes" would demote
 * a content admin for a single request, and the report would say "the admin
 * panel randomly says I am not an admin".
 */
import { describe, expect, it } from "vitest";
import { isMissingScopeTable } from "../roles";

describe("the missing-scope-table fallback", () => {
  it("recognises the one message it exists for", () => {
    // The exact shape D1 produces, from a real run.
    expect(isMissingScopeTable(new Error("D1_ERROR: no such table: user_scopes: SQLITE_ERROR"))).toBe(true);
    expect(isMissingScopeTable(new Error("no such table: user_scopes"))).toBe(true);
  });

  it("does not swallow anything else", () => {
    for (const message of [
      "D1_ERROR: network connection lost: SQLITE_ERROR",
      "D1_ERROR: database is locked: SQLITE_ERROR",
      "D1_ERROR: no such table: sessions: SQLITE_ERROR",
      "D1_ERROR: no such column: user_scopes.scope: SQLITE_ERROR",
      "TypeError: fetch failed",
    ]) {
      expect(isMissingScopeTable(new Error(message)), message).toBe(false);
    }
    expect(isMissingScopeTable(undefined)).toBe(false);
    expect(isMissingScopeTable("no such table: user_scopes")).toBe(true);
  });
});
