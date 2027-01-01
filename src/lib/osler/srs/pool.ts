import type { RawReviewRecord } from "./state";
import { normalizeState } from "./state";
import { sourceCardId, splitCardReviewId } from "../flashcard-card";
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
  return Number.isFinite(record?.lapses) && (record?.lapses as number) >= LEECH_LAPSE_THRESHOLD;
}

/** A stored counter as a count: non-finite or negative reads as zero, the
 *  same guard normalizeState applies before scheduling. */
function storedCount(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value as number)) : 0;
}

/** Classify every card against the stored records. Pure — no store access. */
export function classifyCards(
  reviewIds: string[],
  lookup: RecordLookup,
  now: number = Date.now(),
): PoolCard[] {
  return reviewIds.map((reviewId) => {
    const record = lookup(reviewId);
    const reviewCount = storedCount(record?.reviewCount);
    return {
      reviewId,
      reviewCount,
      lapses: storedCount(record?.lapses),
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

/** Counts for every scope, so the UI can label each filter before selecting it.
 *
 *  In SOURCE CARDS, not review units: the sheet opens at most one unit per card
 *  (see `collapseToCards`), so a three-blank cloze card must count once in every
 *  filter — otherwise the pill says 3 while Start can only ever open 1. */
export function scopeCardCounts(cards: PoolCard[]): Record<DeckScope, number> {
  const distinct = (scope: DeckScope) =>
    new Set(filterByScope(cards, scope).map((c) => sourceCardId(c.reviewId))).size;
  return {
    due: distinct("due"),
    new: distinct("new"),
    leech: distinct("leech"),
    all: distinct("all"),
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

/**
 * Keep at most one study unit per source card, in the given order.
 *
 * A cloze card expands into one unit per blank, but the session sheet shows
 * them one card at a time: showing every blank of one passage back to back is
 * memorising the page, and rating the first leaks the answer to the next.
 *
 * Collapsing AFTER capping is the bug this exists to prevent — a three-blank
 * card could fill three of ten slots and the sheet would promise ten cards
 * while opening eight. Collapsing BEFORE capping makes `cap` count cards.
 * The first unit of a card in the incoming order wins, so the caller's
 * ordering (deck, shuffled, or cram-ranked) decides which blank is shown.
 *
 * `cap = 0` means no cap.
 */
export function collapseToCards(reviewIds: string[], cap: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of reviewIds) {
    const cardId = sourceCardId(id);
    if (seen.has(cardId)) continue;
    seen.add(cardId);
    out.push(id);
    if (cap > 0 && out.length >= cap) break;
  }
  return out;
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
 * Shuffle by SOURCE CARD, keeping each card's cloze units together.
 *
 * Shuffling review units and then taking one per card would bias the sample
 * toward cloze cards: a three-blank card has three chances to land in the first
 * `cap` units, a basic card only one. Shuffling card groups and then picking a
 * representative gives every card the same probability of being chosen.
 */
export function shuffleCardGroups(reviewIds: string[]): string[] {
  const groups = new Map<string, string[]>();
  for (const id of reviewIds) {
    const cardId = sourceCardId(id);
    const group = groups.get(cardId);
    if (group) group.push(id);
    else groups.set(cardId, [id]);
  }
  return shuffle([...groups.values()]).flat();
}

/**
 * One study unit per source card, picking the unit that most needs review.
 *
 * A cloze card is one source card with several blanks. A session must show at
 * most one blank (see `collapseToCards`), but always keeping the FIRST unit
 * means only `c1` is ever studied: `c2` and `c3` accumulate a schedule and are
 * never shown. Ordering siblings by due date — and putting a never-reviewed
 * sibling ahead of any reviewed one — rotates the blanks naturally, because the
 * unit just rated moves out of the due queue while its untouched siblings stay
 * in it.
 *
 * Card ORDER is the incoming order: only the representative unit changes.
 */
export function pickOneUnitPerCard(
  reviewIds: string[],
  lookup: RecordLookup,
  cap: number,
): string[] {
  /** Never reviewed sorts ahead of every real due date: teach the blank first. */
  const dueAt = (id: string): number => lookup(id)?.dueDate ?? Number.NEGATIVE_INFINITY;
  const best = new Map<string, string>();
  for (const id of reviewIds) {
    const cardId = sourceCardId(id);
    const incumbent = best.get(cardId);
    if (incumbent === undefined || dueAt(id) < dueAt(incumbent)) best.set(cardId, id);
  }
  const out = [...best.values()];
  return cap > 0 ? out.slice(0, cap) : out;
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
  const { cardId, clozeIdx } = splitCardReviewId(reviewId);
  if (clozeIdx === null) return [];
  return allReviewIds.filter((id) => id !== reviewId && sourceCardId(id) === cardId);
}

/** Re-exported so a caller can normalise a record without importing two modules. */
export { normalizeState };
export type { RawReviewRecord, SchedulerConfig };
