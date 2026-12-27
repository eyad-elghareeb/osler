import { describe, it, expect } from "vitest";
import {
  applyReviewBatch,
  parseReviewItem,
  parseReviewState,
  parseWeights,
  planReview,
  resolveFsrsParams,
  type CardRow,
  type ReviewRequestItem,
} from "../reviews";

/**
 * The review outbox: what a device's queued reviews become on the server.
 *
 * The three answers are different on purpose — a duplicate is success-shaped so
 * the outbox clears it, a refusal is permanent so it stops retrying, and a stale
 * review is recorded without rewinding the card. Getting any of the three wrong
 * is silent: the device retries for ever, or a week-old review overwrites a
 * card's schedule and the student sees it due tomorrow.
 */

const card = (over: Partial<CardRow> = {}): CardRow => ({
  id: "card-1", userId: "u1", cohortId: "b1", semesterId: "sem-7", state: "review", lastReviewedAt: 1_000, ...over,
});
const reader = { userId: "u1", readableCohorts: ["b1", "shared"] };
const review = (over: Partial<ReviewRequestItem> = {}) => ({ cardId: "card-1", rating: 3, reviewedAt: 2_000, ...over });

describe("planReview", () => {
  it("records a review against the CARD's batch and semester, not the reader's", () => {
    // A student now in semester 8 reviewing a semester-7 card: the history says 7.
    const plan = planReview({ review: review(), card: card({ semesterId: "sem-7" }), reader, duplicate: false });
    expect(plan).toEqual({ ok: true, action: "insert", cardId: "card-1", cohortId: "b1", semesterId: "sem-7", appliesToCard: true });
  });

  it("treats a duplicate as success, so the outbox clears it", () => {
    const plan = planReview({ review: review(), card: card(), reader, duplicate: true });
    expect(plan).toEqual({ ok: true, action: "duplicate", cardId: "card-1", cohortId: "b1", semesterId: "sem-7", appliesToCard: false });
  });

  it("records an out-of-order review without rewinding the card", () => {
    const plan = planReview({ review: review({ reviewedAt: 500 }), card: card({ lastReviewedAt: 1_000 }), reader, duplicate: false });
    expect(plan).toMatchObject({ ok: true, action: "insert", appliesToCard: false });
  });

  it("applies a review that is newer than the card", () => {
    expect(planReview({ review: review({ reviewedAt: 1_000 }), card: card({ lastReviewedAt: 1_000 }), reader, duplicate: false }))
      .toMatchObject({ ok: true, appliesToCard: true });
  });

  it("refuses a card that is gone, someone else's, or in another batch", () => {
    expect(planReview({ review: review(), card: null, reader, duplicate: false })).toEqual({ ok: false, code: "card_unknown" });
    expect(planReview({ review: review(), card: card({ userId: "u2" }), reader, duplicate: false })).toEqual({ ok: false, code: "card_not_yours" });
    expect(planReview({ review: review(), card: card({ cohortId: "b9" }), reader, duplicate: false })).toEqual({ ok: false, code: "card_in_other_batch" });
  });

  it("refuses a rating outside 1..4", () => {
    for (const rating of [0, 5, 2.5]) {
      expect(planReview({ review: review({ rating }), card: card(), reader, duplicate: false })).toEqual({ ok: false, code: "invalid_rating" });
    }
  });
});

describe("parseReviewState", () => {
  const valid = { state: "review", dueAt: 10, stability: 2.5, difficulty: 5, elapsedDays: 1, scheduledDays: 3, learningStep: 0, reps: 4, lapses: 1 };

  it("accepts a complete state", () => {
    expect(parseReviewState(valid)).toEqual(valid);
  });

  it("refuses a NaN or missing due date — a card with one is never due again", () => {
    expect(parseReviewState({ ...valid, dueAt: Number.NaN })).toBeNull();
    expect(parseReviewState({ ...valid, dueAt: undefined })).toBeNull();
    expect(parseReviewState({ ...valid, stability: Number.NaN })).toBeNull();
  });

  it("refuses an unknown state name", () => {
    expect(parseReviewState({ ...valid, state: "suspended" })).toBeNull();
  });

  it("allows a null stability/difficulty, which is what a new card has", () => {
    expect(parseReviewState({ ...valid, stability: null, difficulty: null })).not.toBeNull();
  });
});

describe("parseReviewItem", () => {
  const state = { state: "review", dueAt: 10, stability: 1, difficulty: 5, elapsedDays: 0, scheduledDays: 1, learningStep: 0, reps: 1, lapses: 0 };

  it("accepts a well-formed item and keeps the client id", () => {
    const parsed = parseReviewItem({ cardId: "c1", rating: 3, reviewedAt: 5, clientReviewId: "dev-1", state });
    expect(parsed).toMatchObject({ ok: true, item: { cardId: "c1", rating: 3, reviewedAt: 5, clientReviewId: "dev-1" } });
  });

  it("refuses a bad rating, timestamp, card id or state", () => {
    expect(parseReviewItem({ cardId: "c1", rating: 9, reviewedAt: 5, state })).toEqual({ ok: false, code: "invalid_rating" });
    expect(parseReviewItem({ cardId: "c1", rating: 3, reviewedAt: -1, state })).toEqual({ ok: false, code: "invalid_reviewed_at" });
    expect(parseReviewItem({ cardId: "", rating: 3, reviewedAt: 5, state })).toEqual({ ok: false, code: "invalid_card" });
    expect(parseReviewItem({ cardId: "c1", rating: 3, reviewedAt: 5, state: {} })).toEqual({ ok: false, code: "invalid_state" });
  });
});

