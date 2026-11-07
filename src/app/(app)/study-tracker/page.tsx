"use client";

import * as React from "react";
import { StudyTrackerPage } from "@/components/osler/study-tracker/study-tracker-page";
import { RouteReady } from "@/components/osler/route-ready";

export default function StudyTrackerPageRoute() {
  return (
    <>
      <RouteReady />
      <StudyTrackerPage />
    </>
  );
}
