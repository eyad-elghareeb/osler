import { describe, expect, it } from "vitest";
import {
  closestTerms,
  editDistance,
  foldAligned,
  foldText,
  indexText,
  parseQuery,
  queryVariants,
  tokenVariants,
  typoBudget,
} from "../search-normalise";

/**
 * The folds are the whole Arabic story, so every one of them is pinned here.
 *
 * The reason this file exists at all: FTS5's own tokenizers do not do any of
 * this. Measured on this runtime (see search-normalise.ts), `unicode61` will
 * not match ألم against الم, and even `remove_diacritics 2` leaves Arabic
 * harakat in place and splits a vocalised word into single letters. If these
 * cases regress, Arabic search silently stops working while English keeps
 * working — which is exactly the failure nobody notices until a student
 * complains.
 */
describe("Arabic folding", () => {
  it("folds the alef variants to a bare alef", () => {
    expect(foldText("ألم")).toBe("الم");
    expect(foldText("إبرة")).toBe("ابره");
    expect(foldText("آلة")).toBe("اله");
    expect(foldText("ٱلله")).toBe("الله");
    // A query typed with a bare alef and a document holding a hamza alef meet
    // in the middle, which is the point.
    expect(foldText("الم")).toBe(foldText("ألم"));
  });

  it("folds taa marbuta to haa and alef maqsura to yaa", () => {
    expect(foldText("كلية")).toBe("كليه");
    expect(foldText("كليه")).toBe("كليه");
    expect(foldText("مستشفى")).toBe("مستشفي");
    expect(foldText("مستشفي")).toBe("مستشفي");
  });

  it("folds the hamza carriers and drops a bare hamza", () => {
    expect(foldText("مؤمن")).toBe("مومن");
    expect(foldText("مسؤول")).toBe("مسوول");
    expect(foldText("شيء")).toBe("شي");
  });

  it("removes harakat and tatweel without splitting the word", () => {
    // The bug this guards: treating a mark as a separator tokenizes a word into
    // its letters, which is what unicode61 does on its own.
    expect(foldText("كِتَابٌ")).toBe("كتاب");
    expect(foldText("مُحَمَّد")).toBe("محمد");
    expect(foldText("مـحـمـد")).toBe("محمد");
  });

  it("folds Arabic-Indic digits to ASCII, both scripts", () => {
    expect(foldText("١٢٣")).toBe("123");
    expect(foldText("۱۲۳")).toBe("123");
    expect(foldText("٥٨ عاما")).toBe("58 عاما");
  });

  it("folds presentation forms through NFKC", () => {
    expect(foldText("ﻻ")).toBe("لا");
  });

  it("is idempotent", () => {
    const once = foldText("كِتَابٌ أَلَمٌ في الصَّدْر");
    expect(foldText(once)).toBe(once);
  });
});

describe("Latin folding", () => {
  it("lowercases and strips diacritics", () => {
    expect(foldText("Guillain-Barré")).toBe("guillain barre");
    expect(foldText("HYPERKALEMIA")).toBe("hyperkalemia");
  });

  it("turns punctuation into separators, not into nothing", () => {
    expect(foldText("a_b")).toBe("a b");
    expect(foldText("ST-segment")).toBe("st segment");
  });

  it("keeps a mixed query's two scripts apart as separate tokens", () => {
    expect(foldText("STEMI ألم")).toBe("stemi الم");
  });
});

describe("the definite article is indexed both ways, never stripped away", () => {
  it("emits the bare form beside the article form", () => {
    expect(tokenVariants("الصدر")).toEqual(["الصدر", "صدر"]);
    expect(tokenVariants("والسكر")).toEqual(["والسكر", "سكر", "السكر"]);
    expect(tokenVariants("الدم")).toEqual(["الدم", "دم"]);
  });

  it("never emits a one-letter remainder", () => {
    // `الم` (pain) must not also index `م`, or a prefix query on `م` would
    // match half the corpus.
    expect(tokenVariants("الم")).toEqual(["الم"]);
  });

  it("leaves a word with no article alone", () => {
    expect(tokenVariants("باب")).toEqual(["باب"]);
    expect(tokenVariants("قلب")).toEqual(["قلب"]);
  });

  it("writes every variant into the indexed text", () => {
    expect(indexText("الصدر")).toBe("الصدر صدر");
  });
});

