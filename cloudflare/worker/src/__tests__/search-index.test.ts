import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearPublishedCache,
  ensureSearchSchema,
  extractPackDocuments,
  makeSnippet,
  markSearchDirty,
  resyncFromManifest,
  syncPublishedState,
  refreshCategory,
  refreshDirtyCategories,
  searchStateHasCappedPacks,
  searchContent,
  searchStatus,
} from "../search-index";
import { buildQidIndex, collectQuestionRefs } from "../qid-index";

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
  clearPublishedCache();
});

describe("the state table's columns are asked for, not guessed", () => {
  it("finds capped_packs on a real migrated database", async () => {
    await ensureSearchSchema(env.DB);
    expect(await searchStateHasCappedPacks(env.DB)).toBe(true);
  });

  // This drives 2,001 documents through a real D1, which is the heaviest thing
  // in the suite; under a loaded CI runner it has taken over six seconds. The
  // timeout is explicit rather than a raised global default, so the next person
  // to hit a slow test here fixes that test instead of loosening the suite.
  it("records the capped pack count on a real database", async () => {
    // The reviewer's shape: questions nested inside a single passage. The count
    // is the smallest that still crosses MAX_DOCS_PER_PACK (2000): one more than
    // the cap, which is all this test needs to prove the pack is capped and the
    // count recorded. 2,500 bought nothing and cost a fifth of the runtime.
    const huge: PackSpec = {
      uid: "quiz-huge-passage",
      title: "Huge Passage",
      path: "huge/",
      file: "questions.json",
      data: {
        type: "questions",
        passages: [
          {
            id: "p1",
            content: "A long passage about heart failure.",
            questions: Array.from({ length: 2001 }, (_, i) => ({ id: `hq${i}`, question: `Nested question ${i} about heart failure`, options: ["a", "b"], correct: 0 })),
          },
        ],
      },
    };
    await env.CONTENT.put(`content-files/${CATEGORY}/${huge.path}${huge.file}`, JSON.stringify(huge.data));
    try {
      await publish([huge]);
      // A write ledger big enough for 2,000 documents in one pass: this case
      // pins the capped-pack recording, and a default free-plan pass now
      // deliberately stops partial long before 2,000 documents land (see
      // search-refresh-bounded.test.ts).
      const result = await refreshCategory(env, CATEGORY, { ledger: { used: 0, cap: 900, rowsWritten: 0, rowsWriteCap: 100_000 } });
      expect(result.cappedPacks).toBe(1);
      const state = await env.DB.prepare("SELECT doc_count, capped_packs FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
      expect(state.doc_count).toBe(2000);
      expect(state.capped_packs).toBe(1);
    } finally {
      await env.CONTENT.delete(`content-files/${CATEGORY}/${huge.path}${huge.file}`);
    }
  }, 30_000);
});

describe("build", () => {
  it("indexes a published pack's questions", async () => {
    await publish([STEM_PACK]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.error).toBeUndefined();
    expect(result.complete).toBe(true);
    expect(result.documents).toBe(3);

    const outcome = await searchContent(env, { query: "culprit artery" });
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
    const outcome = await searchContent(env, { query: "potassium" });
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
    const bareAlef = await searchContent(env, { query: "الم" });
    expect(bareAlef.ok).toBe(true);
    if (!bareAlef.ok) return;
    expect(bareAlef.page.total).toBeGreaterThan(0);
    expect(bareAlef.page.items.map((i) => i.itemId)).toContain("ar-q-002");

    // Typed without the definite article, authored with it (الصدر).
    const noArticle = await searchContent(env, { query: "صدر" });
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
    const outcome = await searchContent(env, { query: "كتاب" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items[0]?.itemId).toBe("v-1");
  });

  it("matches a half-typed word on a prefix", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env, { query: "hyperkal" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items.length).toBeGreaterThan(0);
  });

  it("finds a misspelled word and says what it matched instead", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env, { query: "potasium" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items.length).toBeGreaterThan(0);
    expect(outcome.page.corrected).toContain("potassium");
  });

  it("says nothing about corrections when the query already matched", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env, { query: "potassium" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.corrected).toEqual([]);
  });

  it("finds the singular documents for a plural query, beside plural ones", async () => {
    // The corpus holds both spellings. Before the singular query variant,
    // `infections*` matched only the plural document and the typo pass never
    // ran (pass 1 was non-empty), so the singular stem was silently absent.
    const pack: PackSpec = {
      uid: "quiz-infections",
      title: "Infections",
      path: "infections/",
      file: "questions.json",
      data: {
        type: "questions",
        questions: [
          { id: "sing-1", question: "Urinary tract infection in pregnancy: first line?", options: ["A", "B"], explanation: "Culture first." },
          { id: "plur-1", question: "Recurrent infections in a child suggest what?", options: ["A", "B"], explanation: "Immunodeficiency workup." },
        ],
      },
    };
    await publish([pack]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env, { query: "infections" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items.map((i) => i.itemId).sort()).toEqual(["plur-1", "sing-1"]);
    expect(outcome.page.corrected).toEqual([]);
  });

  it("finds an Arabic word joined to its clause by a conjunction", async () => {
    const pack: PackSpec = {
      uid: "quiz-arabic-clitic",
      title: "Arabic Clitic",
      path: "arabic-clitic/",
      file: "questions.json",
      data: {
        type: "questions",
        questions: [
          { id: "clitic-1", question: "حالة طارئة وصدر المريض يؤلمه مع ضيق نفس", options: ["أ", "ب"] },
          { id: "plain-1", question: "مريض يعاني من صداع شديد", options: ["أ", "ب"] },
        ],
      },
    };
    await publish([pack]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env, { query: "صدر" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items.map((i) => i.itemId)).toContain("clitic-1");
  });

  it("rescues a transposed Arabic root instead of returning an empty page", async () => {
    const pack: PackSpec = {
      uid: "quiz-arabic-diabetes",
      title: "Arabic Diabetes",
      path: "arabic-diabetes/",
      file: "questions.json",
      data: {
        type: "questions",
        questions: [
          { id: "dm-1", question: "مرض السكري ومضاعفاته على الكلية والشبكية", options: ["أ", "ب"] },
        ],
      },
    };
    await publish([pack]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env, { query: "السكير" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.items.map((i) => i.itemId)).toContain("dm-1");
    expect(outcome.page.corrected).toContain("السكري");
  });

  it("searches an instance with more packs than D1 binds parameters", async () => {
    // The publication filter used to bind one parameter per published pack;
    // it now travels as one JSON bind per category. 150 packs is past the
    // bound-parameter ceiling the old shape was chunking around. Documents
    // are seeded directly: a refresh pass is op-budgeted and rotates by the
    // hour, so building 150 packs through it would take simulated hours.
    const packs: PackSpec[] = Array.from({ length: 150 }, (_, i) => ({
      uid: `quiz-many-${i}`,
      title: `Many ${i}`,
      path: `many-${i}/`,
      file: "questions.json",
      data: { type: "questions", questions: [] },
    }));
    await publish(packs);
    for (let i = 0; i < packs.length; i++) {
      const title = `Hyperkalemia management question ${i}`;
      const inserted = await env.DB.prepare(
        `INSERT INTO search_docs (doc_key, kind, category, cohort_id, semester_id, pack_uid, pack_title, item_id, item_index, lang, title, title_fold, snippet, updated_at)
         VALUES (?, 'question', ?, 'default', NULL, ?, ?, ?, 0, 'en', ?, ?, ?, 1) RETURNING id`,
      ).bind(`many-${i}`, CATEGORY, packs[i].uid, packs[i].title, `many-q-${i}`, title, title.toLowerCase(), title)
        .first<{ id: number }>();
      await env.DB.prepare(`INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)`)
        .bind(inserted!.id, title.toLowerCase(), title.toLowerCase()).run();
    }
    await env.DB.prepare(
      `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, content_version)
       VALUES ('default', '', ?, 1, 150, 0, 'many-v1')
       ON CONFLICT (cohort_id, semester_id, category) DO UPDATE SET indexed_at = 1, doc_count = 150, dirty = 0, content_version = 'many-v1'`,
    ).bind(CATEGORY).run();
    clearPublishedCache();
    const outcome = await searchContent(env, { query: "hyperkalemia", limit: 5 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.total).toBe(150);
    expect(outcome.page.items).toHaveLength(5);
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
    const before = await searchContent(env, { query: "culprit artery" });
    expect(before.ok && before.page.total).toBe(1);

    // The pack is gone from the manifest: unpublished, renamed or deleted —
    // the index cannot tell the difference and does not need to.
    await publish([ARABIC_PACK]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.deletedPacks).toBe(1);

    const after = await searchContent(env, { query: "culprit artery" });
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
    const outcome = await searchContent(env, { query: "culprit artery" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.total).toBe(1);
    expect(outcome.page.items[0].packUid).toBe("quiz-cardiology-acs");
    expect(outcome.page.items[0].packTitle).toBe("ACS");
  });
});

describe("withdrawal takes effect immediately, without waiting for the cron", () => {
  it("stops serving a pack the moment the manifest stops listing it", async () => {
    await publish([STEM_PACK, ARABIC_PACK]);
    await refreshCategory(env, CATEGORY);
    const before = await searchContent(env, { query: "culprit artery" });
    expect(before.ok && before.page.total).toBe(1);

    // Unpublish STEM_PACK: exactly what the manifest write does, and no
    // refresh. The hourly sweep has not run and will not for up to an hour.
    await publish([ARABIC_PACK]);
    await syncPublishedState(env, CATEGORY, ["quiz-arabic-clinical-quiz"], "2", Date.now());
    clearPublishedCache();

    const after = await searchContent(env, { query: "culprit artery" });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    // The stem and its snippet are content: neither may survive withdrawal.
    expect(after.page.total).toBe(0);
    expect(after.page.items).toEqual([]);
  });

  it("refuses a withdrawn pack even when the delete never landed", async () => {
    // The belt-and-braces case: syncPublishedState's delete failed (or the row
    // was written by an older version), so the index still holds the pack. The
    // version check at query time is what keeps the promise.
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    await env.CONTENT.put(MANIFEST_KEY, manifestFor([]));
    await env.DB.prepare("UPDATE search_state SET content_version = ? WHERE category = ?").bind("99", CATEGORY).run();
    clearPublishedCache();

    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs").first<{ n: number }>();
    expect(Number(rows?.n)).toBe(3); // the rows are still there...

    const outcome = await searchContent(env, { query: "culprit artery" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.total).toBe(0); // ...and still not served
    expect(outcome.page.items).toEqual([]);
  });

  it("fails the search rather than serve unverified results when publication cannot be read", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    clearPublishedCache();
    const broken = {
      DB: env.DB,
      CONTENT: {
        get: async () => {
          throw new Error("r2 unavailable");
        },
      },
    };
    const outcome = await searchContent(broken, { query: "culprit artery" });
    // Not an empty page: we could not check what is published, so we do not
    // claim there is nothing.
    expect(outcome.ok).toBe(false);
  });

  it("keeps new content delayed instead of blocking the publish on it", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    // A newly published pack, marked stale, not yet indexed.
    await publish([STEM_PACK, ARABIC_PACK]);
    await syncPublishedState(
      env,
      CATEGORY,
      ["quiz-cardiology-acute-coronary", "quiz-arabic-clinical-quiz"],
      "3",
      Date.now(),
    );
    clearPublishedCache();
    const outcome = await searchContent(env, { query: "ألم" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.stale).toBe(true); // the new pack is not searchable yet
    expect(outcome.page.items).toEqual([]); // and the old pack is still served
    const stillThere = await searchContent(env, { query: "culprit artery" });
    expect(stillThere.ok && stillThere.page.total).toBe(1);
  });
});

describe("a manifest written outside the publish flow", () => {
  it("reconciles from the bytes on disk, so an operator withdrawal still takes effect", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    // An operator drops the pack by uploading a manifest that no longer lists
    // it. Nothing calls syncPublishedState; resyncFromManifest is the hook.
    await env.CONTENT.put(MANIFEST_KEY, manifestFor([]));
    clearPublishedCache();
    const result = await resyncFromManifest(env, CATEGORY);
    expect(result.deletedPacks).toBe(1);
    const outcome = await searchContent(env, { query: "culprit artery" });
    expect(outcome.ok && outcome.page.total).toBe(0);
  });

  it("treats a deleted manifest as nothing published", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    await env.CONTENT.delete(MANIFEST_KEY);
    clearPublishedCache();
    await resyncFromManifest(env, CATEGORY);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs").first<{ n: number }>();
    expect(Number(rows?.n)).toBe(0);
  });
});

describe("a manifest that is gone, or unreadable", () => {
  it("clears the rows instead of leaving them behind a zero count", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    await env.CONTENT.delete(MANIFEST_KEY);
    clearPublishedCache();

    const result = await refreshCategory(env, CATEGORY);
    expect(result.deletedPacks).toBe(1);
    const docs = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs").first<{ n: number }>();
    expect(Number(docs?.n)).toBe(0);
    const state = await env.DB.prepare("SELECT * FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.doc_count).toBe(0);
    expect(state.dirty).toBe(0);

    const outcome = await searchContent(env, { query: "culprit artery" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.total).toBe(0);
  });

  it("treats an unreadable manifest as a failure and keeps the rows", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const broken = {
      DB: env.DB,
      CONTENT: {
        get: async () => {
          throw new Error("r2 unavailable");
        },
      },
    };
    const result = await refreshCategory(broken, CATEGORY);
    expect(result.complete).toBe(false);
    expect(result.error).toMatch(/could not be read/);
    const docs = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs").first<{ n: number }>();
    expect(Number(docs?.n)).toBe(3); // untouched
    const state = await env.DB.prepare("SELECT * FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.dirty).toBe(1);
    expect(state.last_error).toMatch(/could not be read/);
  });
});

describe("a refresh that does not finish", () => {
  it("stays dirty, keeps the last complete index time, and serves nothing withdrawn", async () => {
    await publish([STEM_PACK, ARABIC_PACK]);
    await refreshCategory(env, CATEGORY);
    const before = await env.DB.prepare("SELECT indexed_at FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();

    // Withdraw the first pack, then run a refresh with a budget that only
    // reaches the first pack it meets.
    await publish([ARABIC_PACK]);
    await syncPublishedState(env, CATEGORY, ["quiz-arabic-clinical-quiz"], "7", Date.now());
    clearPublishedCache();
    const result = await refreshCategory(env, CATEGORY, { ledger: { used: 0, cap: 9 } });
    expect(result.complete).toBe(false);

    const state = await env.DB.prepare("SELECT * FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.dirty).toBe(1);
    expect(state.last_error).toBe("partial");
    // "Indexed just now" would be a lie when half the category was skipped.
    expect(state.indexed_at).toBe(before.indexed_at);

    const withdrawn = await searchContent(env, { query: "culprit artery" });
    expect(withdrawn.ok && withdrawn.page.total).toBe(0);
  });

  it("collapses a duplicated item id instead of failing the whole category", async () => {
    // Two questions with the same id in one pack, a realistic import defect.
    // Delete-then-insert turned this into a doc_key UNIQUE failure: the
    // refresh threw, the category stayed dirty, and every hourly pass
    // re-billed the packs before it and threw again. The diff collapses the
    // duplicate (last occurrence wins) and the refresh completes.
    const broken = {
      ...STEM_PACK,
      uid: "quiz-broken",
      title: "Broken",
      path: "broken/",
      data: {
        type: "questions",
        questions: [
          { id: "dup", question: "First copy about pericarditis" },
          { id: "dup", question: "Second copy about pericarditis" },
        ],
      },
    };
    await publish([STEM_PACK, broken]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.complete).toBe(true);
    expect(result.error).toBeUndefined();

    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE pack_uid = ?").bind("quiz-broken").first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
    const good = await searchContent(env, { query: "culprit artery" });
    expect(good.ok && good.page.total).toBe(1);
    const dup = await searchContent(env, { query: "pericarditis" });
    expect(dup.ok && dup.page.total).toBe(1);
    const state = await env.DB.prepare("SELECT * FROM search_state WHERE category = ?").bind(CATEGORY).first<any>();
    expect(state.dirty).toBe(0);
  });
});

describe("the status reports its own footprint", () => {
  it("reports stored bytes and the database size, and says ok well under the ceiling", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const status = await searchStatus(env.DB);
    expect(status.documents).toBe(3);
    expect(status.documentBytes).toBeGreaterThan(0);
    expect(status.databaseBytes).toBeGreaterThan(0);
    expect(status.ceilingBytes).toBe(500 * 1024 * 1024);
    expect(status.warning).toBe("ok");
    expect(status.usagePercent).toBeLessThan(1);
  });

  it("warns as the database approaches the ceiling it was given", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const size = (await searchStatus(env.DB)).databaseBytes ?? 1;
    // A ceiling this close to the real file size is what an instance near the
    // limit looks like to this code; the arithmetic is the thing under test,
    // not the size of a test database.
    const approaching = await searchStatus(env.DB, "default", { ceilingBytes: Math.ceil(size / 0.75) });
    expect(approaching.warning).toBe("approaching");
    const critical = await searchStatus(env.DB, "default", { ceilingBytes: Math.ceil(size / 0.95) });
    expect(critical.warning).toBe("critical");
    expect(critical.usagePercent).toBeGreaterThan(90);
  });

  it("keeps the warning honest when the size cannot be read", async () => {
    // A database that answers the state query but not the probe: the status
    // must not report "ok" for a number it never got.
    const status = await searchStatus({
      prepare: () => {
        throw new Error("nope");
      },
    } as unknown as D1Database);
    expect(status.warning).toBeNull();
    expect(status.databaseBytes).toBeNull();
  });
});

describe("the three states, kept apart", () => {
  it("reports 'not built' rather than 'no results' on an index that was never built", async () => {
    const outcome = await searchContent(env, { query: "anything" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.built).toBe(false);
    expect(outcome.page.total).toBe(0);
  });

  it("reports 'built, nothing matched' after a real build", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    const outcome = await searchContent(env, { query: "zzzznotathing" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.page.built).toBe(true);
    expect(outcome.page.total).toBe(0);
  });

  it("reports a failure instead of an empty page when the index is broken", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    await env.DB.prepare("DROP TABLE search_fts").run();
    const outcome = await searchContent(env, { query: "potassium" });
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

/* ── the question-reference index (qid-index.ts) ───────────────────── */

const QID_KEY = `content-files/${CATEGORY}/qid-index.json`;

async function readQidIndex(): Promise<{ version: number; entries: Record<string, [string, string]> } | null> {
  const object = await env.CONTENT.get(QID_KEY);
  if (!object) return null;
  return JSON.parse(await object.text());
}

describe("the question-reference index", () => {
  it("keys every question by the path-qualified alias until the content carries an id", async () => {
    await env.CONTENT.delete(QID_KEY);
    await publish([STEM_PACK]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.complete).toBe(true);
    expect(result.refs).toBe(3);

    const index = await readQidIndex();
    expect(index).not.toBeNull();
    expect(index!.version).toBe(1);
    expect(index!.entries["CARDIOLOGY/ACUTE-CORONARY#Q-AC-001"]).toEqual(["cardiology/acute-coronary", "q-ac-001"]);
    await env.CONTENT.delete(QID_KEY);
  });

  it("keys a stored id additively — verbatim, bare number and alias — and covers prompts, EMQ stems and passage questions", async () => {
    await env.CONTENT.delete(QID_KEY);
    const mixed: PackSpec = {
      uid: "quiz-ent-mock-01",
      title: "ENT 01",
      path: "ent/mock-01/",
      file: "questions.json",
      data: {
        type: "questions",
        questions: [{ id: "q-e-001", qid: "Q-1042", question: "A patient has vertigo.", options: ["a", "b"], correct: 0, explanation: "BPPV is positional." }],
        prompts: [{ id: "w1", prompt: "Outline the management of epistaxis." }],
        emqs: [{ id: "emq1", theme: "Dizziness", stems: [{ id: "e1", question: "Spinning sensation on turning the head." }] }],
        passages: [{ id: "p1", content: "A passage.", questions: [{ id: "pq1", question: "Which nerve is affected?" }] }],
      },
    };
    await publish([mixed]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.complete).toBe(true);

    const index = await readQidIndex();
    // All three names for the same item: the stored form a paste carries,
    // the bare number a typed search looks up, and the pre-numbering alias.
    // Any one replacing the others is a ref that used to resolve and stops.
    expect(index!.entries["Q-1042"]).toEqual(["ent/mock-01", "q-e-001"]);
    expect(index!.entries["1042"]).toEqual(["ent/mock-01", "q-e-001"]);
    expect(index!.entries["ENT/MOCK-01#Q-E-001"]).toEqual(["ent/mock-01", "q-e-001"]);
    expect(index!.entries["ENT/MOCK-01#W1"]).toEqual(["ent/mock-01", "w1"]);
    expect(index!.entries["ENT/MOCK-01#E1"]).toEqual(["ent/mock-01", "e1"]);
    expect(index!.entries["ENT/MOCK-01#PQ1"]).toEqual(["ent/mock-01", "pq1"]);

    await env.CONTENT.delete(`content-files/${CATEGORY}/${mixed.path}${mixed.file}`);
    await env.CONTENT.delete(QID_KEY);
  });

  it("agrees with the manifest on every pack path, and a partial pass leaves the file alone", async () => {
    await env.CONTENT.delete(QID_KEY);
    await publish([STEM_PACK, ARABIC_PACK]);
    const complete = await refreshCategory(env, CATEGORY);
    expect(complete.complete).toBe(true);

    const manifest = JSON.parse(await (await env.CONTENT.get(MANIFEST_KEY))!.text());
    const packPaths = new Set<string>();
    const walk = (nodes: any[]) => {
      for (const node of nodes) {
        if (Array.isArray(node.items) && node.items.length > 0) walk(node.items);
        else if (Array.isArray(node.files) && node.files.length > 0) packPaths.add(String(node.path ?? "").replace(/\/+$/, ""));
      }
    };
    walk(manifest.items);

    const index = await readQidIndex();
    const indexedPaths = new Set(Object.values(index!.entries).map(([path]) => path));
    for (const path of indexedPaths) expect(packPaths.has(path)).toBe(true);
    for (const path of packPaths) expect(indexedPaths.has(path)).toBe(true);

    // A pass that could not reach every pack must not replace the file: a
    // partial index answers "not found" for questions that exist, and the
    // panel cannot tell that apart from an ID typed wrong.
    const before = await (await env.CONTENT.get(QID_KEY))!.text();
    const partial = await refreshCategory(env, CATEGORY, { wall: 1 });
    expect(partial.complete).toBe(false);
    const after = await (await env.CONTENT.get(QID_KEY))!.text();
    expect(after).toBe(before);

    await env.CONTENT.delete(QID_KEY);
  });

  it("answers a typed number for a qid stored as a JSON number", async () => {
    await env.CONTENT.delete(QID_KEY);
    const numeric: PackSpec = {
      uid: "quiz-numeric-qid",
      title: "Numeric",
      path: "numeric/",
      file: "questions.json",
      data: {
        type: "questions",
        questions: [{ id: "n1", qid: 2002, question: "A stem.", options: ["a"], correct: 0 }],
      },
    };
    await publish([numeric]);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.complete).toBe(true);

    const index = await readQidIndex();
    expect(index!.entries["2002"]).toEqual(["numeric", "n1"]);
    expect(index!.entries["NUMERIC#N1"]).toEqual(["numeric", "n1"]);

    await env.CONTENT.delete(`content-files/${CATEGORY}/${numeric.path}${numeric.file}`);
    await env.CONTENT.delete(QID_KEY);
  });

  it("empties the index when the last pack is withdrawn, without waiting for a refresh", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    expect(Object.keys((await readQidIndex())!.entries).length).toBeGreaterThan(0);

    // The unpublish hand-off: the new manifest lists nothing. The panel
    // reads the index file directly, so it must stop naming the pack now.
    await syncPublishedState(env, CATEGORY, [], "2", Date.now());
    expect((await readQidIndex())!.entries).toEqual({});
    await env.CONTENT.delete(QID_KEY);
  });

  it("empties the index on a refresh whose manifest is gone", async () => {
    await publish([STEM_PACK]);
    await refreshCategory(env, CATEGORY);
    expect(Object.keys((await readQidIndex())!.entries).length).toBeGreaterThan(0);

    // An operator deleted the manifest object itself. The refresh deletes
    // the documents; the index file must not be left naming the packs.
    await env.CONTENT.delete(MANIFEST_KEY);
    const result = await refreshCategory(env, CATEGORY);
    expect(result.complete).toBe(true);
    expect(result.refs).toBe(0);
    expect((await readQidIndex())!.entries).toEqual({});
    await env.CONTENT.delete(QID_KEY);
  });
});

describe("question-reference collection", () => {
  it("skips items with no id rather than inventing a positional key", () => {
    const refs = collectQuestionRefs({ questions: [{ id: "q1" }, { question: "no id" }] }, "pack/");
    expect(refs).toEqual([{ ref: "PACK#Q1", path: "pack", id: "q1" }]);
  });

  it("does not fold a padded legacy id into a bare number", () => {
    const refs = collectQuestionRefs({ questions: [{ id: "q1", qid: "Q-007" }] }, "pack");
    expect(refs.map((r) => r.ref).sort()).toEqual(["PACK#Q1", "Q-007"]);
  });

  it("is deterministic when two packs claim the same id", () => {
    const index = buildQidIndex([
      { ref: "Q-1", path: "b", id: "q1" },
      { ref: "Q-1", path: "a", id: "q2" },
    ]);
    expect(index.entries["Q-1"]).toEqual(["a", "q2"]);
  });
});