describe("resolveFsrsParams", () => {
  const row = (weights: string, userId: string | null = null, cohortId: string | null = null) =>
    ({ weights, desiredRetention: 0.85, userId, cohortId });

  it("prefers the narrowest row: user, then cohort, then instance", () => {
    const user = row("[1,2,3]", "u1");
    const cohort = row("[4,5,6]", null, "b1");
    const instance = row("[7,8,9]");
    expect(resolveFsrsParams({ user, cohort, instance })).toMatchObject({ source: "user", weights: [1, 2, 3] });
    expect(resolveFsrsParams({ user: null, cohort, instance })).toMatchObject({ source: "cohort", weights: [4, 5, 6] });
    expect(resolveFsrsParams({ user: null, cohort: null, instance })).toMatchObject({ source: "instance", weights: [7, 8, 9] });
  });

  it("skips a malformed row rather than letting it become everyone's default", () => {
    expect(resolveFsrsParams({ user: row("not json"), cohort: row("[1,2]"), instance: null })).toMatchObject({ source: "cohort", weights: [1, 2] });
    expect(resolveFsrsParams({ user: row("[1,\"x\"]"), cohort: null, instance: null })).toEqual({ source: "none" });
  });

  it("says none when there is no row — the client's engine owns the default", () => {
    expect(resolveFsrsParams({ user: null, cohort: null, instance: null })).toEqual({ source: "none" });
  });

  it("does not pin the weight-set length, which has changed between FSRS versions", () => {
    expect(parseWeights("[1,2,3]")).toEqual([1, 2, 3]);
    expect(parseWeights(JSON.stringify(Array.from({ length: 21 }, (_, i) => i)))).toHaveLength(21);
    expect(parseWeights("[]")).toBeNull();
    expect(parseWeights("")).toBeNull();
  });
});

/** A D1 stub: enough of prepare/bind/all and batch to run the real function. */
function fakeDb(cards: Record<string, unknown>[], seenClientIds: string[] = []) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            sql, params,
            all: async () => ({
              results: sql.includes("FROM cards")
                ? cards.filter((c) => params.includes(c.id))
                : seenClientIds.filter((id) => params.includes(id)).map((client_review_id) => ({ client_review_id })),
            }),
          };
        },
      };
    },
    async batch(list: { sql?: string }[]) {
      // Reads ride the batch too now; only writes are recorded.
      const out: { results: unknown[] }[] = [];
      for (const s of list as unknown as { sql: string; params: unknown[]; all: () => Promise<{ results: unknown[] }> }[]) {
        if (s.sql.trimStart().startsWith("SELECT")) out.push(await s.all());
        else { statements.push(s); out.push({ results: [] }); }
      }
      return out;
    },
  };
  return { db: db as any, statements };
}

describe("applyReviewBatch", () => {
  const state = { state: "review" as const, dueAt: 10, stability: 1, difficulty: 5, elapsedDays: 0, scheduledDays: 1, learningStep: 0, reps: 1, lapses: 0 };
  const row = { id: "card-1", user_id: "u1", cohort_id: "b1", semester_id: "sem-7", state: "review", last_review_at: 1_000 };

  it("counts accepted, duplicates and stale separately", async () => {
    const { db } = fakeDb([row], ["dev-2"]);
    const result = await applyReviewBatch({
      db, userId: "u1", readableCohorts: ["b1"], nowMs: 5_000,
      reviews: [
        { cardId: "card-1", rating: 3, reviewedAt: 2_000, clientReviewId: "dev-1", state },
        { cardId: "card-1", rating: 3, reviewedAt: 2_000, clientReviewId: "dev-2", state },
        { cardId: "card-1", rating: 3, reviewedAt: 500, clientReviewId: "dev-3", state },
      ],
    });
    expect(result.accepted).toBe(2);
    expect(result.duplicates).toBe(1);
    expect(result.stale).toBe(1);
    expect(result.refused).toEqual([]);
  });

  it("treats a repeated client id inside one batch as a duplicate, not a batch abort", async () => {
    const { db, statements } = fakeDb([row]);
    const result = await applyReviewBatch({
      db, userId: "u1", readableCohorts: ["b1"], nowMs: 5_000,
      reviews: [
        { cardId: "card-1", rating: 3, reviewedAt: 2_000, clientReviewId: "dev-1", state },
        { cardId: "card-1", rating: 3, reviewedAt: 2_000, clientReviewId: "dev-1", state },
      ],
    });
    expect(result).toMatchObject({ accepted: 1, duplicates: 1 });
    // One review insert + one coalesced card update.
    expect(statements).toHaveLength(2);
  });

  it("coalesces card updates to the last applied review per card", async () => {
    const { db, statements } = fakeDb([row]);
    const result = await applyReviewBatch({
      db, userId: "u1", readableCohorts: ["b1"], nowMs: 5_000,
      reviews: [
        { cardId: "card-1", rating: 3, reviewedAt: 2_000, clientReviewId: "dev-1", state },
        { cardId: "card-1", rating: 4, reviewedAt: 3_000, clientReviewId: "dev-2", state },
        { cardId: "card-1", rating: 4, reviewedAt: 4_000, clientReviewId: "dev-3", state },
      ],
    });
    expect(result.accepted).toBe(3);
    // One multi-row history insert carrying all three rows, one card
    // update instead of three.
    expect(statements).toHaveLength(2);
  });

  it("refuses an unknown card without failing the batch", async () => {
    const { db } = fakeDb([row]);
    const result = await applyReviewBatch({
      db, userId: "u1", readableCohorts: ["b1"], nowMs: 5_000,
      reviews: [{ cardId: "ghost", rating: 3, reviewedAt: 2_000, state }],
    });
    expect(result.refused).toEqual([{ cardId: "ghost", code: "card_unknown" }]);
    expect(result.accepted).toBe(0);
  });
});
