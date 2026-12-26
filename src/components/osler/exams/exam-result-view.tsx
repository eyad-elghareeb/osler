"use client";

/**
 * ExamResultView — the released verdict for one attempt, mirroring the
 * QBank post-session results screen (hero verdict surface + distribution +
 * stat tiles, then the per-question review).
 *
 * Three shapes, decided by the server:
 *  - pending    (admin has not released yet) → "awaiting results" hero;
 *  - score_only (showAnswers false)          → score + counts, no questions;
 *  - full                                      → score + per-question review
 *    (chosen vs. correct, explanation, images) rendered like the QBank
 *    review, with the correct answer highlighted.
 */

import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  CircleDashed,
  Clock,
  FileBadge,
  FileText,
  Hourglass,
  Layers,
  ListChecks,
  RotateCcw,
  Target,
  Trophy,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { useLightbox } from "@/components/osler/lightbox-provider";
import { haptic } from "@/lib/osler/native";
import { LANGUAGES, type UiLang } from "@/lib/osler/i18n/languages";
import { dateLocale } from "@/lib/osler/i18n";
import { fetchExamAttemptResult, type ExamAttemptResult, type ExamResultQuestion } from "@/lib/osler/cloud";
import { LoadingState, PageHeader, SectionHeading, StatTile } from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { useCountUp } from "@/hooks/use-count-up";
import { formatPercent } from "@/lib/number-format";

export interface ExamResultViewProps {
  examId: string;
  attemptId: string;
  onBack: () => void;
  /** Opens the released result in QuizView, like a saved Tracker session. */
  onReview?: (examId: string, attemptId: string) => void;
}

