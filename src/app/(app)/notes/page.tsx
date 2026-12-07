"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { NotesStudio } from "@/components/osler/notes-studio";
import { RouteReady } from "@/components/osler/route-ready";
import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * Notes hub + editor, driven by `?note=<id>` / `?folder=<id>` deep links.
 * Static export friendly: no dynamic route — see qbank/page.tsx for the
 * same Suspense + RouteReady pattern.
 */
export default function NotesPage() {
  return (
    <Suspense fallback={<HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" />}>
      <RouteReady />
      <NotesView />
    </Suspense>
  );
}

function NotesView() {
  const params = useSearchParams();
  return (
    <NotesStudio
      noteParam={params.get("note")}
      folderParam={params.get("folder")}
    />
  );
}
