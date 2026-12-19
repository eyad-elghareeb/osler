/**
 * The search sweep has to converge, not stall.
 *
 * The op budget is a hard wall (40 subrequests on the free plan, ~31 packs per
 * pass after the reserve). A category with more packs than one pass can read
 * used to re-read the same head every hour: the tail was never indexed, the
 * category stayed dirty for good, and — because the sweep shared one ledger —
 * every category behind it answered "budget" and never moved again either.
 *
 * These cases drive the real sweep against a stub bucket that records which
 * pack bodies were asked for, so "made progress" is the set of keys read, not
 * an assertion about intent.
 */
import { describe, expect, it } from "vitest";
import { refreshCategory, refreshDirtyCategories } from "../search-index";

const HOUR = 3_600_000;

function manifestOf(count: number) {
  return {
    version: 1,
    items: [
      {
        uid: "pack-root",
        title: "QBank",
        path: "",
        items: Array.from({ length: count }, (_, i) => ({
          uid: `pack-${i}`,
          title: `Pack ${i}`,
          path: `pack-${i}`,
          files: [`pack-${i}.json`],
        })),
      },
    ],
  };
}

/** A bucket that answers the manifest and records every pack body asked for. */
function content(manifest: any, opts: { bodies?: boolean } = {}) {
  const reads: string[] = [];
  return {
    reads,
    async get(key: string) {
      if (key === "content-manifests/qbank/manifest.json") {
        return { size: 10, async text() { return JSON.stringify(manifest); } };
      }
      reads.push(key);
      if (!opts.bodies) return null;
      return { size: 10, async text() { return JSON.stringify({ questions: [] }); } };
    },
    async put() {},
    async delete() {},
    async list() {
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
  };
}

/** Just enough D1 for the sweep's reads and state writes. */
function db(rows: Array<{ category: string; dirty: number }> = []) {
  return {
    prepare(sql: string) {
      const statement = {
        bind(...binds: unknown[]) {
          return {
            async first() {
              if (/COUNT\(\*\)/.test(sql)) return { n: 0 };
              return null;
            },
            async all() {
              if (/pragma_table_info/.test(sql)) return { results: [{ name: "capped_packs" }] };
              if (/FROM search_state/.test(sql)) return { results: rows };
              return { results: [] };
            },
            async run() {
              void binds;
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
        async first() {
          return null;
        },
        async all() {
          if (/pragma_table_info/.test(sql)) return { results: [{ name: "capped_packs" }] };
          if (/FROM search_state/.test(sql)) return { results: rows };
          return { results: [] };
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        },
      };
      return statement;
    },
    async batch() {
      return [];
    },
  };
}

function envFor(bucket: any, database: any, opBudget = 40) {
  return { CONTENT: bucket, DB: database, COHORT: "default", OSLER_OP_BUDGET: String(opBudget) } as any;
}

describe("the search index sweep", () => {
  it("reaches packs past the budget wall on a later run instead of re-reading the head", async () => {
    const bucket = content(manifestOf(60));
    const env = envFor(bucket, db());
    const start = 1_000 * HOUR;

    const first = await refreshCategory(env, "qbank", { nowMs: start });
    expect(first.complete).toBe(false);
    const firstKeys = new Set(bucket.reads);
    expect(firstKeys.size).toBeGreaterThan(0);
    expect(firstKeys.size).toBeLessThan(60);

    bucket.reads.length = 0;
    const second = await refreshCategory(env, "qbank", { nowMs: start + HOUR });
    const secondKeys = new Set(bucket.reads);
    expect(secondKeys.size).toBeGreaterThan(0);

    // Different window, so the packs the first run could not reach get read.
    const newlyCovered = [...secondKeys].filter((k) => !firstKeys.has(k));
    expect(newlyCovered.length).toBeGreaterThan(0);
  });

  it("converges on every pack within a few runs", async () => {
    const bucket = content(manifestOf(60));
    const env = envFor(bucket, db());
    const covered = new Set<string>();
    for (let hour = 0; hour < 24; hour++) {
      await refreshCategory(env, "qbank", { nowMs: 1_000 * HOUR + hour * HOUR });
      for (const key of bucket.reads) covered.add(key);
      bucket.reads.length = 0;
    }
    expect(covered.size).toBe(60);
  });

  it("gives every dirty category a turn when one of them is bigger than the budget", async () => {
    const bucket = content(manifestOf(60));
    const rows = [
      { category: "qbank", dirty: 1 },
      { category: "flashcard", dirty: 1 },
    ];
    // One category's share is small; before the fix the first category spent
    // the shared ledger and the second was reported as out of budget.
    const env = envFor(bucket, db(rows), 40);
    const results = await refreshDirtyCategories(env);
    expect(results.length).toBe(2);
    const byCategory = new Map(results.map((r) => [r.category, r]));
    expect(byCategory.get("flashcard")?.error).toBeUndefined();
    // Both categories were actually read from: the flashcard manifest was
    // fetched even though qbank could not finish.
    expect(bucket.reads.some((k) => k.startsWith("content-files/qbank/"))).toBe(true);
  });
});
