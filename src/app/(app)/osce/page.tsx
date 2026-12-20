"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { OsceStudio } from "@/components/osler/osce-studio";
import { RouteReady } from "@/components/osler/route-ready";
import { EngineGate } from "@/components/osler/engine-gate";
import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * OSCE hub + scenario studio, driven by `?uid=<scenario>`.
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders cleanly.
 */
export default function OscePage() {
  return (
    <Suspense fallback={<HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" />}>
      <RouteReady />
      <EngineGate view="osce">
        <OsceView />
      </EngineGate>
    </Suspense>
  );
}

function OsceView() {
  const params = useSearchParams();
  const uid = params.get("uid");
  return <OsceStudio uid={uid ?? null} />;
}