describe("query parsing", () => {
  it("ANDs the tokens and ORs the variants across both columns", () => {
    const parsed = parseQuery("ألم صدر");
    expect(parsed?.tokens).toEqual(["الم", "صدر"]);
    expect(parsed?.expressions[0]).toBe('(title:"الم"* OR body:"الم"*)');
    // The bare Arabic token also searches its conjunction-clitic forms, so a
    // document that joined the word to the previous clause (`وصدر`) is found.
    expect(parsed?.expressions[1]).toBe(
      '(title:"صدر"* OR body:"صدر"* OR title:"وصدر"* OR body:"وصدر"* OR title:"فصدر"* OR body:"فصدر"*)',
    );
  });

  it("does not prefix-match a two-character term", () => {
    // A two-letter prefix matches almost everything; `mi` is a real medical
    // abbreviation and must be matched whole.
    const parsed = parseQuery("mi");
    expect(parsed?.expressions[0]).toBe('(title:"mi" OR body:"mi")');
  });

  it("deduplicates tokens and returns null for an empty query", () => {
    expect(parseQuery("ألم ألم")?.tokens).toEqual(["الم"]);
    expect(parseQuery("   ")).toBeNull();
    expect(parseQuery("؟،")).toBeNull();
  });

  it("cannot be made to carry FTS5 syntax out of user input", () => {
    // Quotes and operators in the query are folded into plain words, so a
    // query can never shape the MATCH expression.
    const parsed = parseQuery('a" OR * NEAR(b)');
    expect(parsed?.expressions.join(" ")).not.toMatch(/NEAR|OR \*/);
    expect(parsed?.expressions[0]).toMatch(/^\(title:"a" /);
  });
});

describe("query variants", () => {
  it("adds the singular of an English plural, conservatively", () => {
    expect(queryVariants("infections")).toEqual(["infections", "infection"]);
    expect(queryVariants("kidneys")).toEqual(["kidneys", "kidney"]);
    expect(queryVariants("diseases")).toEqual(["diseases", "disease"]);
    expect(queryVariants("classes")).toEqual(["classes", "class"]);
    expect(queryVariants("cells")).toEqual(["cells", "cell"]);
    // Not plurals: left alone.
    expect(queryVariants("diabetes")).toEqual(["diabetes"]);
    expect(queryVariants("status")).toEqual(["status"]);
    expect(queryVariants("analysis")).toEqual(["analysis"]);
    expect(queryVariants("gas")).toEqual(["gas"]);
    expect(queryVariants("rabies")).toEqual(["rabies"]);
    expect(queryVariants("species")).toEqual(["species"]);
  });

  it("adds English verb-form stems, conservatively", () => {
    expect(queryVariants("diagnosing")).toEqual(["diagnosing", "diagnos", "diagnose"]);
    expect(queryVariants("treating")).toEqual(["treating", "treat", "treate"]);
    expect(queryVariants("treated")).toEqual(["treated", "treat", "treate"]);
    expect(queryVariants("stopped")).toEqual(["stopped", "stopp", "stoppe", "stop"]);
    // Not verb forms / too short: left alone.
    expect(queryVariants("during")).toEqual(["during"]);
    expect(queryVariants("morning")).toEqual(["morning"]);
    expect(queryVariants("king")).toEqual(["king"]);
    expect(queryVariants("need")).toEqual(["need"]);
  });

  it("adds Arabic conjunction-clitic forms to a bare token only", () => {
    expect(queryVariants("صدر")).toEqual(["صدر", "وصدر", "فصدر"]);
    // The article form already reaches `والصدر` through its bare variant.
    expect(queryVariants("الصدر")).toEqual(["الصدر", "صدر"]);
    expect(queryVariants("والسكر")).toEqual(["والسكر", "سكر", "السكر"]);
    // The reverse direction: a clitic-carrying query searches the bare form.
    expect(queryVariants("وصدر")).toEqual(["وصدر", "صدر"]);
    expect(queryVariants("فصدر")).toEqual(["فصدر", "صدر"]);
    // A short و word is not stripped into a two-letter remainder.
    expect(queryVariants("وجه")).toEqual(["وجه"]);
  });

  it("never widens the indexed forms", () => {
    // Widening indexText would rewrite every stored FTS body on the next
    // refresh against the daily D1 write cap; the expansion is query-side.
    expect(indexText("وصدر infections")).toBe("وصدر infections");
  });
});

describe("typo budget", () => {
  it("gives no slack to short tokens, and Arabic slack only on opt-in", () => {
    expect(typoBudget("mi")).toBe(0);
    // Default: Arabic is never corrected beside exact hits.
    expect(typoBudget("الصدر")).toBe(0);
    // The Worker's empty-page rescue opts in: one edit, five letters or more.
    expect(typoBudget("الصدر", { arabic: true })).toBe(1);
    expect(typoBudget("الدم", { arabic: true })).toBe(0);
    expect(closestTerms("السكير", ["السكري", "السكر", "الكبد"], 4, { arabic: true })).toContain("السكري");
    expect(closestTerms("السكير", ["السكري"], 4)).toEqual([]);
  });

  it("gives one edit to a medium word and two to a long one", () => {
    expect(typoBudget("heparin")).toBe(1);
    expect(typoBudget("hyperkalemia")).toBe(2);
  });

  it("counts a transposition as one edit", () => {
    expect(editDistance("potassium", "potasium", 2)).toBe(1);
    expect(editDistance("heparin", "heprain", 2)).toBe(1);
  });

  it("picks the nearest real term, nearest first", () => {
    const terms = closestTerms("potasium", ["potassium", "potassiumsparing", "sodium", "potasium"], 3);
    expect(terms[0]).toBe("potassium");
    expect(terms).not.toContain("sodium");
  });
});

describe("offset mapping for snippets", () => {
  it("maps a folded hit back to the original text", () => {
    const { folded, map, source } = foldAligned("ألم في الصدر");
    const at = folded.indexOf("الم");
    expect(at).toBe(0);
    // The original character at that folded offset is the hamza alef.
    expect(source[map[at]]).toBe("أ");
  });

  it("keeps the map in lockstep with the folded string", () => {
    const { folded, map } = foldAligned("A  b   كِتَابٌ  c");
    expect(map.length).toBe(folded.length);
  });
});
