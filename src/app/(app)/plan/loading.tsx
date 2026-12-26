import { SkeletonCard, SkeletonText } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for Today's plan.
 *
 * The page is a header over four stat tiles and one session card, so the
 * skeleton is that shape: a hub grid here would promise content rows the
 * plan never paints, which is worse than the blank it replaces.
 */
export default function PlanLoading() {
  return (
    <div className="osler-page" aria-busy="true">
      <div className="osler-page__inner">
        <div className="space-y-2">
          <div className="h-7 w-44 rounded bg-muted animate-pulse" aria-hidden="true" />
          <SkeletonText lines={1} className="max-w-md" />
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <SkeletonCard lines={2} />
          <SkeletonCard lines={2} />
          <SkeletonCard lines={2} />
          <SkeletonCard lines={2} />
        </div>
        <SkeletonCard lines={4} className="mt-4" />
      </div>
    </div>
  );
}
