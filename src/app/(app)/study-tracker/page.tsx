"use client";

import { StudyTrackerPage } from "@plugins/study-tracker/src/study-tracker-page";
import { RouteReady } from "@/components/osler/route-ready";

export default function StudyTrackerPageRoute() {
  return (
    <>
      <RouteReady />
      <StudyTrackerPage />
    </>
  );
}
