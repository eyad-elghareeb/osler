"use client";

/**
 * TrackerExamResults — the "my exam tries" section of the QBank tracker.
 *
 * Reads the shared exam cache (lib/osler/exams) — the same store the exams
 * hub and notification diff use — so all three surfaces agree without extra
 * requests. In-progress tries offer a one-tap Continue (they resume through
 * the exams hub); submitted/expired tries are score rows, deep-linked into
 * the released attempt's review (QBank Exams tab). Hidden when there are
 * no tries at all.
 */

import * as React from "react";
import { CheckCircle2, ChevronRight, Clock, FileBadge, Hourglass, Trophy, XCircle, CircleDot } from "lucide-react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { EmptyState, SectionHeading } from "@/components/osler/ui-primitives";
import { EXAMS_EVENT, getCachedExamsSync, hydrateExamCache, refreshExamsCache, type ExamCache } from "@/lib/osler/exams";
import type { ExamResultSummary } from "@/lib/osler/cloud";

export function TrackerExamResults({ limit = 4 }: { limit?: number }) {
  const { t, rtl, lang } = useI18n();
  const router = useRouter();
  const [cache, setCache] = React.useState<ExamCache | null>(null);

  React.useEffect(() => {
    let alive = true;
    void hydrateExamCache().then(() => {
      if (!alive) return;
      setCache(getCachedExamsSync());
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
  // In-progress first (they're time-sensitive), then scored tries by recency.
  const actives = tries.filter((r) => r.status === "in_progress");
  const results = tries.filter((r) => r.status !== "in_progress").slice(0, limit);
  const shownActives = actives.slice(0, limit);
  if (tries.length === 0) return null;

  const open = (r: ExamResultSummary) => {
    haptic("light");
    router.push(`/qbank/?tab=exams&exam=${encodeURIComponent(r.examId)}&attempt=${encodeURIComponent(r.attemptId)}`);
  };

  // Resume lands on the exams hub scoped to the exam: its card shows the
  // existing Resume affordance (state rebuilt from the server when needed).
  const resume = (r: ExamResultSummary) => {
    haptic("light");
    router.push(`/qbank/?tab=exams&exam=${encodeURIComponent(r.examId)}`);
  };

  return (
    <div>
      <SectionHeading
        icon={Trophy}
        actions={
          <Button
            variant="ghost"
            size="sm"
            className="gap-1 text-muted-foreground"
            onClick={() => {
              haptic("selection");
              router.push("/qbank/?tab=exams");
            }}
          >
            {t("exam.tracker.viewAll")}
            <ChevronRight className={cn("size-3.5", rtl && "rotate-180")} />
          </Button>
        }
      >
        {t("exam.tracker.title")}
      </SectionHeading>
      <div className="flex flex-col gap-2">
        {shownActives.map((r) => {
          // deadlineAt is an absolute epoch, so a local toLocaleTimeString is
          // correct. A deadline the sweep hasn't processed yet still says
          // nothing new — hide the past time instead of showing it as future.
          const overdue = r.deadlineAt != null && r.deadlineAt + 120_000 < Date.now();
          const time = r.deadlineAt != null && !overdue
            ? new Date(r.deadlineAt).toLocaleTimeString(lang === "ar" ? "ar" : "en", { hour: "2-digit", minute: "2-digit" })
            : null;
          return (
            <div key={r.attemptId} dir={rtl ? "rtl" : "ltr"} className="osler-card--default flex items-center gap-3">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-warning/10 text-warning">
                <Clock className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{r.title}</div>
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <Badge variant="outline" className="text-[11px] text-warning">
                    <CircleDot className="me-1 size-3" /> {t("exam.tracker.inProgress")}
                  </Badge>
                  {time != null && <span>{t("exam.tracker.endsAt", { time })}</span>}
                </div>
              </div>
              <Button variant="outline" size="sm" className="shrink-0 gap-1" onClick={() => resume(r)}>
                {t("exam.tracker.continueExam")}
                <ChevronRight className={cn("size-3.5 opacity-60", rtl && "rotate-180")} />
              </Button>
            </div>
          );
        })}
        {results.map((r) => {
          const passed = r.passingPercent == null ? null : (r.scorePercent ?? 0) >= r.passingPercent;
          const provisional = r.gradingStatus === "pending";
          const score = r.scorePercent != null ? `${Math.round(r.scorePercent * 10) / 10}%` : "—";
          return (
            <div
              key={r.attemptId}
              className="osler-card--default flex items-center gap-3"
              dir={rtl ? "rtl" : "ltr"}
            >
              <div
                className={cn(
                  "flex size-11 shrink-0 items-center justify-center rounded-xl",
                  !provisional && passed === false ? "bg-destructive/10 text-destructive" : "bg-primary/10 text-primary",
                )}
              >
                <FileBadge className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{r.title}</div>
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <Badge
                    variant="outline"
                    className={cn(
                      "text-[11px] tabular-nums",
                      !provisional && passed === true && "text-success",
                      !provisional && passed === false && "text-destructive",
                      provisional && "text-warning",
                    )}
                  >
                    {provisional ? <Hourglass className="me-1 size-3" /> : passed === true ? <CheckCircle2 className="me-1 size-3" /> : passed === false ? <XCircle className="me-1 size-3" /> : null}
                    {score}
                  </Badge>
                  {provisional && <span className="text-warning">{t("exam.tracker.gradingPending")}</span>}
                  {!provisional && r.passingPercent != null && (
                    <span>
                      {t("exam.tracker.passMark", { mark: String(r.passingPercent) })}
                      {passed === true ? ` · ${t("exam.hub.passed")}` : passed === false ? ` · ${t("exam.hub.failed")}` : ""}
                    </span>
                  )}
                  {r.autoSubmitted && <span className="text-warning">{t("exam.hub.autoSubmitted")}</span>}
                  {r.submittedAt != null && <span>{new Date(r.submittedAt).toLocaleDateString(lang === "ar" ? "ar" : "en")}</span>}
                </div>
              </div>
              <Button variant="outline" size="sm" className="shrink-0 gap-1" onClick={() => open(r)}>
                {t("exam.tracker.review")}
                <ChevronRight className={cn("size-3.5 opacity-60", rtl && "rotate-180")} />
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
