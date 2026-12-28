import { SkeletonCard, SkeletonText } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for Profile.
 *
 * Profile is not a hub: it is an identity block over a stack of setting cards.
 * A hub skeleton here would promise a stat row and a grid the page never
 * paints, which is worse than the blank it replaces - the shape has to be the
 * shape of what is coming.
 */
export default function ProfileLoading() {
  return (
    <div className="flex flex-col flex-1 min-h-0 gap-6 p-4 md:p-6" aria-busy="true">
      <div className="flex items-center gap-4">
        <div className="size-16 rounded-full bg-muted animate-pulse" aria-hidden="true" />
        <div className="flex-1 space-y-2">
          <div className="h-5 w-40 rounded-xs bg-muted animate-pulse" aria-hidden="true" />
          <SkeletonText lines={1} className="max-w-xs" />
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <SkeletonCard lines={3} />
        <SkeletonCard lines={3} />
        <SkeletonCard lines={2} />
        <SkeletonCard lines={2} />
      </div>
    </div>
  );
}
