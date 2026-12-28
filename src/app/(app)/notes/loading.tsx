import { SkeletonText } from "@/components/osler/ui-primitives";

/** Route-level loading boundary for Notes: a list rail beside an editor pane.
 *  Both columns are painted so the first frame has the page's structure rather
 *  than a centred spinner that then jumps sideways. */
export default function NotesLoading() {
  return (
    <div className="flex flex-1 min-h-0" aria-busy="true">
      <div className="hidden w-64 shrink-0 space-y-3 border-e border-border p-3 md:block">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="h-7 rounded-xs bg-muted animate-pulse" aria-hidden="true" />
        ))}
      </div>
      <div className="flex-1 p-6">
        <div className="mb-4 h-7 w-56 rounded-xs bg-muted animate-pulse" aria-hidden="true" />
        <SkeletonText lines={8} />
      </div>
    </div>
  );
}
