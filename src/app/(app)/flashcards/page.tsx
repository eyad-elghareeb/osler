"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { FlashcardStudio } from "@/components/osler/flashcard-studio";
import { RouteReady } from "@/components/osler/route-ready";
import { EngineGate } from "@/components/osler/engine-gate";
import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Flashcard hub + deck studio, driven by `?uid=<deck>`.
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders cleanly.
 */
export default function FlashcardsPage() {
  return (
    <Suspense fallback={<HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" />}>
      <RouteReady />
      <EngineGate view="flashcards">
        <FlashcardsView />
      </EngineGate>
    </Suspense>
  );
}

function FlashcardsView() {
  const params = useSearchParams();
  const uid = params.get("uid");
  return <FlashcardStudio uid={uid ?? null} />;
}
