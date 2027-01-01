"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { QBankStudio } from "@/components/osler/qbank-studio";
import { RouteReady } from "@/components/osler/route-ready";
import { EngineGate } from "@/components/osler/engine-gate";
import { HubSkeleton } from "@/components/osler/ui-primitives";

/**
 * QBank hub + pack studio, driven by `?uid=<pack>`.
 * Static export friendly: no dynamic route, no `_redirects` fallback needed.
 * `useSearchParams` is wrapped in `<Suspense>` so the page prerenders cleanly.
 *
 * The studio is ALWAYS mounted and self-loads the pack from the `uid` prop —
 * navigating `/qbank` → `/qbank?uid=X` never changes the rendered component
 * type, so the hub is never unmounted/remounted and its loaded tree survives.
 *
 * Additional deep-link params:
 *   - `?resume=1`            force-resume the active in-progress session.
 *   - `?review=<sessionId>`  open a saved session in read-only review mode.
 *   - `?retake=<sessionId>`  restart a saved session with only its wrong questions.
 *   - `?question=<q-id>`     open the pack ON that question (a search hit).
 *   - `?myContent=<spec>`    start a native session from the My Content
 *                            plugin's local library (consumed once).
 *   - `?folder=<node-uid>`   open the Content tab inside the given folder.
 *   - `?tab=exams&exam=<id>&attempt=<id>`  land on the Exams tab focused on a
 *     released attempt (notifications, tracker, post-submit result handoff).
 */
export default function QBankPage() {
  return (
    <Suspense fallback={<HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" />}>
      <RouteReady />
      <EngineGate view="qbank">
        <QBankView />
      </EngineGate>
    </Suspense>
  );
}

function QBankView() {
  const params = useSearchParams();
  const uid = params.get("uid");
  const folder = params.get("folder");
  const tab = params.get("tab");
  const resume = params.get("resume") === "1";
  const reviewSessionId = params.get("review");
  const retakeSessionId = params.get("retake");
  const examLaunch = params.get("examLaunch") === "1";
  const exam = params.get("exam");
  const attempt = params.get("attempt");
  const question = params.get("question");
  const myContent = params.get("myContent");
  return (
    <QBankStudio
      uid={uid ?? null}
      folder={folder}
      tab={tab}
      forceResume={resume}
      reviewSessionId={reviewSessionId ?? null}
      retakeSessionId={retakeSessionId ?? null}
      examLaunch={examLaunch}
      myContentSpec={myContent}
      question={question ?? null}
      examFocus={(exam || attempt) && tab === "exams" ? { examId: exam, attemptId: attempt } : null}
    />
  );
}
