import { HubSkeleton } from "@/components/osler/ui-primitives";

/** Route-level loading boundary for the Flashcards studio: deck tiles over a
 *  stat row, which is the shape the studio commits to on first paint. */
export default function FlashcardsLoading() {
  return <HubSkeleton statCount={3} cardCount={6} className="flex flex-col flex-1 min-h-0" />;
}
