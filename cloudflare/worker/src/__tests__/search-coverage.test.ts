import { describe, it, expect } from "vitest";
import { SEARCH_CATEGORIES, SEARCH_EXCLUDED, extractPackDocuments, extractPackDocumentsDetailed, deckItemDoc, stripCloze, searchStatus, searchStateHasCappedPacks } from "../search-index";
import { clozeIndices } from "@/lib/osler/flashcard-card";

// Slice: the index covers flashcards and OSCE stations as well as questions.
// The guards that matter are (a) a hit says what it opens, because a card and a
// station have no page of their own, and (b) the answer side never enters the
// index — a station must not be findable by searching its diagnosis.

const meta = (category: string) => ({ category, packUid: "pk-1", packTitle: "Cardio deck", lang: "en" });

describe("categories covered", () => {
  it("indexes qbank, flashcard and osce, and not the ones with no answer yet", () => {
    expect([...SEARCH_CATEGORIES]).toEqual(["qbank", "flashcard", "osce"]);
    expect([...SEARCH_CATEGORIES]).not.toContain("library");
    expect([...SEARCH_CATEGORIES]).not.toContain("written");
  });
});

describe("flashcards", () => {
  const deck = {
    cards: [
      { id: "c1", front: "Drug of choice for atrial fibrillation rate control?", back: "Beta blocker", tags: ["cardio"] },
      { id: "c2", type: "cloze", text: "Digoxin toxicity is treated with {{c1::digoxin immune Fab}}", extra: "Check potassium first" },
    ],
  };

  it("indexes the front as the title and tags as ranking material", () => {
    const docs = extractPackDocuments(deck, meta("flashcard"));
    expect(docs).toHaveLength(2);
    expect(docs[0]).toMatchObject({ kind: "card", title: "Drug of choice for atrial fibrillation rate control?", itemId: "c1", itemIndex: 1 });
    expect(docs[0].body).toContain("cardio");
  });

  it("never indexes the back face — that is the answer", () => {
    const docs = extractPackDocuments(deck, meta("flashcard"));
    expect(docs[0].body).not.toContain("Beta blocker");
    expect(docs[0].title).not.toContain("Beta blocker");
  });

  it("strips the cloze answers out of the text before it is indexed", () => {
    const docs = extractPackDocuments(deck, meta("flashcard"));
    expect(docs[1].title).toContain("Digoxin toxicity");
    expect(docs[1].kind).toBe("card");
    // The hidden term is the answer: searching it must not find this card.
    const haystack = `${docs[1].title} ${docs[1].body} ${docs[1].snippet}`;
    expect(haystack).not.toContain("digoxin immune Fab");
    expect(haystack).not.toContain("{{");
    expect(haystack).not.toContain("c1::");
  });

  it("uses the app's own cloze parser, not a second dialect", () => {
    const samples = [
      "treated with {{c1::digoxin immune Fab}}",
      "{{c1::A::hint}} then {{c2::B}} and {{c12::C::another hint}}",
      "no cloze here",
      "malformed {{c1::unclosed",
    ];
    for (const text of samples) {
      const appIndices = clozeIndices(text);
      const stripped = stripCloze(text);
      if (appIndices.length) {
        // Every deletion the app renders is gone from the indexed text.
        expect(stripped).toContain("[…]");
        expect(stripped).not.toMatch(/\{\{c\d+::/);
      } else {
        // Unparseable markup is left exactly as the app leaves it: the student
        // sees the raw text, so indexing the same raw text leaks nothing. This
        // is parity, not an oversight — the two parsers agree on what counts.
        expect(stripped).toBe(text);
      }
    }
  });
});

describe("osce stations", () => {
  const pack = {
    stations: [
      {
        id: "s1",
        title: "Chest pain consultation",
        type: "history",
        specialty: "Cardiology",
        task: "Take a focused history from this patient",
        patient: { name: "Mr X", age: 58, gender: "male", avatarSeed: "x", opening: "I have this crushing pain" },
        hiddenProfile: { diagnosis: "Acute myocardial infarction", keySymptoms: ["crushing pain"], redFlags: [], pastHistory: [] },
        rubric: { sections: [{ title: "History", items: [{ criterion: "Asks about radiation", points: 1 }] }] },
      },
    ],
  };

  it("indexes title and task, and says the hit opens the deck", () => {
    const docs = extractPackDocuments(pack, meta("osce"));
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ kind: "station", title: "Chest pain consultation", itemId: "s1" });
    expect(docs[0].body).toContain("focused history");
    expect(docs[0].body).toContain("Cardiology");
  });

  it("never indexes the hidden profile, the patient's opening or the rubric", () => {
    const docs = extractPackDocuments(pack, meta("osce"));
    const haystack = `${docs[0].title} ${docs[0].body} ${docs[0].snippet}`;
    expect(haystack).not.toContain("myocardial infarction");
    expect(haystack).not.toContain("crushing pain");
    expect(haystack).not.toContain("Asks about radiation");
  });
});

describe("qbank is unchanged", () => {
  it("still indexes questions and passages as kind question", () => {
    const docs = extractPackDocuments({ questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1, explanation: "four" }] }, meta("qbank"));
    expect(docs[0]).toMatchObject({ kind: "question", title: "2+2?" });
    expect(docs[0].body).toContain("four");
  });
});

