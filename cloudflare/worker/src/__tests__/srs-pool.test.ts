import { describe, it, expect } from "vitest";
import {
  LEECH_LAPSE_THRESHOLD,
  classifyCards,
  filterByScope,
  scopeCardCounts,
  buildSession,
  buildCramSession,
  collapseToCards,
  pickOneUnitPerCard,
  shuffleCardGroups,
  siblingReviewIds,
} from "../../../../src/lib/osler/srs/pool";
import { sourceCardId, splitCardReviewId } from "../../../../src/lib/osler/flashcard-card";

/** A review record as `classifyCards` sees it. */
const rec = (o: Partial<{ reviewCount: number; lapses: number; dueDate: number; lastReviewed: number }>) => ({
  reviewCount: 0,
  lapses: 0,
  dueDate: 0,
  lastReviewed: 0,
  ...o,
});

const NOW = 1_000_000_000;
const lookup = (map: Record<string, ReturnType<typeof rec>>) => (id: string) => map[id];

/** new | due | future | leech(4 lapses) | nearly-leech */
const ids = ["new", "due", "future", "leech", "almost"];

describe("classifyCards", () => {
  it("treats a never-reviewed card as new AND due", () => {
    const cards = classifyCards(["new"], lookup({}), NOW);
    expect(cards[0].isNew).toBe(true);
    expect(cards[0].isDue).toBe(true);
    expect(cards[0].reviewCount).toBe(0);
  });

  it("reads dueDate against the supplied clock, not wall time", () => {
    const past = classifyCards(["due"], lookup({ due: rec({ reviewCount: 3, dueDate: NOW - 1 }) }), NOW);
    const later = classifyCards(["future"], lookup({ future: rec({ reviewCount: 3, dueDate: NOW + 1 }) }), NOW);
    expect(past[0].isDue).toBe(true);
    expect(later[0].isDue).toBe(false);
  });

  it("defaults a missing record to new rather than dropping the card", () => {
    const cards = classifyCards(["ghost"], () => undefined, NOW);
    expect(cards).toHaveLength(1);
    expect(cards[0].isNew).toBe(true);
  });
});

describe("filterByScope", () => {
  const cards = classifyCards(
    ids,
    lookup({
      due: rec({ reviewCount: 2, dueDate: NOW - 1 }),
      future: rec({ reviewCount: 2, dueDate: NOW + 10_000 }),
      leech: rec({ reviewCount: 8, lapses: LEECH_LAPSE_THRESHOLD, dueDate: NOW + 10_000 }),
      almost: rec({ reviewCount: 8, lapses: LEECH_LAPSE_THRESHOLD - 1, dueDate: NOW + 10_000 }),
    }),
    NOW,
  );

  it("due includes new cards and excludes scheduled ones", () => {
    // A leech scheduled for next week is NOT due today, however many times it
    // has lapsed — that is the difference between the leech filter and due.
    expect(filterByScope(cards, "due").map((c) => c.reviewId)).toEqual(["new", "due"]);
  });

  it("new is only never-reviewed cards — relearning cards are not new", () => {
    // The bug this guards: a card rated Again 1h ago has reviewCount 1 and a
    // dueDate minutes away. Including it in "new" would fight the relearning
    // step the scheduler just scheduled it into.
    const relearning = classifyCards(["rl"], lookup({ rl: rec({ reviewCount: 1, lapses: 1, dueDate: NOW - 1000 }) }), NOW);
    expect(filterByScope(relearning, "new")).toHaveLength(0);
    expect(filterByScope(relearning, "due")).toHaveLength(1);
  });

  it("leech takes the threshold, not 'has lapsed once'", () => {
    expect(filterByScope(cards, "leech").map((c) => c.reviewId)).toEqual(["leech"]);
  });

  it("all returns everything untouched", () => {
    expect(filterByScope(cards, "all")).toHaveLength(ids.length);
  });
});

describe("scopeCardCounts", () => {
  it("counts every scope in SOURCE CARDS, and they need not sum to the total", () => {
    const cards = classifyCards(
      ids,
      lookup({
        due: rec({ reviewCount: 2, dueDate: NOW - 1 }),
        future: rec({ reviewCount: 2, dueDate: NOW + 10_000 }),
        leech: rec({ reviewCount: 8, lapses: 9, dueDate: NOW + 10_000 }),
        almost: rec({ reviewCount: 8, lapses: 1, dueDate: NOW + 10_000 }),
      }),
      NOW,
    );
    const c = scopeCardCounts(cards);
    // new + due overlap (a new card is due), so the scopes deliberately do not
    // sum to the total — the UI labels each filter independently.
    expect(c).toEqual({ due: 2, new: 1, leech: 1, all: 5 });
  });

  it("counts a three-blank cloze card once, not three times", () => {
    // The session sheet can only open one blank per card, so a pill saying 3
    // would promise a session Start cannot deliver.
    const cards = classifyCards(["a::c1", "a::c2", "a::c3", "b"], lookup({}), NOW);
    expect(scopeCardCounts(cards)).toEqual({ due: 2, new: 2, leech: 0, all: 2 });
  });

  it("preserves source ids that contain the cloze delimiter", () => {
    const cards = classifyCards(["pack::section::c1", "pack::section::c2", "other"], lookup({}), NOW);
    expect(scopeCardCounts(cards)).toEqual({ due: 2, new: 2, leech: 0, all: 2 });
  });
});

