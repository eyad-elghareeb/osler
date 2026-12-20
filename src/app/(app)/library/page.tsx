"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { Library } from "@/components/osler/library";
import { RouteReady } from "@/components/osler/route-ready";
import { EngineGate } from "@/components/osler/engine-gate";
import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Library hub + reader, driven by `?article=<file>` (an exact article) or
 * `?uid=<pack uid>` (a pack — opens its first article).
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders cleanly.
 */
export default function LibraryPage() {
  return (
    <Suspense fallback={<HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" />}>
      <RouteReady />
      <EngineGate view="library">
        <LibraryView />
      </EngineGate>
    </Suspense>
  );
}

function LibraryView() {
  const params = useSearchParams();
  const article = params.get("article");
  const uid = params.get("uid");
  return <Library initialArticleId={article ?? undefined} initialPackUid={uid ?? undefined} />;
}
