import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for the Learn hub.
 *
 * Learn is the widest hub in the app (courses, lectures, articles, videos and
 * PDFs behind one route), so it is the one most likely to be opened cold after
 * a deploy and the one where a blank interim is most visible. Shape: stat row
 * over a dense card grid, matching what the hub paints.
 */
export default function LearnLoading() {
  return <HubSkeleton statCount={4} cardCount={9} className="flex flex-col flex-1 min-h-0" />;
}
