"use client";

import { ENGINE_META } from "@/lib/osler/content";
import type { ContentTreeNode } from "@/lib/osler/types";
import type { StudyCard } from "@/lib/osler/flashcard-card";

export const FLASHCARD_COLOR = ENGINE_META.flashcard.color;

/** Interval, in days, past which a card counts as "mature".
 *
 *  Anki's default, and the same threshold most SRS dashboards use: below three
 *  weeks a card is still being consolidated and will come back soon, so calling
 *  it learned overstates things. Deliberately a module constant rather than a
 *  setting — it is a definition, not a preference, and a number the student can
 *  change is a number that stops meaning anything across their devices. */
export const MATURE_INTERVAL_DAYS = 21;

/** Next card after `from` with no result yet, wrapping past the end; -1 when
 *  every card in the session has been rated. Rating the LAST POSITION used to
 *  complete the session even with earlier cards untouched — a student could
 *  page to the end, rate one card, and be told the session was done. */
export function findNextUnrated(
  from: number,
  cards: StudyCard[],
  rated: Set<string>,
): number {
  for (let step = 1; step <= cards.length; step++) {
    const index = (from + step) % cards.length;
    if (!rated.has(cards[index].reviewId)) return index;
  }
  return -1;
}

/** Per-field cap on the card body attached to a report. A pack's cards carry
 *  16-31 inline image tags between them, so a long `back` can be most of a
 *  context's 16KB budget on its own — and a truncated card preview is worth far
 *  more to an admin than a rejected report. */
export const TICKET_CARD_FIELD_MAX = 2_000;

/** Stable empty lists so memo/effect identities never change while idle. */
export const EMPTY_NODES: ContentTreeNode[] = [];
export const EMPTY_STUDY_CARDS: StudyCard[] = [];

let sessionSeq = 0;
/** Runtime-unique session key (the card face remounts on a new session). */
export function nextSessionId(): string {
  sessionSeq += 1;
  return `fc-${Date.now().toString(36)}-${sessionSeq}`;
}
