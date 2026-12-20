"use client";

// ---------------------------------------------------------------------------
// Engine gates for student routes.
//
// An instance owner can switch an engine off (OSCE, the QBank, the Library,
// videos, flashcards) from the admin. "Off" has to mean the surface is gone,
// not that a card is hidden and the route still paints an empty hub: a
// bookmarked or shared URL used to land a student on a blank studio whose
// content would never arrive.
//
// Three layers make the switch hold:
//   1. the Worker answers 404 for a disabled engine's packs and manifests, so
//      nothing can be fetched even by URL;
//   2. this gate refuses to render the route, and offers the way back instead
//      of a broken screen;
//   3. the nav and hubs do not offer the surface in the first place (learn.tsx,
//      the mobile tab bar, the dashboard quick actions).
//
// The gate reads the config synchronously — the build bakes the public config
// into the bundle — and re-reads it once `loadConfig()` resolves, so a toggle
// flipped in the admin applies on the next page load without a rebuild.
// ---------------------------------------------------------------------------

import * as React from "react";
import { PowerOff } from "lucide-react";
import type { EngineType } from "@/lib/osler/types";
import type { OslerView } from "./app-shell";
import { isEngineEnabled, loadConfig } from "@/lib/osler/config";
import { useI18n } from "./i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { OslerCard } from "./ui-primitives";
import { Button } from "@/components/ui/button";

/**
 * Which engines a student view needs. A view opens while ANY engine behind it
 * is on, for the same reason the Worker's category gate does: the QBank hub
 * carries MCQs, written sets and exams side by side, and turning off written
 * sets must not close the hub.
 *
 * A view missing from this map is not engine-gated.
 */
export const VIEW_ENGINES: Partial<Record<OslerView, readonly EngineType[]>> = {
  qbank: ["quiz", "bank", "written", "exam"],
  library: ["library"],
  pdfs: ["library"],
  flashcards: ["flashcard"],
  osce: ["osce"],
  videos: ["video"],
};

function viewEnabled(view: OslerView): boolean {
  const engines = VIEW_ENGINES[view];
  if (!engines) return true;
  return engines.some((engine) => isEngineEnabled(engine));
}

/**
 * Whether a student view is available right now. Synchronous on first paint,
 * and refreshed once the live config (Worker `/v1/config`) has been applied.
 */
export function useViewAvailable(view: OslerView): boolean {
  const [available, setAvailable] = React.useState(() => viewEnabled(view));

  React.useEffect(() => {
    let cancelled = false;
    setAvailable(viewEnabled(view));
    void loadConfig()
      .then(() => {
        if (!cancelled) setAvailable(viewEnabled(view));
      })
      .catch(() => {
        // Keep what the bundled config said.
      });
    return () => {
      cancelled = true;
    };
  }, [view]);

  return available;
}

function EngineOffNotice() {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <OslerCard className="max-w-md p-8 text-center">
        <div className="mx-auto mb-4 flex size-11 items-center justify-center rounded-full bg-muted">
          <PowerOff className="size-5 text-muted-foreground" />
        </div>
        <h1 className="text-lg font-semibold">{t("engine.off.title")}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t("engine.off.body")}</p>
        <Button variant="outline" className="mt-6" onClick={() => navigate("learn")}>
          {t("engine.off.back")}
        </Button>
      </OslerCard>
    </div>
  );
}

/**
 * Renders `children` while the view's engine is on, and an explanation instead
 * of a broken screen when it is off. Use it inside the route page, after
 * `<RouteReady />`, so the boot gate still clears on a disabled route.
 */
export function EngineGate({ view, children }: { view: OslerView; children: React.ReactNode }) {
  const available = useViewAvailable(view);
  if (!available) return <EngineOffNotice />;
  return <>{children}</>;
}
