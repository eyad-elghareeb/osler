"use client";

import type { ContentTreeNode } from "@/lib/osler/types";
import type { StudyCard } from "@/lib/osler/flashcard-card";

export type ViewMode = "decks" | "study" | "complete";

/**
 * One card in a frozen session, bound to the LEAF deck it was authored in.
 *
 * A session can be launched from a folder that aggregates many leaf decks, and
 * reviews are stored per leaf (`<leafUid>:<reviewId>`). Carrying the leaf on the
 * card — instead of assuming the whole session belongs to the launch node — is
 * what lets a folder session record and advance every card correctly.
 */
export interface SessionCard {
  /** Leaf deck the card was authored in — the review key's first half. */
  deckUid: string;
  study: StudyCard;
}

/**
 * A running study session, frozen at the moment Start is pressed.
 *
 * The cards are a SNAPSHOT, not a live view of the deck: the session's size,
 * order and contents must not move under the student while they rate cards.
 * Rendering the deck instead of this list was the bug that made a 5-card
 * session paint the deck's first five cards — and then paint the same first
 * five again when a new session was started.
 */
export interface ActiveFlashcardSession {
  /** Stable key: a fresh session remounts the card face even on the same deck. */
  id: string;
  /** Ordered study cards chosen by the session sheet, immutable for its lifetime. */
  cards: SessionCard[];
  /** "library" for the hub next-action due queue, which spans every deck and
   *  so has no launch node: the study/complete screens name the library
   *  instead of a deck, and deck-scoped actions (reset) stay hidden. */
  scope?: "deck" | "library";
}

/** Stable empty lists so memo/effect identities never change while idle. */
const EMPTY_NODES: ContentTreeNode[] = [];
const EMPTY_STUDY_CARDS: StudyCard[] = [];

let sessionSeq = 0;
/** Runtime-unique session key (the card face remounts on a new session). */
function nextSessionId(): string {
  sessionSeq += 1;
  return `fc-${Date.now().toString(36)}-${sessionSeq}`;
}

export interface FlashcardStudioProps {
  uid?: string | null;
  onExit?: () => void;
  onOpenPack?: (item: ContentTreeNode) => void;
  onNavigateHome?: () => void;
  /** Called when the user swipes back to navigate to the Learn hub. */
  onNavigateBack?: () => void;
}

/** Mutable ref the walkthrough dialog (which lives in the wrapper, so it
 *  survives deck/study mode changes) uses to reach actions only the inner
 *  knows (start a deck, flip the card). */
export interface WalkthroughActionBridge {
  current: ((action: string) => void) | null;
}
