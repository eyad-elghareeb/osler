import { SkeletonText } from "@/components/osler/ui-primitives";

/**
 * Route-level loading boundary for Settings.
 *
 * Settings paints a section rail beside a stack of setting rows. The skeleton
 * keeps both columns so the first paint has the page's structure: a rail on the
 * left (inline-start, so it flips under RTL by layout rather than by hand) and
 * rows on the right.
 */
export default function SettingsLoading() {
  const rows = Array.from({ length: 6 });
  return (
    <div className="flex flex-1 min-h-0 gap-6 p-4 md:p-6" aria-busy="true">
      <div className="hidden w-56 shrink-0 space-y-3 md:block">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="h-8 rounded-xs bg-muted animate-pulse" aria-hidden="true" />
        ))}
      </div>
      <div className="flex-1 space-y-6">
        {rows.map((_, i) => (
          <div key={i} className="rounded-xl border border-border p-4">
            <div className="mb-3 h-5 w-48 rounded-xs bg-muted animate-pulse" aria-hidden="true" />
            <SkeletonText lines={2} />
          </div>
        ))}
      </div>
    </div>
  );
}
