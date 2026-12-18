import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ensureSearchSchema,
  extractPackDocuments,
  makeSnippet,
  markSearchDirty,
  refreshCategory,
  refreshDirtyCategories,
  searchContent,
  searchStatus,
} from "../search-index";

/**
 * The index, against a real D1 with a real FTS5 table in the Workers runtime —
 * not a mock. What is pinned here is the behaviour a student feels and the
 * behaviour a failure would hide:
 *
 *   - a published pack's questions are findable, by stem and by explanation;
 *   - a stem match outranks an explanation match;
 *   - Arabic is findable through the folds and through the article forms;
 *   - a half-typed word and a misspelled word both land;
 *   - a pack that is no longer published takes its documents with it;
 *   - "never indexed" and "nothing matched" are different answers, and a broken
 *     index is a third — never an empty page.
 */

const CATEGORY = "qbank";
const MANIFEST_KEY = `content-manifests/${CATEGORY}/manifest.json`;

interface PackSpec {
  uid: string;
  title: string;
  path: string;
  file: string;
  data: unknown;
}

function manifestFor(packs: PackSpec[]): string {
  const roots = new Map<string, any>();
  for (const pack of packs) {
    const node = {
      uid: pack.uid,
      title: pack.title,
      type: "quiz",
      path: pack.path,
      files: [pack.file],
      images: [],
      items: [],
    };
    const segments = pack.path.replace(/\/+$/, "").split("/");
    if (segments.length <= 1) {
      roots.set(pack.uid, node);
      continue;
    }
    // One branch node for the folder, the leaf beneath it.
    const branchPath = `${segments[0]}/`;
    const branch = roots.get(branchPath) ?? {
      uid: `quiz-${segments[0]}`,
      title: segments[0],
      type: "quiz",
      path: branchPath,
      files: [],
      images: [],
      items: [],
    };
    branch.items.push(node);
    roots.set(branchPath, branch);
  }
  return JSON.stringify({ type: CATEGORY, version: 1, items: Array.from(roots.values()) });
}

async function publish(packs: PackSpec[]) {
  await env.CONTENT.put(MANIFEST_KEY, manifestFor(packs));
  for (const pack of packs) {
    await env.CONTENT.put(`content-files/${CATEGORY}/${pack.path}${pack.file}`, JSON.stringify(pack.data));
  }
}

const STEM_PACK: PackSpec = {
  uid: "quiz-cardiology-acute-coronary",
  title: "Acute Coronary",
  path: "cardiology/acute-coronary/",
  file: "questions.json",
  data: {
    type: "questions",
    questions: [
      {
        id: "q-ac-001",
        question: "A 52-year-old man presents with crushing substernal chest pain. ECG shows ST elevation in II, III and aVF. What is the culprit artery?",
        options: ["LAD", "RCA", "LCx", "Left main"],
        correct: 1,
        explanation: "Inferior ST elevation localizes to the right coronary artery.",
        tags: ["cardiology", "STEMI"],
      },
      {
        id: "q-ac-002",
        question: "Which electrolyte disturbance most commonly causes peaked T waves?",
        options: ["Hypokalemia", "Hyperkalemia", "Hypocalcemia", "Hypernatremia"],
        correct: 1,
        explanation: "Peaked T waves are the earliest ECG sign of hyperkalemia; watch the potassium trend.",
        tags: ["electrolytes"],
      },
      {
        id: "q-ac-003",
        question: "A patient with renal failure has a potassium of 6.8 mmol/L. What is the first step?",
        options: ["Calcium gluconate", "Insulin and glucose", "Dialysis", "Furosemide"],
        correct: 0,
        explanation: "Membrane stabilization comes first when the ECG is abnormal.",
        tags: ["renal"],
      },
    ],
  },
};

const ARABIC_PACK: PackSpec = {
  uid: "quiz-arabic-clinical-quiz",
  title: "Arabic Clinical Quiz",
  path: "arabic-clinical-quiz/",
  file: "questions.json",
  data: {
    type: "questions",
    questions: [
      {
        id: "ar-q-001",
        question: "رجل يبلغ من العمر 58 عامًا يعاني من ألم صدري خلف القص ينتشر إلى الذراع الأيسر، مع ارتفاع في القطعة ST.",
        options: ["إعطاء النتروجليسرين", "التدخل التاجي عبر الجلد الفوري", "بدء حاصرات بيتا"],
        correct: 1,
        explanation: "يتطلب احتشاء عضلة القلب إعادة التروية الإسعافية.",
        tags: ["أمراض القلب", "STEMI"],
      },
      {
        id: "ar-q-002",
        question: "مريضة تعاني من ألم في الصدر عند الجهد مع ضيق نفس.",
        options: ["الذبحة الصدرية", "الالتهاب الرئوي", "الربو"],
        correct: 0,
        explanation: "ألم الصدر عند الجهد نموذج للذبحة الصدرية المستقرة.",
        tags: ["أمراض القلب"],
      },
    ],
  },
};

