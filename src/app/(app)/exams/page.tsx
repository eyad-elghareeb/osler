"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ExamsView, ExamsNotConfigured } from "@/components/osler/exams/exams-view";
import { RouteReady } from "@/components/osler/route-ready";
import { isEngineEnabled } from "@/lib/osler/config";

/**
 * Exams deep-link landing, driven by `?exam=<id>&attempt=<id>` (notification
 * center / tracker). Most students meet exams through the QBank hub's Exams
 * tab — this route exists for alerts and search. Static export friendly: no
 * dynamic route, no `_redirects` fallback needed. `useSearchParams` is
 * wrapped in `<Suspense>` so the page prerenders cleanly.
 */
export default function ExamsPage() {
  return (
    <Suspense fallback={null}>
      <RouteReady />
      <ExamsViewRoute />
    </Suspense>
  );
}

function ExamsViewRoute() {
  const params = useSearchParams();
  const exam = params.get("exam");
  const attempt = params.get("attempt");
  if (!isEngineEnabled("exam")) return <ExamsNotConfigured standalone />;
  return <ExamsView focusExamId={exam} focusAttemptId={attempt} />;
}
