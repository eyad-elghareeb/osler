"use client";

import { Suspense } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { HubSkeleton } from "@/components/osler/ui-primitives";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { withChunkBoundary } from "@/components/osler/lazy-tools";
import { RouteReady } from "@/components/osler/route-ready";
import { EngineGate } from "@/components/osler/engine-gate";

/**
 * Videos hub + player, driven by `?video=<video id>` (an exact video) or
 * `?uid=<pack uid>` (a pack — opens its first video).
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders cleanly.
 */
export default function VideosPage() {
  return (
    <Suspense fallback={null}>
      <RouteReady />
      <EngineGate view="videos">
        <VideosView />
      </EngineGate>
    </Suspense>
  );
}

const VideosStudio = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@/components/osler/videos-studio").then((m) => ({ default: m.VideosStudio }))),
  // WEBKIT-FLEX-HEIGHT FIX: this fallback mounts directly in the
  // `overflow: visible` `.osler-vt-content` — it needs `flex-1 min-h-0`
  // (contract in app-shell.tsx) or its `h-full` collapses to 0 on older
  // WebKit and the chunk load reads as an empty page.
  { ssr: false, loading: () => <HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" /> }
));

function VideosView() {
  const params = useSearchParams();
  const video = params.get("video");
  const uid = params.get("uid");
  return <VideosStudio initialVideoId={video ?? undefined} initialPackUid={uid ?? undefined} />;
}
