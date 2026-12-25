"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { PdfsStudio } from "@/components/osler/pdfs-studio";
import { RouteReady } from "@/components/osler/route-ready";
import { EngineGate } from "@/components/osler/engine-gate";
import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * PDFs hub + reader, driven by `?article=<file>` (an exact PDF) or
 * `?uid=<pack uid>` (a library pack — opens the PDF filed in it). `&page=N`
 * opens that PDF on that page, which is how a note made from a mark comes
 * back to the page it was made on.
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders cleanly.
 */
export default function PdfsPage() {
  return (
    <Suspense fallback={<HubSkeleton statCount={2} cardCount={6} className="flex flex-col flex-1 min-h-0" />}>
      <RouteReady />
      <EngineGate view="pdfs">
        <PdfsView />
      </EngineGate>
    </Suspense>
  );
}

function PdfsView() {
  const params = useSearchParams();
  const article = params.get("article");
  const uid = params.get("uid");
  const from = params.get("from");
  // A page that is not a page number is not worth an error: open at the top.
  const page = Number.parseInt(params.get("page") ?? "", 10);
  return (
    <PdfsStudio
      initialArticle={article ?? undefined}
      initialPackUid={uid ?? undefined}
      initialPage={Number.isFinite(page) && page > 1 ? page : undefined}
      initialFrom={from ?? undefined}
    />
  );
}
