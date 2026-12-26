import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for Today's plan.
 *
 * Same contract as cram/loading.tsx: without this file the interim
 * between the committed navigation and the route chunk resolving
 * paints nothing under the shell. The plan is a stat row over session
 * cards, so the skeleton keeps that shape.
 */
export default function PlanLoading() {
  return <HubSkeleton statCount={3} cardCount={4} className="flex flex-col flex-1 min-h-0" />;
}
