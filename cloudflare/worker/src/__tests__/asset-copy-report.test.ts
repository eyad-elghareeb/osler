import { describe, expect, it } from "vitest";
import { lastAssetCopyReports } from "../content";

/**
 * The asset-copy report is the one piece of state that crosses the
 * content/admin boundary: the publish path writes it when a pack is published,
 * and the admin routes read it to tell the operator which assets failed to
 * copy. If the seam ever gives each side its own Map, both sides keep working
 * and the report is simply always empty - a publish that half-failed reports
 * clean, which is the worst possible answer.
 *
 * These pin the two things that make that impossible: one module owns the
 * store, and the handler reads that same store rather than keeping a second
 * copy. dev's publish path writes the Map directly (there is no accessor pair
 * any more), so the guard pins the Map itself.
 */

/** Every source file, not one named file: a guard pinned to index.ts stops
 *  guarding the moment the code it protects moves, which is exactly what
 *  happened when the admin handler left index.ts. */
const ALL_SOURCES = import.meta.glob("../*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const sample = { written: ["images/a.png"], failed: [], scanned: 1, truncated: false, skipped: [] };

describe("asset copy reports", () => {
  it("round-trips a report through the module that owns it", () => {
    lastAssetCopyReports.set("pack-1", sample as any);
    expect(lastAssetCopyReports.get("pack-1")).toEqual(sample);
  });

  it("returns undefined for a pack that has not been published", () => {
    expect(lastAssetCopyReports.get("never-published")).toBeUndefined();
  });

  it("is not re-implemented anywhere else", () => {
    // A second `new Map<string, AssetCopyResult>()` anywhere is the failure this
    // test exists for: it compiles, it runs, and the report is permanently
    // empty. Exactly one source may declare it, and it must be the owner.
    const owners = Object.entries(ALL_SOURCES)
      .filter(([, text]) => text.includes("new Map<string, AssetCopyResult>()"))
      .map(([path]) => path);
    expect(owners).toEqual(["../content.ts"]);
    // And something outside the owner reads that same Map: the admin handler
    // reporting a publish result.
    const readers = Object.entries(ALL_SOURCES).filter(([path, text]) => path !== "../content.ts" && text.includes("lastAssetCopyReports.get("));
    expect(readers.length).toBeGreaterThanOrEqual(1);
  });
});
