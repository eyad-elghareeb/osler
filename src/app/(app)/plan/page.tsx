"use client";

import { StudyPlan } from "@/components/osler/study-plan";
import { RouteReady } from "@/components/osler/route-ready";

export default function PlanPage() {
  return (
    <>
      <RouteReady />
      <StudyPlan />
    </>
  );
}