async function reset() {
  await ensureSearchSchema(env.DB);
  for (const table of ["search_fts", "search_docs", "search_state"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
  }
  // R2 has no prefix delete in the test harness; overwrite what the tests use.
  await env.CONTENT.delete(MANIFEST_KEY);
  for (const pack of [STEM_PACK, ARABIC_PACK]) {
    await env.CONTENT.delete(`content-files/${CATEGORY}/${pack.path}${pack.file}`);
  }
}

beforeEach(async () => {
  await reset();
});

describe("build", () => {
  it("indexes a published pack's questions", async () => {
    await publish([STEM_PACK]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.error).toBeUndefined();
    expect(result.complete).toBe(true);
    expect(result.documents).toBe(3);

    const outcome = await searchContent(env.DB, { query: "culprit artery" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.built).toBe(true);
    expect(outcome.page.total).toBe(1);
    expect(outcome.page.items[0].packUid).toBe("quiz-cardiology-acute-coronary");
    expect(outcome.page.items[0].itemId).toBe("q-ac-001");
    expect(outcome.page.items[0].itemIndex).toBe(1);
    expect(outcome.page.items[0].packTitle).toBe("Acute Coronary");
  });

  it("ranks a stem match above an explanation match", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env.DB, { query: "potassium" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const ids = outcome.page.items.map((i) => i.itemId);
    // q-ac-003 names potassium in the stem; q-ac-002 mentions it in the
    // explanation. The stem has to win.
    expect(ids[0]).toBe("q-ac-003");
    expect(ids).toContain("q-ac-002");
  });

  it("finds Arabic through the folds", async () => {
    await publish([ARABIC_PACK]);
    await refreshCategory(env, CATEGORY);

    // Typed with a bare alef, authored with a hamza alef.
    const bareAlef = await searchContent(env.DB, { query: "الم" });
    expect(bareAlef.ok).toBe(true);
    if (!bareAlef.ok) return;
    expect(bareAlef.page.total).toBeGreaterThan(0);
    expect(bareAlef.page.items.map((i) => i.itemId)).toContain("ar-q-002");

    // Typed without the definite article, authored with it (الصدر).
    const noArticle = await searchContent(env.DB, { query: "صدر" });
    expect(noArticle.ok).toBe(true);
    if (!noArticle.ok) return;
    expect(noArticle.page.items.map((i) => i.itemId)).toContain("ar-q-002");
  });

  it("finds Arabic written with harakat", async () => {
    await env.CONTENT.put(MANIFEST_KEY, manifestFor([ARABIC_PACK]));
    await env.CONTENT.put(
      `content-files/${CATEGORY}/${ARABIC_PACK.path}${ARABIC_PACK.file}`,
      JSON.stringify({
        type: "questions",
        questions: [{ id: "v-1", question: "كِتَابٌ في أَلَمِ الصَّدْر", options: ["أ", "ب"] }],
      }),
    );
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env.DB, { query: "كتاب" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items[0]?.itemId).toBe("v-1");
  });

  it("matches a half-typed word on a prefix", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env.DB, { query: "hyperkal" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items.length).toBeGreaterThan(0);
  });

  it("finds a misspelled word and says what it matched instead", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env.DB, { query: "potasium" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items.length).toBeGreaterThan(0);
    expect(outcome.page.corrected).toContain("potassium");
  });

  it("says nothing about corrections when the query already matched", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env.DB, { query: "potassium" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.corrected).toEqual([]);
  });
});

