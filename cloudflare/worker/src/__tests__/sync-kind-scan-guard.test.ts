import { describe, expect, it } from "vitest";

/** Every worker source file, so the guard follows the code when the worker is
 *  split into modules (which it now is: core/d1/env/http/rate-limit). A guard
 *  that read only index.ts would have missed the very scans it exists to stop
 *  the moment one moved into a new module. */
const ALL_SOURCES = import.meta.glob("../*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
import { SYNC_KINDS, RETIRED_SYNC_KINDS } from "../sync-docs";
import { SEGMENTED_KINDS, kindRowPredicate, kindRowsPredicate } from "../sync-orchestrator";

/**
 * The guard for a whole class of bug, not one instance of it.
 *
 * Segmentation made `kind = '<a kind>'` a lie for every segmented kind: the rows
 * are `<kind>:1`, `<kind>:2`, …, so a scan written the obvious way matches
 * nothing and reports nothing wrong. Two shipped that way — the question-quality
 * backfill (`kind = 'sessions'`) and the content-analytics rollup
 * (`kind = 'flashcards'`) — and both were invisible until someone went looking.
 *
 * The rule this file enforces: a query over progress_documents gets its kind
 * predicate from kindRowPredicate / kindRowsPredicate, never from a literal
 * naming a sync kind. Retired kinds are exempt (they were never segmented, so
 * the lazy delete may name them exactly), and the check reads the source with
 * comments stripped, because the comments in question deliberately quote the
 * broken queries.
 */

/** Drop `/* … *\/` blocks and `//` comments so quoted examples do not count. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

describe("sync kind scan guard", () => {
  it("no query names a live sync kind as an exact-match literal, in any source file", () => {
    expect(Object.keys(ALL_SOURCES).length).toBeGreaterThan(10);
    const offenders: string[] = [];
    for (const [path, source] of Object.entries(ALL_SOURCES)) {
      const code = stripComments(source);
      for (const kind of SYNC_KINDS) {
        if (new RegExp(`kind\\s*=\\s*['"]${kind}['"]`).test(code)) offenders.push(`${path}: ${kind}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the retired kinds may still be named exactly, because they were never segmented", () => {
    // Every source file, like the scan above: the lazy cleanup moved into
    // sync-store.ts, and a guard pinned to index.ts fails on the move without
    // the behaviour it protects having changed.
    const code = Object.values(ALL_SOURCES).map(stripComments).join("\n");
    for (const kind of RETIRED_SYNC_KINDS) {
      expect(SEGMENTED_KINDS.has(kind)).toBe(false);
    }
    // The lazy cleanup in the sync PUT is the one legitimate exact match.
    expect(code).toMatch(/kind IN \('highlights', 'writtenDrafts'\)/);
  });

  it("the two scans that read a kind by name go through the predicate builder", () => {
    // The scans moved to analytics.ts when the seams were split, so the guard
    // reads every source file: pinned to index.ts it would fail on a move that
    // did not change the behaviour it protects, and pass on a file it never
    // looked at.
    const code = Object.values(ALL_SOURCES).map(stripComments).join("\n");
    expect(code).toContain('kindRowPredicate("sessions")');
    expect(code).toContain("kindRowsPredicate(ANALYTICS_PROGRESS_KINDS)");
  });

  it("the predicate matches segment rows for a segmented kind and only the exact row otherwise", () => {
    const segmented = kindRowPredicate("notes");
    expect(segmented.sql).toBe("(kind = ? OR kind LIKE ?)");
    expect(segmented.binds).toEqual(["notes", "notes:%"]);

    const plain = kindRowPredicate("highlights");
    expect(plain.sql).toBe("kind = ?");
    expect(plain.binds).toEqual(["highlights"]);

    const both = kindRowsPredicate(["qbank", "flashcards"]);
    expect(both.sql).toBe("((kind = ? OR kind LIKE ?) OR (kind = ? OR kind LIKE ?))");
    expect(both.binds).toEqual(["qbank", "qbank:%", "flashcards", "flashcards:%"]);
  });
});
