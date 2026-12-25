import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { foldText, indexText } from "../search-normalise";
import { wasmFoldText, wasmIndexText } from "../search-fold-wasm";
import { clearPublishedCache, ensureSearchSchema, refreshCategory, SEARCH_REFRESH_DAILY_COUNTER } from "../search-index";

/**
 * The Rust/WASM folding kernel (search-fold/kernel.rs) must be the
 * TypeScript fold, byte for byte — a subtle folding difference changes
 * what students find, silently, in Arabic only. This suite is the pin:
 * 20,000 deterministic fuzz strings over an edge-heavy alphabet plus hand
 * cases, both modes, exact equality. It runs in workerd (vitest pool), so
 * it also proves the CompiledWasm import instantiates in the real runtime.
 *
 * The one sanctioned difference is refusal: lone surrogates cannot cross
 * UTF-8, so the kernel returns null and the caller runs the TypeScript
 * fold. Everything else must match, including the empty string.
 */

const HAND_CASES = [
  "", " ", "ألم الصدر", "كلية الطب", "كِتَابٌ", "مـحـمـد", "والسكر والدم",
  "الدم", "باب", "شيء", "Guillain-Barré syndrome", "ﻻ إله", "ＡＢＣ１２３", "١٢٣ ۱۲۳",
  "ی ک ہ", "ٱقْرَأْ", "😀 قلب 🫀", "الم", "ال", "وال", "فالقلب بالدم كالسكر للمدرسة",
  "HbA1c 7.5٪ والضغط 120/80", "Œuvre ß øæ", "e\u0301 cafe\u0301", "ﷺ", "①②",
  "السُّكَّرِيّ من النوع الثاني Type 2 Diabetes", "أإآؤئ ةى", "ـ ــ",
  "İstanbul ısparta", "ﬀ ﬁ ﬂ", "½ ¼", "x² y³", "Ωμέγα αβγ", "привет", "中文 test",
];

function fuzzCorpus(count: number): string[] {
  // Deterministic LCG: the corpus is identical on every run and machine, so
  // a failure names a reproducible input, not a flaky seed.
  let seed = 0x12345678;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pool = [
    ..."ابتثجحخدذرزسشصضطظعغفقكلمنهوي", ..."أإآةىؤئءٱ", ..."ًٌٍَُِّْٰـ", ..."والفبكل",
    ..."abcXYZ019 ", ..."éèêàüßøæœıİ", ..."١٢٣۴۵۶",
    "😀", "🫀", "ﻻ", "Ａ", "①", "ﬀ", ".", "/", "%", "٪", "-", "_", "\n", "\t",
    ...Array.from({ length: 40 }, (_, i) => String.fromCharCode(0x0600 + i * 7)),
    ...Array.from({ length: 40 }, (_, i) => String.fromCharCode(0x00c0 + i * 11)),
    ...Array.from({ length: 20 }, (_, i) => String.fromCharCode(0xfb50 + i * 37)),
  ];
  const out: string[] = [];
  for (let n = 0; n < count; n++) {
    const len = 1 + Math.floor(rnd() * 60);
    let s = "";
    for (let i = 0; i < len; i++) s += pool[Math.floor(rnd() * pool.length)];
    out.push(s);
  }
  return out;
}

describe("search-fold WASM kernel parity", () => {
  it("matches foldText/indexText on the hand cases", () => {
    for (const s of HAND_CASES) {
      expect(wasmFoldText(s), `fold ${JSON.stringify(s)}`).toBe(foldText(s));
      expect(wasmIndexText(s), `index ${JSON.stringify(s)}`).toBe(indexText(s));
    }
  });

  it("matches foldText/indexText on 20,000 fuzz strings", () => {
    const failures: string[] = [];
    for (const s of fuzzCorpus(20_000)) {
      if (wasmFoldText(s) !== foldText(s)) failures.push(`fold ${JSON.stringify(s)}`);
      if (wasmIndexText(s) !== indexText(s)) failures.push(`index ${JSON.stringify(s)}`);
      if (failures.length >= 10) break;
    }
    expect(failures).toEqual([]);
  });

  it("refuses lone surrogates so the caller falls back to TypeScript", () => {
    // TextEncoder would replace these with U+FFFD and fold a different
    // string than search-normalise.ts does; null is the honest answer.
    expect(wasmFoldText("a\uD800b")).toBeNull();
    expect(wasmIndexText("\uDC00x")).toBeNull();
    // A well-formed pair (astral plane) crosses fine and matches.
    expect(wasmFoldText("قلب 😀")).toBe(foldText("قلب 😀"));
  });

  it("stays correct across buffer growth (small, huge, small again)", () => {
    const huge = "والسكر والدم والقلب ".repeat(2_000);
    expect(wasmIndexText(huge)).toBe(indexText(huge));
    expect(wasmFoldText("ألم")).toBe(foldText("ألم"));
    expect(wasmIndexText(huge)).toBe(indexText(huge));
  });
});

describe("SEARCH_INDEX_WASM batch indexing", () => {
  beforeEach(async () => {
    await ensureSearchSchema(env.DB);
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))",
    ).run();
    await env.DB.prepare("DELETE FROM daily_counters WHERE name = ?").bind(SEARCH_REFRESH_DAILY_COUNTER).run();
    for (const table of ["search_fts", "search_docs", "search_state"]) {
      await env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
    }
    clearPublishedCache();
  });

  it("indexes a pack through the kernel to the same rows TypeScript writes", async () => {
    const pack = {
      type: "questions",
      questions: [
        {
          id: "q1",
          question: "ما سبب ألم الصدر والسكر المرتفع؟",
          options: ["القلب", "الكلية"],
          correct: 0,
          explanation: "قصور القلب الاحتقاني والسكري من النوع الثاني",
        },
        {
          id: "q2",
          question: "Guillain-Barré syndrome presents how?",
          options: ["ascending weakness"],
          correct: 0,
          explanation: "Areflexia after infection",
        },
      ],
    };
    await env.CONTENT.put(
      "content-manifests/qbank/manifest.json",
      JSON.stringify({
        type: "qbank",
        version: 1,
        items: [{ uid: "wasm-pack", title: "حزمة القلب", type: "quiz", path: "wasm-pack/", files: ["questions.json"], images: [], items: [] }],
      }),
    );
    await env.CONTENT.put("content-files/qbank/wasm-pack/questions.json", JSON.stringify(pack));

    const result = await refreshCategory({ ...env, SEARCH_INDEX_WASM: "true" }, "qbank");
    expect(result.error).toBeUndefined();
    expect(result.complete).toBe(true);
    expect(result.documents).toBe(2);

    // Every stored fold equals the TypeScript fold of the stored title, and
    // the FTS body carries the article-less variants the kernel must emit.
    const rows = await env.DB.prepare(
      "SELECT d.title, d.title_fold, f.body AS fts_body FROM search_docs d JOIN search_fts f ON f.rowid = d.id ORDER BY d.item_index",
    ).all<any>();
    expect(rows.results).toHaveLength(2);
    for (const row of rows.results) {
      expect(row.title_fold).toBe(foldText(row.title));
      expect(row.fts_body.startsWith(indexText(row.title))).toBe(true);
    }
    expect(rows.results[0].fts_body).toContain("سكر");
    expect(rows.results[0].fts_body).toContain("قلب");
  });
});