describe("index size cost", () => {
  it("measures rows and bytes per item for each indexed kind", () => {
    const b = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
    const deck = { cards: Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, front: `Card front number ${i} about rate control in atrial fibrillation`, back: `Answer ${i}`, tags: ["cardio"] })) };
    const cards = extractPackDocuments(deck, meta("flashcard"));
    const perCard = b(cards[0]);
    const stations = extractPackDocuments(
      { stations: Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, title: `Station ${i}`, task: `Task ${i} for the candidate`, specialty: "Medicine" })) },
      meta("osce"),
    );
    const perStation = b(stations[0]);
    const perQuestion = b(extractPackDocuments({ questions: [{ id: "q1", question: "A stem about digoxin", options: ["a", "b", "c", "d"], explanation: "because" }] }, meta("qbank"))[0]);
    console.log(`SIZECOST perCard=${perCard} perStation=${perStation} perQuestion=${perQuestion} deck100=${b(cards)}`);
    expect(cards).toHaveLength(100);
    expect(stations).toHaveLength(20);
  });

  it("caps a very large deck and SAYS it capped it", () => {
    const huge = { cards: Array.from({ length: 2500 }, (_, i) => ({ id: `c${i}`, front: `front ${i}` })) };
    const out = extractPackDocumentsDetailed(huge, meta("flashcard"));
    expect(out.docs).toHaveLength(2000);
    expect(out.capped).toBe(true);
    const small = extractPackDocumentsDetailed({ cards: [{ id: "c", front: "f" }] }, meta("flashcard"));
    expect(small.capped).toBe(false);
  });

  it("caps a pack whose items are nested one level down, and says so", () => {
    // The reviewer's repro: 2,500 questions inside a SINGLE passage. Counting
    // top-level items sees one and reports no cap, while 500 documents are
    // silently dropped. The flag has to come from where the drop happens.
    const onePassage = {
      passages: [{ id: "p1", content: "A long passage about heart failure", questions: Array.from({ length: 2500 }, (_, i) => ({ id: `q${i}`, question: `Question ${i} about heart failure` })) }],
    };
    const out = extractPackDocumentsDetailed(onePassage, meta("qbank"));
    expect(out.docs).toHaveLength(2000);
    expect(out.capped).toBe(true);
  });

  it("returns nothing for an empty face rather than a blank hit", () => {
    expect(deckItemDoc({ kind: "card", category: "flashcard", packUid: "p", packTitle: "t", itemId: "c", itemIndex: 1, title: "   " })).toBeNull();
  });
});

describe("library stays title-only, by decision", () => {
  // An article-shaped document: title plus a long body in the fields an article
  // actually uses. Under the library category it must produce nothing at all,
  // so no future extractor can quietly index article text.
  const article = {
    title: "Approach to chest pain",
    body: "A long article body about risk stratification",
    content: "More article text",
    markdown: "# Approach to chest pain",
    sections: [{ heading: "History", text: "Ask about radiation" }],
  };

  it("lists library as excluded rather than simply absent", () => {
    expect([...SEARCH_EXCLUDED]).toContain("library");
    expect([...SEARCH_CATEGORIES]).not.toContain("library");
  });

  it("produces no documents for a library pack, whatever fields it carries", () => {
    expect(extractPackDocuments(article, { category: "library", packUid: "pk-1", packTitle: "Library", lang: "en" })).toEqual([]);
    expect(extractPackDocuments({ ...article, questions: [{ id: "q", question: "stem" }] }, { category: "library", packUid: "pk-1", packTitle: "Library", lang: "en" })).toEqual([]);
  });

  it("never reads a generic body field into a document that IS indexed", () => {
    const docs = extractPackDocuments({ questions: [{ id: "q1", question: "Stem", body: "SECRET BODY", content: "SECRET CONTENT" }] }, meta("qbank"));
    const haystack = `${docs[0].title} ${docs[0].body} ${docs[0].snippet}`;
    expect(haystack).not.toContain("SECRET");
  });
});

describe("the cap is visible to an operator", () => {
  it("reports capped packs through searchStatus", async () => {
    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          all: async () => ({
            results: [{ category: "flashcard", indexed_at: 1, doc_count: 2000, dirty: 0, last_error: null, content_version: "v1", capped_packs: 3 }],
          }),
          first: async () => ({ n: 2000 }),
        }),
        all: async () => ({ results: [] }),
        first: async () => ({ n: 0 }),
      }),
    } as any;
    const status = await searchStatus(db, "default");
    expect(status.categories[0]).toMatchObject({ category: "flashcard", cappedPacks: 3 });
  });
});

describe("the schema question is asked once, not parsed out of an error", () => {
  const dbWith = (columns: string[] | "throw") => {
    let prepared = 0;
    const db = {
      prepare: (sql: string) => {
        prepared += 1;
        return {
          all: async () => {
            if (columns === "throw") throw new Error("boom");
            return { results: columns.map((name) => ({ name })) };
          },
        };
      },
    } as any;
    return { db, prepared: () => prepared };
  };

  it("reports the column as present only when the table has it", async () => {
    const legacy = dbWith(["cohort_id", "category", "indexed_at", "doc_count", "dirty", "last_error", "content_version"]);
    expect(await searchStateHasCappedPacks(legacy.db)).toBe(false);
    const migrated = dbWith(["cohort_id", "category", "indexed_at", "doc_count", "dirty", "last_error", "content_version", "capped_packs"]);
    expect(await searchStateHasCappedPacks(migrated.db)).toBe(true);
  });

  it("asks the database once per handle, not once per write", async () => {
    const migrated = dbWith(["capped_packs"]);
    await searchStateHasCappedPacks(migrated.db);
    await searchStateHasCappedPacks(migrated.db);
    await searchStateHasCappedPacks(migrated.db);
    expect(migrated.prepared()).toBe(1);
  });

  it("assumes the current schema when the probe itself fails, rather than throwing", async () => {
    const broken = dbWith("throw");
    await expect(searchStateHasCappedPacks(broken.db)).resolves.toBe(true);
  });
});
