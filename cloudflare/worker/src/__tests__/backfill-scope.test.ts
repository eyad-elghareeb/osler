/**
 * Folder-scoped legacy backfill: prefix parsing contract.
 *
 * The library outgrew whole-bucket sweeps, so the backfill endpoint accepts an
 * optional folder prefix. These tests pin the parser: normalization (trailing
 * slash, leading slashes), null for "no scope", and rejection of traversal,
 * wrong keyspaces, and non-category prefixes.
 *
 * They also pin the registry-matching rule that replaced the old tail-filename
 * heuristic: two folders holding the same filename (every chapter folder
 * carrying pack.json) must NEVER match the same object. Matching is by exact
 * published_r2_key only — the parser has nothing to do with it, but this is
 * the one place the invariant is written down so a future "helpful" fuzzy
 * match has a test to delete first.
 */

import { describe, it, expect } from "vitest";
import { parseBackfillScope, parseCopyPrefix, opBudget, opReserve, ledgerFrom, listingPageCap, copyPageSize, filesPerRun, COPY_PAGE_MIN_COST, isBackfillCategory, escapeLike, FREE_SAFE_BUDGET, PAID_SAFE_BUDGET, FREE_LIST_PAGE_CAP, PAID_LIST_PAGE_CAP, FREE_FILES_PER_RUN, PAID_FILES_PER_RUN, BACKFILL_CATEGORIES, MAX_PREFIX_CHARS } from "../backfill-scope";