describe("flashcard review ids", () => {
  it("parses the cloze suffix from the end and retains delimiters in card ids", () => {
    expect(splitCardReviewId("pack::section::c2")).toEqual({ cardId: "pack::section", clozeIdx: 2 });
    expect(sourceCardId("pack::section::c2")).toBe("pack::section");
    expect(splitCardReviewId("pack::section")).toEqual({ cardId: "pack::section", clozeIdx: null });
  });
});

describe("buildSession", () => {
  const cards = classifyCards(
    Array.from({ length: 30 }, (_, i) => `c${i}`),
    lookup(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`c${i}`, rec({ reviewCount: 2, dueDate: NOW - 1 })]))),
    NOW,
  );

  it("caps the session", () => {
    expect(buildSession(cards, { scope: "all", cap: 10, order: "deck" })).toHaveLength(10);
  });

  it("cap 0 means no cap", () => {
    expect(buildSession(cards, { scope: "all", cap: 0, order: "deck" })).toHaveLength(30);
  });

  it("a cap larger than the pool yields the whole pool, not an error", () => {
    expect(buildSession(cards, { scope: "all", cap: 999, order: "deck" })).toHaveLength(30);
  });

  it("deck order preserves the authored order", () => {
    expect(buildSession(cards, { scope: "all", cap: 3, order: "deck" })).toEqual(["c0", "c1", "c2"]);
  });

  it("random order is a sample, not a permutation of the whole deck", () => {
    // Order is applied BEFORE the cap: shuffling a fixed prefix would return
    // the same 10 cards in a different order, every single session.
    const picks = new Set<string>();
    for (let i = 0; i < 40; i++) {
      picks.add(buildSession(cards, { scope: "all", cap: 10, order: "random" }).sort().join(","));
    }
    expect(picks.size).toBeGreaterThan(1);
    // ...and it must never return a card outside the deck.
    for (const key of picks) {
      for (const id of key.split(",")) expect(cards.some((c) => c.reviewId === id)).toBe(true);
    }
  });

  it("an empty scope yields an empty session rather than falling back to all", () => {
    const scheduled = classifyCards(["a"], lookup({ a: rec({ reviewCount: 2, dueDate: NOW + 10_000 }) }), NOW);
    expect(buildSession(scheduled, { scope: "due", cap: 0, order: "deck" })).toEqual([]);
  });
});

describe("buildCramSession", () => {
  const cards = classifyCards(
    ["clean", "slips", "fails", "unseen"],
    lookup({
      clean: rec({ reviewCount: 10, lastReviewed: NOW - 100 }),
      slips: rec({ reviewCount: 4, lapses: 2, lastReviewed: NOW - 50 }),
      fails: rec({ reviewCount: 5, lapses: 3, lastReviewed: NOW - 20 }),
      unseen: rec({ reviewCount: 0, lastReviewed: 0 }),
    }),
    NOW,
  );
  const lookupFor = lookup({
    clean: rec({ reviewCount: 10, lastReviewed: NOW - 100 }),
    slips: rec({ reviewCount: 4, lapses: 2, lastReviewed: NOW - 50 }),
    fails: rec({ reviewCount: 5, lapses: 3, lastReviewed: NOW - 20 }),
    unseen: rec({ reviewCount: 0, lastReviewed: 0 }),
  });

  it("ranks by lapses, so the cards a student is worst at come first", () => {
    expect(buildCramSession(cards, 4, lookupFor)).toEqual(["fails", "slips", "clean", "unseen"]);
  });

  it("ignores due dates entirely — that is the point of cram", () => {
    // Everything here is scheduled for the future; cram still returns cards.
    const later = cards.map((c) => ({ ...c, isDue: false }));
    expect(buildCramSession(later, 4, lookupFor)).toHaveLength(4);
  });

  it("caps the count", () => {
    expect(buildCramSession(cards, 2, lookupFor)).toEqual(["fails", "slips"]);
  });

  it("a count of 0 starts nothing", () => {
    expect(buildCramSession(cards, 0, lookupFor)).toEqual([]);
  });

  it("breaks a lapses tie by least-recently-seen", () => {
    const tied = classifyCards(["old", "recent"], lookup({
      old: rec({ reviewCount: 3, lapses: 1, lastReviewed: NOW - 900_000 }),
      recent: rec({ reviewCount: 3, lapses: 1, lastReviewed: NOW - 1000 }),
    }), NOW);
    const l = lookup({
      old: rec({ reviewCount: 3, lapses: 1, lastReviewed: NOW - 900_000 }),
      recent: rec({ reviewCount: 3, lapses: 1, lastReviewed: NOW - 1000 }),
    });
    expect(buildCramSession(tied, 2, l)).toEqual(["old", "recent"]);
  });
});

