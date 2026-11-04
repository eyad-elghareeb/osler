"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ExamsView } from "@/components/osler/exams/exams-view";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Exams hub + proctored runner, driven by `?exam=<id>&attempt=<id>` deep links
 * (notification center / tracker). Static export friendly: no dynamic route,
 * no `_redirects` fallback needed. `useSearchParams` is wrapped in
 * `<Suspense>` so the page prerenders cleanly.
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
  return <ExamsView focusExamId={exam} focusAttemptId={attempt} />;
}
