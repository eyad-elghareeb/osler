"use client";

/**
 * useExamTries — the tracker's window into proctored exam tries.
 *
 * Reads the shared exam cache (lib/osler/exams) — the same store the exams
 * hub and notification diff use — so all surfaces agree without extra
 * requests. The tracker folds the tries into its native anatomy instead of
 * rendering its own exam list: in-progress tries join the In-Progress
 * section (Continue), released score rows join Recent sessions (Review),
 * and the Overview gains a summary tile strip. The full exam archive and
 * per-attempt review stay in the QBank Exams tab — this hook only feeds
 * the tracker's merge, never a parallel list.
 */

import * as React from "react";
import { EXAMS_EVENT, getCachedExamsSync, hydrateExamCache, refreshExamsCache, type ExamCache } from "@/lib/osler/exams";
import type { ExamResultSummary } from "@/lib/osler/cloud";

export interface ExamTries {
  /** In-progress attempts — time-sensitive, resumable. */
  actives: ExamResultSummary[];
  /** Submitted/expired tries, newest first (released exams only). */
  results: ExamResultSummary[];
}

/** Subscribe to the exam cache and split my tries into actives + scores.
 *  Returns empty arrays (not null) when nothing exists or cloud is off. */
export function useExamTries(): ExamTries {
  const [cache, setCache] = React.useState<ExamCache | null>(null);

  React.useEffect(() => {
    let alive = true;
    void hydrateExamCache().then(() => {
      if (alive) setCache(getCachedExamsSync());
    });
    void refreshExamsCache();
    const onChanged = () => setCache(getCachedExamsSync());
    window.addEventListener(EXAMS_EVENT, onChanged);
    return () => {
      alive = false;
      window.removeEventListener(EXAMS_EVENT, onChanged);
    };
  }, []);

  const tries = cache?.results ?? [];
  return {
    actives: tries.filter((r) => r.status === "in_progress"),
    results: tries
      .filter((r) => r.status !== "in_progress" && r.examReleased !== false)
      .sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0)),
  };
}
