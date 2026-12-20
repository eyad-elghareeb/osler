import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for the QBank hub.
 *
 * The hub's own tabs (create, content, history, tracker) render their own
 * skeletons once they mount; this file covers the gap before the route segment
 * itself resolves, which is the one that used to paint nothing. Two stat tiles
 * and a card grid is the shape the hub commits to.
 */
export default function QbankLoading() {
  return <HubSkeleton statCount={2} cardCount={6} className="flex flex-col flex-1 min-h-0" />;
}
