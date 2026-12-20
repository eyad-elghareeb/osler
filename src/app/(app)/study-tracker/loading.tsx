import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for the Study Tracker.
 *
 * A stat-led surface: the tracker opens on its summary tiles, so the skeleton
 * paints the tile row and a couple of cards rather than a wall of placeholders.
 */
export default function StudyTrackerLoading() {
  return <HubSkeleton statCount={4} cardCount={3} className="flex flex-col flex-1 min-h-0" />;
}
