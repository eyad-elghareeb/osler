import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for the ink preview.
 *
 * The repo's guard requires one that carries a skeleton and marks itself as
 * loading: a route with a page and no boundary paints a blank page under the
 * shell while its chunk loads, and a boundary around nothing is not a boundary.
 * The page itself is two strokes, so one skeleton card is the honest shape.
 */
export default function InkPreviewLoading() {
  return (
    <div className="p-6" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading the ink preview</span>
      <HubSkeleton statCount={0} cardCount={2} className="flex flex-col flex-1 min-h-0" />
    </div>
  );
}