export function ExamResultView({ examId, attemptId, onBack, onReview }: ExamResultViewProps) {
  const { t, rtl, lang } = useI18n();
  const [data, setData] = React.useState<ExamAttemptResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [retryNonce, setRetryNonce] = React.useState(0);

  React.useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    (async () => {
      try {
        const result = await fetchExamAttemptResult(examId, attemptId);
        if (!cancelled) { setData(result); setError(null); }
      } catch (e: unknown) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [examId, attemptId, retryNonce]);

  // One outcome haptic on the reveal moment, fired once per attempt. The
  // ref is only marked after real data arrives — the first run has data=null
  // and must not consume the one-shot.
  const celebratedRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!data || data.resultsPending || celebratedRef.current === attemptId) return;
    celebratedRef.current = attemptId;
    haptic(data.gradingPending ? "warning" : data.passed === false ? "error" : "success");
  }, [attemptId, data]);

  // Count-up animation for the hero score (reduced-motion safe).
  const rawPercent = data ? (data.scorePercent ?? ((data.correctCount ?? 0) / Math.max(1, data.totalQuestions ?? 0)) * 100) : 0;
  const scoreCount = useCountUp(Math.round(rawPercent * 10) / 10, { ...(lang === "ar" ? { prefix: "٪" } : { suffix: "%" }), decimals: Number.isInteger(Math.round(rawPercent * 10) / 10) ? 0 : 1 });

  if (error) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner space-y-4">
          <Button variant="ghost" size="sm" onClick={onBack} className="w-fit gap-1.5">
            <ChevronLeft className={cn("size-4", rtl && "rotate-180")} />
            {t("exam.result.back")}
          </Button>
          <div className="rounded-xl border border-destructive/30 bg-destructive-soft p-4 text-sm text-destructive" role="alert">
            {t("exam.result.loadError", { message: error })}
          </div>
          <Button variant="outline" size="sm" onClick={() => { haptic("light"); setRetryNonce((n) => n + 1); }} className="w-fit">
            {t("common.retry")}
          </Button>
        </div>
      </div>
    );
  }

  if (!data) return <LoadingState className="min-h-[50dvh]" label={t("exam.result.loading")} />;

  const contentDir: "ltr" | "rtl" = data.exam?.language === "ar" ? "rtl" : "ltr";
  const pending = !!data.resultsPending;
  const scoreOnly = !pending && data.questions == null;
  const passed = data.passed;
  const timeSpentMin = data.attempt.timeSpentMs ? Math.round(data.attempt.timeSpentMs / 60000) : null;
  const gradingPending = !!data.gradingPending;
  const total = data.totalQuestions ?? 0;
  const correct = data.correctCount ?? 0;
  const answered = data.questions ? data.questions.filter((q) => q.chosen !== null && String(q.chosen).trim() !== "").length : total;
  const pendingCount = data.questions ? data.questions.filter((q) => q.pending).length : 0;
  const incorrect = Math.max(0, answered - correct - pendingCount);
  const tone = gradingPending ? "warning" : passed === false ? "destructive" : passed === true ? "success" : "primary";
  const verdictKey = gradingPending
    ? "exam.result.gradingPendingTitle"
    : passed === true
      ? "exam.result.passed"
      : passed === false
        ? "exam.result.failed"
        : "exam.result.score";
  const VerdictIcon = gradingPending ? Hourglass : passed === false ? RotateCcw : Trophy;

  return (
    <div className="osler-page">
      <div className="osler-page__inner space-y-4">
        <Button variant="ghost" size="sm" onClick={() => { haptic("selection"); onBack(); }} className="w-fit gap-1.5">
          <ChevronLeft className={cn("size-4", rtl && "rotate-180")} />
          {t("exam.result.back")}
        </Button>

        <PageHeader
          inline
          inlineIcon={FileBadge}
          eyebrow={t(verdictKey)}
          title={data.exam?.title ?? t("exam.result.title")}
          subtitle={`${(total === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: total }))} · ${t("qbank.session.timedMode")}${
            timeSpentMin != null ? ` · ${t("exam.result.timeSpent", { minutes: String(timeSpentMin) })}` : ""
          }`}
        />

        <Stagger slow className="space-y-6">
          <StaggerItem variant="fadeUp">
            {pending ? (
              <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-muted/20 px-6 py-10 text-center">
                <Hourglass className="size-8 text-muted-foreground" />
                <p className="text-base font-semibold">{t("exam.result.pendingTitle")}</p>
                <p className="max-w-sm text-sm text-muted-foreground">{t("exam.result.pendingBody")}</p>
                <p className="text-xs text-muted-foreground">
                  {t("exam.result.submittedAt", {
                    time: data.attempt.submittedAt ? new Date(data.attempt.submittedAt).toLocaleString(dateLocale(lang)) : "—",
                  })}
                </p>
              </div>
            ) : (
              <div className="osler-surface-hero osler-card--roomy shadow-e2">
                <div className="flex flex-col items-center text-center">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold",
                      tone === "success" && "border-success/30 bg-success-soft text-success",
                      tone === "warning" && "border-warning/30 bg-warning-soft text-warning",
                      tone === "destructive" && "border-destructive/30 bg-destructive-soft text-destructive",
                      tone === "primary" && "border-primary/30 bg-primary-soft text-primary",
                    )}
                  >
                    <VerdictIcon className="size-3.5" />
                    {t(verdictKey)}
                  </span>
                  <span
                    className={cn(
                      "mt-2 text-5xl font-bold tracking-tight tabular-nums",
                      tone === "success" && "text-success",
                      tone === "warning" && "text-warning",
                      tone === "destructive" && "text-destructive",
                    )}
                  >
                    <span ref={scoreCount.ref}>{scoreCount.display}</span>
                  </span>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t("exam.result.counts", { correct: String(correct), total: String(total) })}
                  </p>
                  <div className="mt-3 flex items-center justify-center gap-x-4 gap-y-1 text-xs text-muted-foreground flex-wrap">
                    {gradingPending && (
                      <span className="inline-flex items-center gap-1 text-warning">
                        <Hourglass className="size-3" />
                        {t("exam.result.gradingPendingNote")}
                      </span>
                    )}
                    {data.passingPercent != null && (
                      <span className="inline-flex items-center gap-1">
                        <Target className="size-3" />
                        {t("exam.result.passMark", { mark: String(data.passingPercent) })}
                      </span>
                    )}
                    {data.attempt.autoSubmitted && (
                      <span className="inline-flex items-center gap-1 text-warning">
                        <Hourglass className="size-3" />
                        {t("exam.result.autoSubmitted")}
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1">
                      <FileBadge className="size-3" />
                      {t("exam.result.attemptNumber", { n: String(data.attempt.attemptNumber) })}
                    </span>
                  </div>
                </div>

                <div className="mt-5">
                  <div
                    className="flex h-2.5 rounded-full overflow-hidden bg-muted"
                    role="img"
                    aria-label={t("qbank.home.scoreDistribution")}
                  >
                    <div className="bg-success" style={{ width: `${total ? (correct / total) * 100 : 0}%` }} />
                    <div className="bg-destructive" style={{ width: `${total ? (incorrect / total) * 100 : 0}%` }} />
                  </div>
                  <div className="mt-2 flex items-center gap-4 text-xs text-muted-foreground flex-wrap">
                    <span className="flex items-center gap-1.5">
                      <span className="size-2.5 rounded-full bg-success" /> {t("qbank.home.correct")} · {correct}
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="size-2.5 rounded-full bg-destructive" /> {t("qbank.home.incorrect")} · {incorrect}
                    </span>
                  </div>
                </div>

                <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <StatTile compact label={t("qbank.home.answeredLabel")} value={`${answered}/${total}`} icon={ListChecks} color="primary" />
                  <StatTile compact label={t("exam.result.attemptLabel")} value={`#${data.attempt.attemptNumber}`} icon={FileBadge} color="info" />
                  <StatTile compact label={t("qbank.home.totalTime")} value={timeSpentMin != null ? `${timeSpentMin}m` : "—"} icon={Clock} color="info" />
                  <StatTile
                    compact
                    label={t("exam.result.passMarkLabel")}
                    value={data.passingPercent != null ? formatPercent(lang, data.passingPercent) : "—"}
                    icon={Target}
                    color="warning"
                  />
                </div>
              </div>
            )}
          </StaggerItem>

          {!pending && !scoreOnly && (
            <StaggerItem variant="fadeUp">
              <section className="flex flex-col gap-4">
                <SectionHeading icon={BookOpen}>{t("qbank.review.title")}</SectionHeading>
                <Button
                  size="lg"
                  onClick={() => { haptic("selection"); onReview?.(examId, attemptId); }}
                  disabled={!onReview}
                >
                  <BookOpen className="size-4 rtl-flip-x" />
                  {t("exam.result.reviewQuestions")}
                </Button>
                <p className="text-xs text-muted-foreground">{t("exam.result.reviewHint")}</p>
              </section>
            </StaggerItem>
          )}

          {scoreOnly && (
            <StaggerItem variant="fadeUp">
              <div className="rounded-xl border border-border bg-muted/20 p-5 text-sm text-muted-foreground">
                {t("exam.result.scoreOnlyNote")}
              </div>
            </StaggerItem>
          )}
        </Stagger>
      </div>
    </div>
  );
}
