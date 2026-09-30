import type { RawReviewRecord } from "./state";
import { normalizeState } from "./state";
import type { SchedulerConfig } from "./types";

/**
 * Which cards a flashcard session draws from.
 *
 * `due` is the default and the reason the mode exists: a scheduler is only
 * worth running if the queue respects due dates, so "everything" has to be a
 * deliberate choice rather than the fallback for an empty queue.
 */
export type DeckScope = "due" | "new" | "leech" | "all";

/** A card the scheduler calls a leech: failed repeatedly, not just once. */
export const LEECH_LAPSE_THRESHOLD = 4;

export type CardOrder = "deck" | "random";

/** Session size. `0` means "no cap" — the whole filtered set, in order. */
export const DECK_CAP_CHOICES = [10, 20, 50, 0] as const;

export interface PoolCard {
  /** Study-card id: `cardId`, or `cardId::c<n>` for one cloze index. */
  reviewId: string;
  /** The record's review count, or 0 when never reviewed. */
  reviewCount: number;
  lapses: number;
  /** True when the card has never been reviewed. */
  isNew: boolean;
  /** True when dueDate has passed (always true for a new card). */
  isDue: boolean;
}

/** A bare-minimum view of a stored record; anything more is the caller's. */
export type RecordLookup = (reviewId: string) => RawReviewRecord | null | undefined;

export function isLeech(record: RawReviewRecord | null | undefined): boolean {
  return (record?.lapses ?? 0) >= LEECH_LAPSE_THRESHOLD;
}

/** Classify every card against the stored records. Pure — no store access. */
export function classifyCards(
  reviewIds: string[],
  lookup: RecordLookup,
  now: number = Date.now(),
): PoolCard[] {
  return reviewIds.map((reviewId) => {
    const record = lookup(reviewId);
    const reviewCount = record?.reviewCount ?? 0;
    return {
      reviewId,
      reviewCount,
      lapses: record?.lapses ?? 0,
      isNew: reviewCount === 0,
      // A never-reviewed card has no due date, which reads as "due now".
      isDue: !record?.dueDate || record.dueDate <= now,
    };
  });
}

export function filterByScope(cards: PoolCard[], scope: DeckScope): PoolCard[] {
  switch (scope) {
    case "due": return cards.filter((c) => c.isDue);
    // "new" excludes cards already in relearning: a card rated Again an hour
    // ago is not new, and re-showing it in the new queue would fight the
    // relearning step the scheduler just scheduled it into.
    case "new": return cards.filter((c) => c.isNew);
    case "leech": return cards.filter((c) => c.lapses >= LEECH_LAPSE_THRESHOLD);
    case "all": return cards;
  }
}

/** Counts for every scope, so the UI can label each filter before selecting it. */
export function scopeCounts(cards: PoolCard[]): Record<DeckScope, number> {
  return {
    due: cards.filter((c) => c.isDue).length,
    new: cards.filter((c) => c.isNew).length,
    leech: cards.filter((c) => c.lapses >= LEECH_LAPSE_THRESHOLD).length,
    all: cards.length,
  };
}

/**
 * Apply the scope, the cap and the order.
 *
 * Order is applied BEFORE the cap deliberately: shuffling then truncating gives
 * a different sample on every session, which is the point, whereas truncating
 * then shuffling would just reorder a fixed prefix forever.
 *
 * A cap larger than the pool is not an error — it means "everything available",
 * and the UI has already told the user how many that is.
 */
export function buildSession(
  cards: PoolCard[],
  options: { scope: DeckScope; cap: number; order: CardOrder },
): string[] {
  const filtered = filterByScope(cards, options.scope);
  const ordered =
    options.order === "random" ? shuffle([...filtered]) : filtered;
  const capped = options.cap > 0 ? ordered.slice(0, options.cap) : ordered;
  return capped.map((c) => c.reviewId);
}

/**
 * Cram: ignore due dates and take the given count, preferring the hardest cards.
 *
 * This is the escape hatch for a student revising the night before an exam —
 * they are not waiting for a schedule, they want the material they are worst at.
 * Ordering by lapses-then-least-recently-reviewed means the cards that would
 * otherwise stay buried come first.
 */
export function buildCramSession(
  cards: PoolCard[],
  count: number,
  lookup: RecordLookup,
): string[] {
  const ranked = [...cards].sort((a, b) => {
    if (b.lapses !== a.lapses) return b.lapses - a.lapses;
    if (a.isNew !== b.isNew) return a.isNew ? 1 : -1; // seen cards first
    const ra = lookup(a.reviewId)?.lastReviewed ?? 0;
    const rb = lookup(b.reviewId)?.lastReviewed ?? 0;
    return ra - rb; // least recently seen first
  });
  return ranked.slice(0, Math.max(0, count)).map((c) => c.reviewId);
}

/** Fisher-Yates. Returns a new array; the input is untouched. */
function shuffle<T>(input: T[]): T[] {
  for (let i = input.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [input[i], input[j]] = [input[j], input[i]];
  }
  return input;
}

/**
 * Drop the sibling review units of a card that is about to be shown.
 *
 * A cloze card with three blanks expands into three study cards sharing one
 * source card. Showing all three back to back is not review, it is memorising
 * the page — and rating the first one leaks the answer to the next. Burying the
 * siblings means the next blank of the same card appears in a later session.
 *
 * Returns the ids to REMOVE from the pool, so the caller can keep the rest.
 */
export function siblingReviewIds(reviewId: string, allReviewIds: string[]): string[] {
  const cardId = reviewId.split("::")[0];
  if (!reviewId.includes("::")) return [];
  return allReviewIds.filter((id) => id !== reviewId && id.split("::")[0] === cardId);
}

/** Re-exported so a caller can normalise a record without importing two modules. */
export { normalizeState };
export type { RawReviewRecord, SchedulerConfig };