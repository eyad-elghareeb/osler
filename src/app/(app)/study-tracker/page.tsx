"use client";

/**
 * Route shell only: the Study Tracker's page shape and disabled gate
 * live in its plugin folder (plugins/study-tracker/src/route.tsx).
 * This file exists because Next.js routes must live under src/app.
 */

import { RouteReady } from "@/components/osler/route-ready";
import { StudyTrackerRoute } from "@plugins/study-tracker/src/route";

export default function StudyTrackerPageRoute() {
  return (<><RouteReady /><StudyTrackerRoute /></>);
}
