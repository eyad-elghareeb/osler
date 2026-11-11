"use client";

import * as React from "react";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { Library } from "@/components/osler/library";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Library hub + reader, driven by `?article=<file>` (an exact article) or
 * `?uid=<pack uid>` (a pack — opens its first article).
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders cleanly.
 */
export default function LibraryPage() {
  return (
    <Suspense fallback={null}>
      <RouteReady />
      <LibraryView />
    </Suspense>
  );
}

function LibraryView() {
  const params = useSearchParams();
  const article = params.get("article");
  const uid = params.get("uid");
  return <Library initialArticleId={article ?? undefined} initialPackUid={uid ?? undefined} />;
}
