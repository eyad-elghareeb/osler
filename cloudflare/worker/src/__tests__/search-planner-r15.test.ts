import { env } from "cloudflare:test";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { clearR2JsonMemo } from "../caching";
import { clearPublishedCache, ensureSearchSchema, runMatch, searchContent } from "../search-index";

/**
 * Round-15 search planner/cache pins:
 *  - the MATCH query drives from FTS (CROSS JOIN), so the cohort filter
 *    cannot talk the planner into evaluating MATCH per document row;
 *  - the page layer returns the same order/total the candidate layer
 *    ranked, with display columns joined back for the page only;
 *  - the published-set cache is keyed by semester as well as cohort;
 *  - category manifests are read in parallel, not in series.
 */

function manifest(uid: string, path: string): string {
  return JSON.stringify({
    type: "qbank",
    version: 1,
    items: [{ uid, title: uid, type: "quiz", path, files: ["questions.json"], images: [], items: [] }],
  });
}

async function seedDoc(id: number, semester: string | null, packUid: string, title: string) {
  await env.DB.prepare(
    `INSERT INTO search_docs (id, doc_key, kind, category, cohort_id, semester_id, pack_uid, pack_title,
       item_id, item_index, title, title_fold, snippet, updated_at)
     VALUES (?, ?, 'question', 'qbank', 'default', ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).bind(id, `doc-${id}`, semester, packUid, packUid, `q${id}`, id, title, title.toLowerCase(), title).run();
  await env.DB.prepare("INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)")
    .bind(id, title.toLowerCase(), title.toLowerCase()).run();
}

async function seedState(semester: string, category = "qbank", version = "v1") {
  await env.DB.prepare(
    `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, content_version)
     VALUES ('default', ?, ?, 1, 1, 0, ?)`,
  ).bind(semester, category, version).run();
}

function bucket(objects: Record<string, string>, probe?: { active: number; max: number }) {
  return {
    async get(key: string) {
      if (probe) {
        probe.active += 1;
        probe.max = Math.max(probe.max, probe.active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        probe.active -= 1;
      }
      const text = objects[key];
      if (text === undefined) return null;
      return { size: text.length, etag: `"${key}"`, text: async () => text };
    },
  };
}

describe("search planner and published-set cache (r15)", () => {
  beforeEach(async () => {
    await ensureSearchSchema(env.DB);
    for (const table of ["search_fts", "search_docs", "search_state"]) {
      await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
    }
    clearPublishedCache();
    clearR2JsonMemo();
  });

  // The D1 is shared across test files in this pool: leave no docs,
  // state rows or cached published sets behind for the next file.
  afterAll(async () => {
    for (const table of ["search_fts", "search_docs", "search_state"]) {
      await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
    }
    clearPublishedCache();
    clearR2JsonMemo();
  });

  it("runMatch keeps rank order and total through the page join", async () => {
    await seedDoc(1, null, "pack-a", "potassium in renal failure");
    await seedDoc(2, null, "pack-a", "potassium");
    await seedDoc(3, null, "pack-a", "hyperkalemia and potassium handling");
    const filter = {
      sql: "AND d.cohort_id = ? AND ((d.category = ? AND d.pack_uid IN (SELECT value FROM json_each(?)))) AND d.semester_id IS NULL",
      binds: ["default", "qbank", JSON.stringify(["pack-a"])],
    };
    const page = await runMatch(env.DB, '(title:"potassium"* OR body:"potassium"*)', ["potassium"], "potassium", 2, 0, filter);
    expect(page.total).toBe(3);
    expect(page.items).toHaveLength(2);
    // Exact-title boost puts the one-word title first.
    expect(page.items[0].title).toBe("potassium");
    const rest = await runMatch(env.DB, '(title:"potassium"* OR body:"potassium"*)', ["potassium"], "potassium", 2, 2, filter);
    expect(rest.total).toBe(3);
    expect(rest.items).toHaveLength(1);
    expect(new Set([...page.items, ...rest.items].map((i) => i.itemId)).size).toBe(3);
  });

  it("published set does not leak across semesters with equal version stamps", async () => {
    await seedDoc(1, "7", "pack-a", "potassium semester seven");
    await seedDoc(2, "8", "pack-b", "potassium semester eight");
    await seedState("7");
    await seedState("8");
    const key = "content-manifests/qbank/manifest.json";
    const sem7 = { DB: env.DB, COHORT: "default", SEMESTER: "7", CONTENT: bucket({ [key]: manifest("pack-a", "a/") }) };
    const sem8 = { DB: env.DB, COHORT: "default", SEMESTER: "8", CONTENT: bucket({ [key]: manifest("pack-b", "b/") }) };
    const first = await searchContent(sem7 as any, { query: "potassium" });
    const second = await searchContent(sem8 as any, { query: "potassium" });
    expect(first.ok && first.page.items.map((i) => i.packUid)).toEqual(["pack-a"]);
    expect(second.ok && second.page.items.map((i) => i.packUid)).toEqual(["pack-b"]);
  });

  it("category manifests are fetched in parallel on a cold cache", async () => {
    await seedDoc(1, null, "pack-a", "potassium");
    for (const category of ["qbank", "flashcard", "osce"]) await seedState("", category);
    const probe = { active: 0, max: 0 };
    const objects: Record<string, string> = {
      "content-manifests/qbank/manifest.json": manifest("pack-a", "a/"),
      "content-manifests/flashcard/manifest.json": manifest("pack-a", "a/"),
      "content-manifests/osce/manifest.json": manifest("pack-a", "a/"),
    };
    const scoped = { DB: env.DB, COHORT: "default", SEMESTER: "", CONTENT: bucket(objects, probe) };
    const outcome = await searchContent(scoped as any, { query: "potassium" });
    expect(outcome.ok).toBe(true);
    expect(probe.max).toBeGreaterThan(1);
  });

  it("a verb-form query finds the base form", async () => {
    await seedDoc(1, null, "pack-a", "diagnose heart failure");
    await seedState("");
    const key = "content-manifests/qbank/manifest.json";
    const scoped = { DB: env.DB, COHORT: "default", SEMESTER: "", CONTENT: bucket({ [key]: manifest("pack-a", "a/") }) };
    const outcome = await searchContent(scoped as any, { query: "diagnosing" });
    expect(outcome.ok && outcome.page.items.map((i) => i.title)).toEqual(["diagnose heart failure"]);
    expect(outcome.ok && outcome.page.corrected).toEqual([]);
  });
});
