/**
 * Round 81: a repeated query parameter with conflicting values was
 * read first-value-wins (`URLSearchParams.get`), the same widening
 * family as rounds 62-80 in a spelling those rounds had not reached.
 * `?cohort=all&cohort=2026`, `?status=all&status=pending` or
 * `?q=cardio&q=` answered ok for whichever value came first, while a
 * caller (or an intermediary that merges query strings last-wins)
 * believed the other filter was on — a list lying about its scope.
 *
 * A conflicting repeat now refuses (400) at the fetch entry, before
 * scope resolution, auth or any scan. An identical repeat is
 * unambiguous and keeps answering; chapter/tag stay multi-value on
 * the one route that reads them with getAll.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawIndex from "../index.ts?raw";
import { conflictingQueryParam } from "../core";
import { sourceText } from "./source-text";

const index = sourceText(rawIndex);
const params = (query: string) => new URLSearchParams(query);

describe("conflicting repeated query params refuse, not first-wins", () => {
  it("absent, single and identical repeats are unambiguous", () => {
    expect(conflictingQueryParam(params(""))).toBeNull();
    expect(conflictingQueryParam(params("cohort=2026&status=pending"))).toBeNull();
    expect(conflictingQueryParam(params("cohort=2026&cohort=2026"))).toBeNull();
    expect(conflictingQueryParam(params("v=abc&v=abc"))).toBeNull();
  });

  it("a conflicting repeat names the parameter, whichever order", () => {
    expect(conflictingQueryParam(params("cohort=all&cohort=2026"))).toBe("cohort");
    expect(conflictingQueryParam(params("cohort=2026&cohort=all"))).toBe("cohort");
    expect(conflictingQueryParam(params("status=all&status=pending"))).toBe("status");
    expect(conflictingQueryParam(params("q=cardio&q="))).toBe("q");
    expect(conflictingQueryParam(params("limit=1&limit=100"))).toBe("limit");
    expect(conflictingQueryParam(params("a=1&b=2&a=3"))).toBe("a");
  });

  it("chapter/tag stay multi-value only where the caller allows them", () => {
    const multi = new Set(["chapter", "tag"]);
    expect(conflictingQueryParam(params("chapter=A&chapter=B&tag=X&tag=Y"), multi)).toBeNull();
    expect(conflictingQueryParam(params("chapter=A&chapter=B"))).toBe("chapter");
    expect(conflictingQueryParam(params("chapter=A&chapter=B&difficulty=hard&difficulty=easy"), multi)).toBe("difficulty");
  });
});

describe("the guard runs at the fetch entry, before scope or auth", () => {
  it("index refuses a conflicting repeat before resolveRequestScope", () => {
    expect(index).toContain("conflictingQueryParam(url.searchParams");
    expect(index).toContain("must appear once or with one value");
    expect(index.indexOf("conflictingQueryParam(url.searchParams")).toBeLessThan(
      index.indexOf("resolveRequestScope({"),
    );
  });

  it("only the student questions route gets the chapter/tag exemption", () => {
    expect(index).toContain('new Set(["chapter", "tag"])');
    expect(index).toContain("/questions");
  });
});
