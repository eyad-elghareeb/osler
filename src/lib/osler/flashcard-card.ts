/**
 * Card-level facts: what kind of card is this, and how many study units does it
 * become.
 *
 * Extracted from the studio so the same answers are available to lib code (the
 * note-text transform needs to know whether a card is cloze) without importing
 * a 2,500-line component. All pure, all card-scoped — nothing here knows about
 * decks, sessions or storage.
 */

import type { Flashcard } from "./types";

/** True when the card is a cloze card — explicit type, or cloze markup present.
 *
 *  Both checks matter. A pack that sets `"type": "cloze"` is declaring intent
 *  even if the text happens to hold no deletions yet, and a card that carries
 *  `{{c1::…}}` is cloze regardless of what its type field says. */
export function isClozeCard(card: Flashcard): boolean {
  return card.type === "cloze" || (!!card.text && CLOZE_DETECT_RE.test(card.text));
}

const CLOZE_DETECT_RE = /\{\{c\d+::/;

/** Collect the distinct cloze indices present in a source string, ascending. */
export function clozeIndices(text: string): number[] {
  const set = new Set<number>();
  // Fresh global instance per call — no shared lastIndex to reset.
  const re = /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    set.add(parseInt(m[1], 10));
  }
  return Array.from(set).sort((a, b) => a - b);
}

/** One card as the student sees it in a session. */
export interface StudyCard {
  /** Unique per study unit. A cloze card's extra units are `<cardId>::c<n>`. */
  reviewId: string;
  card: Flashcard;
  /** Which deletion this unit hides, or null for a basic card. */
  clozeIdx: number | null;
}

/** Split a flashcard `reviewId` back into the card id a content file carries
 *  and the deletion index it hides.
 *
 *  Both surfaces that receive a review id need this and neither can afford to
 *  get it wrong: a report's `qid` and the admin editor's `?focus=` are both the
 *  REVIEW id, and for a cloze card that is the composite `<cardId>::c<n>`,
 *  which appears NOWHERE in the file. Matching a card row against it verbatim
 *  finds nothing, which is why a report on a cloze card could never be located
 *  in the editor. */
export function splitCardReviewId(reviewId?: string | null): {
  cardId: string;
  clozeIdx: number | null;
} {
  if (!reviewId) return { cardId: "", clozeIdx: null };
  const m = reviewId.match(/^(.*)::c(\d+)$/);
  const cardId = m ? m[1] : reviewId;
  return { cardId, clozeIdx: m ? parseInt(m[2], 10) : null };
}

/** Return the authored card id for either a basic or cloze review id. */
export function sourceCardId(reviewId: string): string {
  return splitCardReviewId(reviewId).cardId;
}

/**
 * Expand source cards into study units.
 *
 * A basic card is one unit. A cloze card is one unit PER DISTINCT deletion
 * index, each hiding a different term — which is the whole point of authoring
 * one passage with several blanks.
 *
 * A card declared cloze whose text contains no deletions falls back to a single
 * basic unit rather than vanishing: it would otherwise be invisible in every
 * count, and a student with such a card would see the deck reported as one
 * card short.
 */
export function expandCards(cards: Flashcard[]): StudyCard[] {
  const out: StudyCard[] = [];
  for (const card of cards) {
    if (isClozeCard(card) && card.text) {
      const indices = clozeIndices(card.text);
      if (indices.length === 0) {
        out.push({ reviewId: card.id, card, clozeIdx: null });
      } else {
        for (const idx of indices) {
          out.push({ reviewId: `${card.id}::c${idx}`, card, clozeIdx: idx });
        }
      }
    } else {
      out.push({ reviewId: card.id, card, clozeIdx: null });
    }
  }
  return out;
}
