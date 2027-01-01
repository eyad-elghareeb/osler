import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearPublishedCache, ensureSearchSchema, searchContent } from "../search-index";
import { purgeAssetEdges } from "../content";
import { filterQidIndexEntries } from "../ref-lookup";

/**
 * Security round 3 — search projections and content cache eviction must
 * follow the same visible set as the results themselves:
 *  - a typo correction is shown to the reader, so its vocabulary may only
 *    come from documents that reader may see (own semester, still
 *    published, not a blocked paid pack);
 *  - the qid index file is a projection of every pack, so serving it raw
 *    names withdrawn and blocked paid packs the manifest/search hide;
 *  - an edge purge must name the semester namespace the content route
 *    cached under, or a withdrawn/replaced semester asset stays served.
 */

const MANIFEST = JSON.stringify({
  type: "qbank",
  version: 1,
  items: [
    { uid: "pack-visible", title: "Visible", type: "quiz", path: "visible/", files: ["questions.json"], images: [], items: [] },
    { uid: "pack-paid", title: "Paid", type: "quiz", path: "paidpack/", files: ["questions.json"], images: [], items: [] },
    { uid: "pack-sem8", title: "Sem8", type: "quiz", path: "sem8pack/", files: ["questions.json"], images: [], items: [] },
  ],
});

async function seedDoc(docKey: string, semester: string | null, packUid: string, term: string) {
  await env.DB.prepare(
    `INSERT INTO search_docs (doc_key, kind, category, cohort_id, semester_id, pack_uid, pack_title, item_id, title, title_fold, snippet, updated_at)
     VALUES (?, 'question', 'qbank', 'default', ?, ?, 'T', 'q1', ?, ?, ?, 1)`,
  ).bind(docKey, semester, packUid, term, term, term).run();
  const row = await env.DB.prepare("SELECT id FROM search_docs WHERE doc_key = ?").bind(docKey).first<{ id: number }>();
  const id = Number(row!.id);
  await env.DB.prepare(`INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)`).bind(id, term, term).run();
}

beforeEach(async () => {
  await ensureSearchSchema(env.DB);
  for (const table of ["search_fts", "search_docs", "search_state"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
  }
  clearPublishedCache();
  await env.CONTENT.put("content-manifests/qbank/manifest.json", MANIFEST);
  await env.DB.prepare(
    `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, content_version)
     VALUES ('default', 'sem-7', 'qbank', 1000, 4, 0, 'v-r3')`,
  ).run();
  await seedDoc("r3-visible", "sem-7", "pack-visible", "visibleterm");
  await seedDoc("r3-sem8", "sem-8", "pack-sem8", "semesterterm");
  await seedDoc("r3-withdrawn", "sem-7", "pack-withdrawn", "withdrawnterm");
  await seedDoc("r3-paid", "sem-7", "pack-paid", "paidsecretterm");
});

const readerEnv = () => ({ DB: env.DB, CONTENT: env.CONTENT, COHORT: "default", SEMESTER: "sem-7" }) as any;

describe("typo correction vocabulary follows the visible set", () => {
  it("still corrects toward a term the reader may see", async () => {
    const outcome = await searchContent(readerEnv(), { query: "visibeterm" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.corrected).toContain("visibleterm");
    expect(outcome.page.total).toBe(1);
  });

  it("does not suggest a term that only exists in another semester", async () => {
    const outcome = await searchContent(readerEnv(), { query: "semesteterm" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.corrected).not.toContain("semesterterm");
    expect(outcome.page.total).toBe(0);
  });

  it("does not suggest a term from a withdrawn pack still in the index", async () => {
    const outcome = await searchContent(readerEnv(), { query: "withdrwnterm" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.corrected).not.toContain("withdrawnterm");
    expect(outcome.page.total).toBe(0);
  });

  it("does not suggest a term from a blocked paid pack", async () => {
    const outcome = await searchContent(
      readerEnv(),
      { query: "paidsecreterm" },
      { blockedPacks: new Set(["qbank/paidpack"]) },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.corrected).not.toContain("paidsecretterm");
    expect(outcome.page.total).toBe(0);
  });
});

describe("qid index projection filtering", () => {
  it("keeps only published, unblocked pack entries", () => {
    const entries: Record<string, [string, string]> = {
      "1": ["visible", "q1"],
      "2": ["paidpack", "q2"],
      "3": ["withdrawn", "q3"],
      "4": ["visible/", "q4"],
      "5": ["sem8pack", "q5"],
    };
    const kept = filterQidIndexEntries(
      entries,
      "qbank",
      new Set(["visible/", "paidpack/", "sem8pack/"]),
      new Set(["qbank/paidpack"]),
    );
    expect(Object.keys(kept).sort()).toEqual(["1", "4", "5"]);
  });
});

describe("edge purge namespaces", () => {
  it("evicts the semester namespace the content route cached under", async () => {
    const deleted: string[] = [];
    const purgeEnv = {
      CONTENT: env.CONTENT,
      COHORT: "default",
      COHORT_DEFAULT: "",
      SEMESTER: "sem-7",
    } as any;
    await purgeAssetEdges(purgeEnv, ["content-files/qbank/visible/images/fig.png"], {
      delete: async (key: Request) => void deleted.push(key.url),
    });
    expect(deleted.some((u) => u.includes("/c/default/s/sem-7/v1/content/qbank/visible/images/fig.png"))).toBe(true);
  });
});
