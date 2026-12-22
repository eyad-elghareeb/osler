import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { markSearchDirty, semesterPredicate } from "../search-index";
import { applyBaselineSchema, seedScope } from "./helpers/schema";

/**
 * The two properties that make the per-semester index worth its extra rows.
 *
 * 1. A semester-7 reader finds semester 7's documents AND the batch-wide ones,
 *    and does not find semester 8's. That OR is where a wrong parenthesis shows
 *    the wrong term's material — and it will not look broken, it will look like
 *    the search working.
 * 2. A semester publish marks ONLY its own slice dirty. If it also marks the
 *    batch-wide slice, every semester publish rebuilds the shared content and
 *    the per-semester index collapses into the per-cohort one at the moment it
 *    matters.
 *
 * Both run against the real baseline schema, because the point of each is the
 * SQL, and a stub cannot answer it.
 */

const db = () => (env as any).DB as D1Database;

beforeAll(async () => {
  await applyBaselineSchema(db());
  await seedScope(db());
  const insert = db().prepare(
    `INSERT INTO search_docs (doc_key, kind, category, cohort_id, semester_id, pack_uid, pack_title, title, title_fold, snippet, updated_at)
     VALUES (?, 'item', 'qbank', 'b1', ?, 'pack-a', 'Pack A', ?, ?, '', 1000)`,
  );
  await insert.bind("doc-sem-7", "sem-7", "semester seven doc", "semester seven doc").run();
  await insert.bind("doc-sem-8", "sem-8", "semester eight doc", "semester eight doc").run();
  await insert.bind("doc-batch", null, "batch wide doc", "batch wide doc").run();
});

async function titlesFor(semester: string): Promise<string[]> {
  const filter = semesterPredicate(semester);
  const rows = await db()
    .prepare(`SELECT d.title FROM search_docs d WHERE d.cohort_id = ? ${filter.sql} ORDER BY d.title`)
    .bind("b1", ...filter.binds)
    .all<{ title: string }>();
  return (rows.results ?? []).map((r) => r.title);
}

describe("the semester filter", () => {
  it("gives a semester-7 reader their own semester and the batch-wide documents, and not semester 8's", async () => {
    expect(await titlesFor("sem-7")).toEqual(["batch wide doc", "semester seven doc"]);
  });

  it("does the same for semester 8, symmetrically", async () => {
    expect(await titlesFor("sem-8")).toEqual(["batch wide doc", "semester eight doc"]);
  });

  it("gives a batch-level reader only the batch-wide documents", async () => {
    expect(await titlesFor("")).toEqual(["batch wide doc"]);
  });

  it("binds the semester as one parameter, so it cannot leak into the cohort or category filter", () => {
    expect(semesterPredicate("sem-7")).toEqual({ sql: "AND (d.semester_id = ? OR d.semester_id IS NULL)", binds: ["sem-7"] });
    expect(semesterPredicate("")).toEqual({ sql: "AND d.semester_id IS NULL", binds: [] });
  });
});

describe("markSearchDirty", () => {
  it("marks only the publishing semester's slice, never the batch-wide one", async () => {
    const result = await markSearchDirty({ DB: db(), COHORT: "b1", SEMESTER: "sem-7" }, ["qbank"], 2_000);
    expect(result).toEqual({ marked: ["qbank"], skipped: [] });
    const rows = await db()
      .prepare("SELECT semester_id, dirty FROM search_state WHERE cohort_id = 'b1' AND category = 'qbank'")
      .all<{ semester_id: string; dirty: number }>();
    const bySlice = new Map((rows.results ?? []).map((r) => [r.semester_id, Number(r.dirty)]));
    expect(bySlice.get("sem-7")).toBe(1);
    // The batch-wide slice is not even created by a semester publish, let alone
    // marked dirty: rebuilding it would re-read every shared pack.
    expect(bySlice.has("")).toBe(false);
    expect(bySlice.has("sem-8")).toBe(false);
  });

  it("marks the batch-wide slice when the publish is batch-wide", async () => {
    // A real searchable category: `library` is not in SEARCH_CATEGORIES, so the
    // first version of this test asserted a row that the code correctly never
    // wrote — and the swallowed error made it look like a schema problem.
    const result = await markSearchDirty({ DB: db(), COHORT: "b1", SEMESTER: null }, ["osce"], 3_000);
    expect(result).toEqual({ marked: ["osce"], skipped: [] });
    const row = await db()
      .prepare("SELECT semester_id, dirty FROM search_state WHERE cohort_id = 'b1' AND category = 'osce'")
      .first<{ semester_id: string; dirty: number }>();
    expect(row?.semester_id).toBe("");
    expect(Number(row?.dirty)).toBe(1);
  });

  it("says which categories it skipped instead of doing nothing quietly", async () => {
    const result = await markSearchDirty({ DB: db(), COHORT: "b1", SEMESTER: "sem-7" }, ["library"], 4_000);
    expect(result).toEqual({ marked: [], skipped: ["library"] });
  });

  it("reports a failed write rather than returning as if it worked", async () => {
    // A cohort that does not exist: the foreign key refuses the row, and the
    // caller must be able to see that instead of assuming search is dirty.
    const result = await markSearchDirty({ DB: db(), COHORT: "ghost", SEMESTER: "sem-7" }, ["qbank"], 5_000);
    expect(result.marked).toEqual([]);
    expect(typeof result.error).toBe("string");
    expect(result.error?.length).toBeGreaterThan(0);
  });
});