describe("isBackfillCategory", () => {
  // This is the single membership test behind nine route and MCP checks, which
  // existed as independent inline `.includes(seg)` lists before. If it ever
  // accepts something the parsers reject, a category becomes verifiable but not
  // adoptable — the exact split that made the old duplication dangerous.
  it("accepts exactly the categories the list declares", () => {
    for (const cat of BACKFILL_CATEGORIES) expect(isBackfillCategory(cat), cat).toBe(true);
    expect(BACKFILL_CATEGORIES.length).toBeGreaterThan(0);
  });

  it("rejects anything that is not one of them", () => {
    for (const bad of ["", "qbanks", "Qbank", " content-files/qbank", "nope", "quiz", "bank", "mixed", "video"]) {
      expect(isBackfillCategory(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects non-strings without throwing — it guards parsed URL/body values", () => {
    for (const bad of [undefined, null, 0, 1, {}, [], true, Symbol("qbank")]) {
      expect(isBackfillCategory(bad as unknown)).toBe(false);
    }
  });

  it("agrees with the parsers on every category", () => {
    for (const cat of BACKFILL_CATEGORIES) {
      expect(parseBackfillScope(`content-files/${cat}/`)?.cat, cat).toBe(cat);
      expect(parseCopyPrefix(`content-files/${cat}/a/`, `content-files/${cat}/b/`).fromCat, cat).toBe(cat);
    }
  });

  it("and the parsers reject exactly what it rejects", () => {
    // The parsers THROW on a bad category rather than returning null, so the
    // agreement is asserted through the throw.
    for (const bad of ["nope", "qbanks", "Qbank", "quiz", "mixed"]) {
      expect(isBackfillCategory(bad), bad).toBe(false);
      expect(() => parseBackfillScope(`content-files/${bad}/`), bad).toThrow(/content category/);
      expect(() => parseCopyPrefix(`content-files/${bad}/a/`, `content-files/qbank/b/`), bad).toThrow(/content category/);
    }
  });
});

describe("prefixes reject control characters and over-long paths", () => {
  // Found by the property harness, not by reading: every ASCII control
  // character used to survive normalisation and land inside R2 keys written by
  // copy-prefix and inside the manifest entries served to every student. A
  // CR/LF in an audit detail also makes log lines forgeable.
  const CONTROL = ["\u0000", "\u0007", "\u0008", "\u000b", "\u000c", "\u000e", "\u001f", "\u007f"];
  for (const ch of CONTROL) {
    const label = `U+${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    it(`parseBackfillScope rejects ${label}`, () => {
      expect(() => parseBackfillScope(`content-files/qbank/x${ch}y`)).toThrow(/Invalid prefix/);
    });
    it(`parseCopyPrefix rejects ${label} on both sides`, () => {
      expect(() => parseCopyPrefix(`content-files/qbank/x${ch}y/`, "content-files/qbank/dst/")).toThrow(/Invalid/);
      expect(() => parseCopyPrefix("content-files/qbank/src/", `content-files/qbank/d${ch}st/`)).toThrow(/Invalid/);
    });
  }

  it("still accepts spaces and ordinary punctuation", () => {
    expect(parseBackfillScope("content-files/qbank/cardiac & vascular/").cat).toBe("qbank");
    expect(parseBackfillScope("content-files/library/year 1 - notes/").cat).toBe("library");
  });

  it("rejects a prefix that would produce keys R2 cannot hold", () => {
    // R2 caps a key at 1024 bytes and copy-prefix APPENDS a relative path to
    // this prefix, so an over-long one failed the copy at the very END — after
    // every key had already been read.
    const long = `content-files/qbank/${"a".repeat(600)}`;
    expect(() => parseBackfillScope(long)).toThrow(/too long/);
    expect(() => parseCopyPrefix(long, "content-files/qbank/dst/")).toThrow(/too long/);
    expect(() => parseCopyPrefix("content-files/qbank/src/", long)).toThrow(/too long/);
  });

  it("accepts a prefix right at the bound", () => {
    const head = "content-files/qbank/";
    const atLimit = head + "a".repeat(MAX_PREFIX_CHARS - head.length);
    expect(parseBackfillScope(atLimit).scope.endsWith("/")).toBe(true);
    expect(() => parseBackfillScope(`${atLimit}a`)).toThrow(/too long/);
  });
});

describe("parseBackfillScope", () => {
  it("returns null when no prefix is given (full-bucket run)", () => {
    expect(parseBackfillScope(undefined)).toBeNull();
    expect(parseBackfillScope(null)).toBeNull();
    expect(parseBackfillScope("")).toBeNull();
    expect(parseBackfillScope("   ")).toBeNull();
  });

  it("normalizes a folder prefix to a trailing-slash scope with its category", () => {
    expect(parseBackfillScope("content-files/qbank/cardio")).toEqual({
      scope: "content-files/qbank/cardio/",
      cat: "qbank",
    });
    expect(parseBackfillScope("/content-files/flashcard/ent/ear/")).toEqual({
      scope: "content-files/flashcard/ent/ear/",
      cat: "flashcard",
    });
  });

  it("accepts a bare category root as a scope", () => {
    expect(parseBackfillScope("content-files/library/")).toEqual({
      scope: "content-files/library/",
      cat: "library",
    });
  });

  it("rejects path traversal and backslashes", () => {
    expect(() => parseBackfillScope("content-files/qbank/../osce/")).toThrow("Invalid prefix");
    expect(() => parseBackfillScope("content-files\\qbank\\x")).toThrow("Invalid prefix");
  });

  it("rejects non-content-files keyspaces", () => {
    expect(() => parseBackfillScope("content-staging/qbank/x/")).toThrow("Prefix must start");
    expect(() => parseBackfillScope("content/qbank/x/")).toThrow("Prefix must start");
  });

  it("rejects the bare keyspace root and unknown categories", () => {
    expect(() => parseBackfillScope("content-files/")).toThrow("Prefix must be under");
    expect(() => parseBackfillScope("content-files/unknown/x/")).toThrow("Prefix must be under");
  });

  it("rejects non-string prefixes", () => {
    expect(() => parseBackfillScope(42)).toThrow("must be a string");
  });

  it("covers every walkable category", () => {
    expect([...BACKFILL_CATEGORIES].sort()).toEqual(
      ["flashcard", "library", "osce", "qbank", "videos"].sort(),
    );
  });
});

describe("opBudget / ledgerFrom", () => {
  it("defaults to the free-safe budget without configuration", () => {
    expect(opBudget({})).toBe(FREE_SAFE_BUDGET);
    expect(opBudget(null)).toBe(FREE_SAFE_BUDGET);
    expect(opBudget(undefined)).toBe(FREE_SAFE_BUDGET);
    expect(ledgerFrom({})).toEqual({ used: 0, cap: FREE_SAFE_BUDGET, plan: "free" });
  });

  it("reads BULK_OP_BUDGET for paid instances, clamped to sanity", () => {
    expect(opBudget({ BULK_OP_BUDGET: "800" })).toBe(800);
    expect(opBudget({ BULK_OP_BUDGET: 800 })).toBe(800);
    expect(opBudget({ BULK_OP_BUDGET: "nope" })).toBe(FREE_SAFE_BUDGET);
    expect(opBudget({ BULK_OP_BUDGET: 5 })).toBe(20);
    // The clamp is the paid subrequest ceiling (900), not an arbitrary 2000:
    // a budget above the ~1000 subrequests a paid invocation may make dies
    // mid-loop instead of converging.
    expect(opBudget({ BULK_OP_BUDGET: 99999 })).toBe(PAID_SAFE_BUDGET);
  });

  it("follows the declared plan when no explicit budget is set", () => {
    expect(opBudget({}, "free")).toBe(FREE_SAFE_BUDGET);
    expect(opBudget({}, "paid")).toBe(PAID_SAFE_BUDGET);
    // An explicit override still wins over the plan.
    expect(opBudget({ BULK_OP_BUDGET: "120" }, "paid")).toBe(120);
    expect(ledgerFrom({}, "paid")).toEqual({ used: 0, cap: PAID_SAFE_BUDGET, plan: "paid" });
  });

  it("reserve scales with the cap but never starves small budgets", () => {
    expect(opReserve(40)).toBe(8);
    expect(opReserve(800)).toBe(32);
    expect(opReserve(20)).toBe(8);
    expect(opReserve(2000)).toBe(32);
  });
});

describe("copyPageSize never overspends the ledger", () => {
  /** A page costs one list() plus a get and a put per key. */
  const pageCost = (size: number) => 1 + 2 * size;

  it("keeps 1 + 2*pageSize within the budget for every starting point", () => {
    for (const cap of [20, 40, 64, 200, 800, 2000]) {
      const reserve = opReserve(cap);
      for (let used = 0; used < cap - reserve; used++) {
        const size = copyPageSize({ used, cap }, reserve);
        if (size === 0) continue;
        expect(pageCost(size)).toBeLessThanOrEqual(cap - reserve - used);
      }
    }
  });

  it("returns 0 rather than forcing a page it cannot afford", () => {
    // 1-2 available is below the cost of a minimal page.
    for (const avail of [0, 1, 2, COPY_PAGE_MIN_COST - 1]) {
      expect(copyPageSize({ used: 40 - 8 - avail, cap: 40 }, 8)).toBe(0);
    }
    expect(copyPageSize({ used: 40 - 8 - COPY_PAGE_MIN_COST, cap: 40 }, 8)).toBe(1);
  });

  it("leaves headroom rather than consuming all of it", () => {
    // The free-safe default is the case that regressed: 32 available, and the
    // old floor(avail/2) took 16 keys, costing 33 — one over budget on the very
    // first page of every run.
    const size = copyPageSize({ used: 0, cap: FREE_SAFE_BUDGET }, 8);
    expect(pageCost(size)).toBeLessThanOrEqual(32);
  });

  it("converges when the listing is always full", () => {
    // Simulate the copy loop: every page is full, so the ledger must be drawn
    // down and the loop must end without exceeding cap - reserve.
    for (const cap of [FREE_SAFE_BUDGET, 800]) {
      const reserve = opReserve(cap);
      const ledger = { used: 0, cap };
      let pages = 0;
      for (;;) {
        const size = copyPageSize(ledger, reserve);
        if (size === 0 || pages >= 50) break;
        ledger.used += pageCost(size);
        pages++;
      }
      expect(ledger.used).toBeLessThanOrEqual(cap - reserve);
      expect(pages).toBeGreaterThan(0);
    }
  });

  it("honours a caller page ceiling", () => {
    expect(copyPageSize({ used: 0, cap: 800 }, 32, 5)).toBe(5);
  });
});

describe("listingPageCap", () => {
  /**
   * THE livelock guard. A keyspace walk that may spend the whole ledger never
   * reaches the work: it advances its cursor past keys it had no budget to
   * adopt, the next run rescans from the top, and the import never converges.
   * The cap leaves at least three quarters of what remains for real work.
   */
  it("always leaves most of the ledger for work", () => {
    expect(listingPageCap({ used: 0, cap: 40 }, 8)).toBe(8);
    expect(listingPageCap({ used: 0, cap: 800 }, 32)).toBe(40); // hard ceiling
    expect(listingPageCap({ used: 30, cap: 40 }, 8)).toBe(1); // nearly spent
  });

  it("never returns zero (a walk of zero pages cannot advance anything)", () => {
    expect(listingPageCap({ used: 100, cap: 40 }, 8)).toBe(1);
    expect(listingPageCap({ used: 0, cap: 1 }, 0)).toBe(1);
  });

  it("scales the ceiling with the plan: free walks less than paid", () => {
    const free = listingPageCap({ used: 0, cap: 40, plan: "free" }, 8);
    const paid = listingPageCap({ used: 0, cap: PAID_SAFE_BUDGET, plan: "paid" }, 32);
    expect(free).toBeLessThan(paid);
    // The ceiling follows the DECLARED plan, not the size of the budget: a
    // ledger with a big cap but no plan declared still walks in free-safe
    // pages, so an operator who only set BULK_OP_BUDGET cannot widen a walk
    // past what the plan actually allows.
    expect(listingPageCap({ used: 0, cap: 800 }, 32)).toBe(FREE_LIST_PAGE_CAP);
  });
});

describe("the paid plan widens every per-run ceiling", () => {
  it("lists more pages and copies more keys per page", () => {
    const free = listingPageCap({ used: 0, cap: FREE_SAFE_BUDGET, plan: "free" }, 8);
    const paid = listingPageCap({ used: 0, cap: PAID_SAFE_BUDGET, plan: "paid" }, 32);
    expect(paid).toBeGreaterThan(free);
    expect(copyPageSize({ used: 0, cap: FREE_SAFE_BUDGET, plan: "free" }, 8)).toBeLessThan(
      copyPageSize({ used: 0, cap: PAID_SAFE_BUDGET, plan: "paid" }, 32),
    );
  });

  it("touches more files per run", () => {
    expect(filesPerRun({ used: 0, cap: FREE_SAFE_BUDGET, plan: "free" }, 500)).toBe(FREE_FILES_PER_RUN);
    expect(filesPerRun({ used: 0, cap: PAID_SAFE_BUDGET, plan: "paid" }, 500)).toBe(PAID_FILES_PER_RUN);
    // A request below the ceiling is honoured as asked.
    expect(filesPerRun({ used: 0, cap: PAID_SAFE_BUDGET, plan: "paid" }, 7)).toBe(7);
    expect(filesPerRun({ used: 0, cap: FREE_SAFE_BUDGET, plan: "free" }, 0)).toBe(1);
  });
});

describe("parseCopyPrefix", () => {
  it("normalizes both sides and reports their categories", () => {
    expect(parseCopyPrefix("content-files/qbank/cardio", "content-files/qbank/cardio-v2/")).toEqual({
      from: "content-files/qbank/cardio/",
      to: "content-files/qbank/cardio-v2/",
      fromCat: "qbank",
      toCat: "qbank",
    });
  });

  it("allows cross-category copies (reorganization is legitimate)", () => {
    const p = parseCopyPrefix("content-files/qbank/mixed-pack/", "/content-files/library/mixed-pack/");
    expect(p.fromCat).toBe("qbank");
    expect(p.toCat).toBe("library");
  });

  it("rejects identical and nesting prefixes (self-copy would loop forever)", () => {
    expect(() => parseCopyPrefix("content-files/qbank/a/", "content-files/qbank/a/")).toThrow("must differ");
    expect(() => parseCopyPrefix("content-files/qbank/a/", "content-files/qbank/a/b/")).toThrow("must not nest");
    expect(() => parseCopyPrefix("content-files/qbank/a/b/", "content-files/qbank/a/")).toThrow("must not nest");
  });

  it("rejects traversal, wrong keyspaces and unknown categories", () => {
    expect(() => parseCopyPrefix("content-files/qbank/../x/", "content-files/qbank/y/")).toThrow();
    expect(() => parseCopyPrefix("content-staging/qbank/a/", "content-files/qbank/b/")).toThrow("must start");
    expect(() => parseCopyPrefix("content-files/qbank/a/", "content-manifests/qbank/")).toThrow("must start");
    expect(() => parseCopyPrefix("", "content-files/qbank/b/")).toThrow("required");
  });
});

describe("escapeLike", () => {
  it("escapes backslash first, then wildcards, so a folder name matches only itself", () => {
    // Order matters: the backslash must be doubled before \% and \_ are
    // introduced, or the escape characters themselves get re-escaped.
    expect(escapeLike("cardio%")).toBe("cardio\\%");
    expect(escapeLike("ch_1")).toBe("ch\\_1");
    expect(escapeLike("a\\b")).toBe("a\\\\b");
    expect(escapeLike("100%_x\\y")).toBe("100\\%\\_x\\\\y");
    expect(escapeLike("plain")).toBe("plain");
  });
});

describe("backfill registry matching rule", () => {
  /**
   * The endpoint matches candidates against content_objects by EXACT
   * published_r2_key only. This test documents why: the Awwad-style corpus
   * puts the same filename in every chapter folder, so any tail-filename
   * heuristic collides across folders and rewrites records onto the wrong
   * file. Simulates the rule — a Map.get on the full key — against that
   * layout to prove the second pack.json is adopted fresh, never "matched".
   */
  it("same filename in different folders never matches the same object", () => {
    const existingByPub = new Map<string, { id: string }>([
      ["content-files/qbank/chapter-1/pack.json", { id: "obj-1" }],
    ]);
    const candidate = "content-files/qbank/chapter-2/pack.json";
    expect(existingByPub.get(candidate)).toBeUndefined();
    // …while the file that WAS adopted still matches exactly.
    expect(existingByPub.get("content-files/qbank/chapter-1/pack.json")?.id).toBe("obj-1");
  });
});