describe("freshness and deletion", () => {
  it("marks a category stale on a content change and clears it after a rebuild", async () => {
    await publish([STEM_PACK]);
    await markSearchDirty(env, [CATEGORY], Date.now());
    const dirtyStatus = await searchStatus(env.DB);
    expect(dirtyStatus.categories.find((c) => c.category === CATEGORY)?.dirty).toBe(true);

    const results = await refreshDirtyCategories(env, { categories: [CATEGORY] });
    expect(results[0]?.documents).toBe(3);
    const cleanStatus = await searchStatus(env.DB);
    expect(cleanStatus.categories.find((c) => c.category === CATEGORY)?.dirty).toBe(false);
    expect(cleanStatus.categories.find((c) => c.category === CATEGORY)?.docCount).toBe(3);
  });

  it("removes a pack's documents when the pack is no longer published", async () => {
    await publish([STEM_PACK, ARABIC_PACK]);
    await refreshCategory(env, CATEGORY);
    const before = await searchContent(env.DB, { query: "culprit artery" });
    expect(before.ok && before.page.total).toBe(1);

    // The pack is gone from the manifest: unpublished, renamed or deleted —
    // the index cannot tell the difference and does not need to.
    await publish([ARABIC_PACK]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.deletedPacks).toBe(1);

    const after = await searchContent(env.DB, { query: "culprit artery" });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.page.total).toBe(0);
    expect(after.page.built).toBe(true);
  });

  it("leaves no orphan documents behind when a pack is renamed", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const renamed = { ...STEM_PACK, uid: "quiz-cardiology-acs", title: "ACS", path: "cardiology/acs/" };
    await publish([renamed]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env.DB, { query: "culprit artery" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.total).toBe(1);
    expect(outcome.page.items[0].packUid).toBe("quiz-cardiology-acs");
    expect(outcome.page.items[0].packTitle).toBe("ACS");
  });
});

describe("the three states, kept apart", () => {
  it("reports 'not built' rather than 'no results' on an index that was never built", async () => {
    const outcome = await searchContent(env.DB, { query: "anything" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.built).toBe(false);
    expect(outcome.page.total).toBe(0);
  });

  it("reports 'built, nothing matched' after a real build", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env.DB, { query: "zzzznotathing" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.built).toBe(true);
    expect(outcome.page.total).toBe(0);
  });

  it("reports a failure instead of an empty page when the index is broken", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    await env.DB.prepare("DROP TABLE search_fts").run();
    const outcome = await searchContent(env.DB, { query: "potassium" });
    // The whole point: this is a failure, and the caller must be able to say so
    // rather than render "no results".
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toMatch(/search_fts|no such table/i);
  });

  it("records the error on the category when a build fails, and stays stale", async () => {
    await publish([STEM_PACK]);
    await env.DB.prepare("DROP TABLE search_docs").run();
    const result = await refreshCategory(env, CATEGORY);
    expect(result.complete).toBe(false);
    expect(result.error).toBeTruthy();
    const status = await searchStatus(env.DB);
    const row = status.categories.find((c) => c.category === CATEGORY);
    expect(row?.dirty).toBe(true);
    expect(row?.lastError).toBeTruthy();
  });
});

describe("extraction", () => {
  it("reads passage-backed questions and keeps the passage searchable", () => {
    const docs = extractPackDocuments(
      {
        type: "passages",
        passages: [
          {
            id: "p-1",
            content: "A 30-year-old woman with a known mitral stenosis presents with hemoptysis.",
            questions: [{ id: "q-1", question: "What is the most likely cause?", options: ["A", "B"] }],
          },
        ],
      },
      { category: CATEGORY, packUid: "bank-x", packTitle: "Valves", lang: null },
    );
    expect(docs).toHaveLength(1);
    expect(docs[0].docKey).toBe("question:qbank:bank-x:q-1");
    expect(docs[0].body).toContain("mitral stenosis");
  });

  it("skips a question with no stem instead of indexing an empty row", () => {
    const docs = extractPackDocuments(
      { type: "questions", questions: [{ id: "q-1", question: "   ", options: ["A"] }, { id: "q-2", question: "Real stem" }] },
      { category: CATEGORY, packUid: "quiz-x", packTitle: "X", lang: null },
    );
    expect(docs.map((d) => d.itemId)).toEqual(["q-2"]);
  });

  it("labels the language of a row from its own text", () => {
    const docs = extractPackDocuments(
      { type: "questions", questions: [{ id: "q-1", question: "ألم في الصدر" }, { id: "q-2", question: "Chest pain" }] },
      { category: CATEGORY, packUid: "quiz-x", packTitle: "X", lang: null },
    );
    expect(docs.map((d) => d.lang)).toEqual(["ar", "en"]);
  });
});

describe("snippets", () => {
  it("cuts around the match and keeps the authored characters", () => {
    const stem =
      "رجل يبلغ من العمر 58 عامًا يعاني من ألم صدري خلف القص ينتشر إلى الذراع الأيسر مع ارتفاع في القطعة ST في الأقطاب V1 إلى V4";
    const snippet = makeSnippet(stem, ["الم"], 80);
    expect(snippet).toContain("ألم");
    expect(snippet.length).toBeLessThanOrEqual(82);
  });

  it("returns the head when nothing matches", () => {
    const snippet = makeSnippet("a".repeat(300), ["zzz"], 50);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(51);
  });
});