describe("collapseToCards", () => {
  it("keeps one unit per source card, in the incoming order", () => {
    const units = ["a::c1", "a::c2", "b::c1", "a::c3", "c", "b::c2"];
    expect(collapseToCards(units, 0)).toEqual(["a::c1", "b::c1", "c"]);
  });

  it("caps in CARDS, not in review units", () => {
    // The regression this guards: a three-blank card must not consume three
    // slots of a two-card session.
    const units = ["a::c1", "a::c2", "a::c3", "b::c1", "c::c1"];
    expect(collapseToCards(units, 2)).toEqual(["a::c1", "b::c1"]);
  });

  it("leaves basic decks untouched", () => {
    expect(collapseToCards(["a", "b", "c"], 2)).toEqual(["a", "b"]);
  });

  it("cap 0 means every card", () => {
    expect(collapseToCards(["a::c1", "a::c2", "b"], 0)).toEqual(["a::c1", "b"]);
  });

  it("groups cloze units when a source card id contains the delimiter", () => {
    expect(collapseToCards(["pack::section::c1", "pack::section::c2", "other"], 0))
      .toEqual(["pack::section::c1", "other"]);
  });

  it("an empty list stays empty", () => {
    expect(collapseToCards([], 10)).toEqual([]);
  });
});

describe("pickOneUnitPerCard", () => {
  const units = ["a::c1", "a::c2", "a::c3", "b::c1", "solo"];

  it("keeps the incoming card order, one unit per card", () => {
    const l = lookup({});
    expect(pickOneUnitPerCard(units, l, 0)).toEqual(["a::c1", "b::c1", "solo"]);
  });

  it("prefers a never-reviewed sibling over a scheduled one", () => {
    // c1 has been reviewed (c2/c3 have not), so the next session must teach a
    // blank the student has never seen instead of repeating c1 forever.
    const l = lookup({ "a::c1": rec({ reviewCount: 4, dueDate: NOW - 10_000 }) });
    expect(pickOneUnitPerCard(units, l, 0)[0]).toBe("a::c2");
  });

  it("when every sibling is scheduled, takes the most overdue", () => {
    const l = lookup({
      "a::c1": rec({ reviewCount: 2, dueDate: NOW - 1_000 }),
      "a::c2": rec({ reviewCount: 2, dueDate: NOW - 90_000 }),
      "a::c3": rec({ reviewCount: 2, dueDate: NOW - 5_000 }),
    });
    expect(pickOneUnitPerCard(units, l, 0)[0]).toBe("a::c2");
  });

  it("caps in cards, not in units", () => {
    expect(pickOneUnitPerCard(units, lookup({}), 2)).toEqual(["a::c1", "b::c1"]);
  });

  it("a basic card stays itself", () => {
    expect(pickOneUnitPerCard(["solo"], lookup({}), 10)).toEqual(["solo"]);
  });
});

describe("shuffleCardGroups", () => {
  it("keeps a card's units together in authored order", () => {
    const ids = ["a::c1", "a::c2", "b", "c::c1", "c::c2", "c::c3"];
    const out = shuffleCardGroups(ids);
    expect([...out].sort()).toEqual([...ids].sort());
    // Units of one card must be contiguous: a cap that cut a group in half
    // would reintroduce the multi-unit bias this function removes.
    const cardIds = out.map((id) => id.split("::")[0]);
    for (let i = 1; i < cardIds.length; i++) {
      if (cardIds[i] === cardIds[i - 1]) continue;
      expect(cardIds.slice(i)).not.toContain(cardIds[i - 1]);
    }
    expect(out.filter((id) => id.startsWith("a::"))).toEqual(["a::c1", "a::c2"]);
  });
});

describe("siblingReviewIds", () => {
  const all = ["cardA::c1", "cardA::c2", "cardA::c3", "cardB::c1", "solo"];

  it("returns the other cloze units of the same card", () => {
    expect(siblingReviewIds("cardA::c2", all)).toEqual(["cardA::c1", "cardA::c3"]);
  });

  it("never returns the card itself", () => {
    expect(siblingReviewIds("cardA::c1", all)).not.toContain("cardA::c1");
  });

  it("does not cross into another card's cloze", () => {
    expect(siblingReviewIds("cardA::c1", all)).not.toContain("cardB::c1");
  });

  it("a basic card has no siblings", () => {
    expect(siblingReviewIds("solo", all)).toEqual([]);
  });

  it("a basic card id that merely shares a prefix with a cloze is not affected", () => {
    // "cardA" must not match "cardA::c1" — the split is on the delimiter, not
    // a prefix comparison.
    expect(siblingReviewIds("cardA", all)).toEqual([]);
  });
});
