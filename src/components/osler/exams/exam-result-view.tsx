"use client";

/**
 * ExamResultView — the released verdict for one attempt.
 *
 * Three shapes, decided by the server:
 *  - pending    (admin has not released yet) → "awaiting results" state;
 *  - score_only (showAnswers)                 → score + counts, no questions;
 *  - full                                      → score + per-question review
 *    (chosen vs. correct, explanation, images) rendered like the QBank
 *    review, with the correct answer highlighted.
 */

import * as React from "react";
import { motion } from "framer-motion";
import {
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  Clock,
  FileBadge,
  FileText,
  Hourglass,
  Layers,
  RotateCcw,
  Target,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { useLightbox } from "@/components/osler/lightbox-provider";
import { haptic } from "@/lib/osler/native";
import { LANGUAGES, type UiLang } from "@/lib/osler/i18n/languages";
import { fetchExamAttemptResult, type ExamAttemptResult, type ExamResultQuestion } from "@/lib/osler/cloud";
import { examAssetUrl } from "@/lib/osler/exams";
import { MarkdownContent } from "@/components/osler/qbank/markdown-content";
import { LoadingState } from "@/components/osler/ui-primitives";
import type { ContentImage } from "@/lib/osler/types";

function normalizeImages(raw: unknown): ContentImage[] {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((item) => (typeof item === "string" ? { src: item } : (item as ContentImage)))
    .filter((item) => !!item?.src);
}

function ScoreRing({ percent, passed }: { percent: number; passed: boolean | null }) {
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  const filled = Math.max(0, Math.min(100, percent)) / 100;
  const colorClass = passed === false ? "text-destructive" : passed === true ? "text-success" : "text-primary";
  return (
    <div className="relative size-[132px] shrink-0">
      <svg viewBox="0 0 132 132" className="size-full -rotate-90">
        <circle cx="66" cy="66" r={radius} fill="none" strokeWidth="10" className="stroke-muted" />
        <motion.circle
          cx="66"
          cy="66"
          r={radius}
          fill="none"
          strokeWidth="10"
          strokeLinecap="round"
          className={cn("transition-colors", passed === false ? "stroke-destructive" : "stroke-primary")}
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: circumference * (1 - filled) }}
          transition={{ duration: 0.7, ease: "easeOut" }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className={cn("text-3xl font-bold tabular-nums", colorClass)}>{Math.round(percent * 10) / 10}%</span>
        <span className="text-[11px] text-muted-foreground">
          <Clock className="me-1 inline size-3" />
          {/* time spent filled by the parent via children */}
        </span>
      </div>
    </div>
  );
}

export interface ExamResultViewProps {
  examId: string;
  attemptId: string;
  onBack: () => void;
}

export function ExamResultView({ examId, attemptId, onBack }: ExamResultViewProps) {
  const { t, rtl } = useI18n();
  const { openLightbox } = useLightbox();
  const [data, setData] = React.useState<ExamAttemptResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await fetchExamAttemptResult(examId, attemptId);
        if (!cancelled) setData(result);
      } catch (e: unknown) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [examId, attemptId]);

  if (error) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 pt-6 safe-pb" dir={rtl ? "rtl" : "ltr"}>
        <Button variant="ghost" size="sm" onClick={onBack} className="w-fit gap-1.5">
          <ChevronLeft className="size-4" />
          {t("exam.result.back")}
        </Button>
        <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
          {t("exam.result.loadError", { message: error })}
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

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 pt-4 safe-pb" dir={rtl ? "rtl" : "ltr"}>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => { haptic("selection"); onBack(); }} className="gap-1.5">
          <ChevronLeft className="size-4" />
          {t("exam.result.back")}
        </Button>
        <div className="min-w-0 flex-1 truncate text-sm font-semibold">{t("exam.result.title")}</div>
      </div>

      {pending ? (
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          className="flex flex-col items-center gap-3 rounded-xl border border-border bg-muted/20 px-6 py-10 text-center"
        >
          <Hourglass className="size-8 text-muted-foreground" />
          <p className="text-base font-semibold">{t("exam.result.pendingTitle")}</p>
          <p className="max-w-sm text-sm text-muted-foreground">{t("exam.result.pendingBody")}</p>
          <p className="text-xs text-muted-foreground">
            {t("exam.result.submittedAt", {
              time: data.attempt.submittedAt ? new Date(data.attempt.submittedAt).toLocaleString() : "—",
            })}
          </p>
        </motion.div>
      ) : (
        <>
          {/* ── Score header ── */}
          <motion.section
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-wrap items-center gap-5 rounded-xl border border-border bg-muted/20 p-5"
          >
            <ScoreRing percent={data.scorePercent ?? 0} passed={gradingPending ? null : passed ?? null} />
            <div className="min-w-0 flex-1">
              <div className="text-lg font-bold">
                {gradingPending
                  ? t("exam.result.gradingPendingTitle")
                  : passed === true && t("exam.result.passed")}
                {passed === false && !gradingPending && <span className="text-destructive">{t("exam.result.failed")}</span>}
                {passed == null && !gradingPending && t("exam.result.score")}
              </div>
              <div className="mt-1 text-sm text-muted-foreground">
                {t("exam.result.counts", {
                  correct: String(data.correctCount ?? 0),
                  total: String(data.totalQuestions ?? 0),
                })}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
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
                {timeSpentMin != null && (
                  <span className="inline-flex items-center gap-1">
                    <Clock className="size-3" />
                    {t("exam.result.timeSpent", { minutes: String(timeSpentMin) })}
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
          </motion.section>

          {scoreOnly ? (
            <div className="rounded-xl border border-border bg-muted/20 p-5 text-sm text-muted-foreground">
              {t("exam.result.scoreOnlyNote")}
            </div>
          ) : (
            /* ── Per-question review ── */
            <section className="flex flex-col gap-4">
              {(data.questions ?? []).map((q, i) => (
                <ResultQuestionCard
                  key={q.id}
                  q={q}
                  index={i}
                  total={(data.questions ?? []).length}
                  contentDir={contentDir}
                  assetBase={data.assetBase}
                  assetTicket={data.assetTicket}
                />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}

/* ── One review card, branched by item type ───────────────────────────── */

function ResultQuestionCard({
  q,
  index,
  total,
  contentDir,
  assetBase,
  assetTicket,
}: {
  q: ExamResultQuestion;
  index: number;
  total: number;
  contentDir: "ltr" | "rtl";
  assetBase?: string;
  assetTicket?: string;
}) {
  const { t } = useI18n();
  const { openLightbox } = useLightbox();
  const letters = LANGUAGES[(contentDir === "rtl" ? "ar" : "en") as UiLang]?.optionLetters ?? LANGUAGES.en.optionLetters;
  const isWritten = q.type === "written";
  const chosen = q.chosen;
  const asset = (src: string) =>
    assetBase && assetTicket ? examAssetUrl(src, { assetBase, assetTicket }) : src;

  const verdictBadge = isWritten ? (
    q.pending ? (
      <span className="inline-flex items-center gap-1 font-semibold text-warning">
        <Hourglass className="size-3.5" />
        {t("exam.result.gradingPendingShort")}
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 font-semibold text-foreground">
        <FileText className="size-3.5" />
        {t("exam.result.writtenScore", { score: String(Math.round((q.score ?? 0) * 100)) })}
      </span>
    )
  ) : q.correct ? (
    <span className="inline-flex items-center gap-1 font-semibold text-success">
      <CheckCircle2 className="size-3.5" />
      {t("exam.result.correct")}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 font-semibold text-destructive">
      <XCircle className="size-3.5" />
      {chosen == null ? t("exam.result.skipped") : t("exam.result.wrong")}
    </span>
  );

  return (
    <motion.article
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index * 0.02, 0.3) }}
      className={cn(
        "rounded-xl border p-4",
        isWritten
          ? "border-border bg-muted/10"
          : q.correct
            ? "border-success/30 bg-success/5"
            : "border-destructive/30 bg-destructive/5",
      )}
      dir={contentDir}
    >
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        {verdictBadge}
        <span className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-muted-foreground">
          {q.type === "mcq" && <CheckCircle2 className="size-3" />}
          {q.type === "emq" && <Layers className="size-3" />}
          {q.type === "passage" && <BookOpen className="size-3" />}
          {q.type === "written" && <FileText className="size-3" />}
          {t(`exam.runner.type.${q.type}`)}
        </span>
        <span className="text-muted-foreground">
          {t("exam.runner.questionOf", { n: String(index + 1), total: String(total) })}
        </span>
        {q.type === "emq" && q.emq?.theme && <span className="text-muted-foreground">· {q.emq.theme}</span>}
      </div>

      {q.type === "passage" && q.passage && (
        <details className="mb-3 rounded-lg border border-border bg-muted/20">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-semibold text-muted-foreground">
            <BookOpen className="size-3.5 shrink-0" />
            {t("exam.runner.passageLabel")}
          </summary>
          <div className="max-h-[40dvh] overflow-y-auto border-t border-border px-3 py-2.5">
            <MarkdownContent
              markdown={q.passage.content}
              category="exam"
              packPath=""
              highlights={[]}
              target={`exam-result-passage-${q.id}`}
              dir={contentDir}
              lang={contentDir === "rtl" ? "ar" : "en"}
              className="text-sm leading-relaxed text-muted-foreground"
            />
          </div>
        </details>
      )}

      {normalizeImages(q.images).map((img, j) => (
        <img
          key={`${q.id}-img-${j}`}
          src={asset(img.src)}
          alt={img.alt ?? ""}
          loading="lazy"
          onClick={(e) => {
            e.stopPropagation();
            openLightbox(asset(img.src), img.alt ?? "");
          }}
          className="mb-3 max-h-72 w-auto max-w-full cursor-zoom-in rounded-lg border border-border"
        />
      ))}

      <MarkdownContent
        markdown={q.question || ""}
        category="exam"
        packPath=""
        highlights={[]}
        target={`exam-result-q-${q.id}`}
        dir={contentDir}
        lang={contentDir === "rtl" ? "ar" : "en"}
        className="text-sm leading-relaxed"
      />

      {isWritten ? (
        <div className="mt-3 flex flex-col gap-3">
          {/* The student's own answer */}
          <div className="rounded-lg border border-border bg-muted/20 p-3">
            <div className="mb-1 text-xs font-semibold text-muted-foreground">{t("exam.result.yourAnswer")}</div>
            <div dir={contentDir} className="whitespace-pre-wrap text-sm leading-relaxed">
              {typeof chosen === "string" && chosen.trim() ? chosen : t("exam.result.skipped")}
            </div>
          </div>
          {/* Teacher feedback + awarded points */}
          {q.feedback && (
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
              <div className="mb-1 text-xs font-semibold text-primary">{t("exam.result.teacherFeedback")}</div>
              <div dir={contentDir} className="whitespace-pre-wrap text-sm leading-relaxed">{q.feedback}</div>
            </div>
          )}
          {/* Model answer + rubric — the key is public after release */}
          {q.modelAnswer && (
            <div className="rounded-lg border border-success/30 bg-success/5 p-3">
              <div className="mb-1 text-xs font-semibold text-success">{t("exam.result.modelAnswer")}</div>
              <MarkdownContent
                markdown={q.modelAnswer}
                category="exam"
                packPath=""
                highlights={[]}
                target={`exam-result-model-${q.id}`}
                dir={contentDir}
                lang={contentDir === "rtl" ? "ar" : "en"}
                className="text-sm leading-relaxed"
              />
            </div>
          )}
          {q.rubric && q.rubric.length > 0 && (
            <div className="rounded-lg border border-border bg-muted/20 p-3">
              <div className="mb-1 text-xs font-semibold text-muted-foreground">{t("exam.result.rubric")}</div>
              <ul className="ms-4 list-disc text-sm leading-relaxed text-muted-foreground">
                {q.rubric.map((r, ri) => (
                  <li key={`${q.id}-rubric-${ri}`}>{r}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-1.5">
          {(q.options ?? []).map((opt, oi) => {
            const isAnswer = oi === q.answer;
            const isChosen = chosen === oi;
            return (
              <div
                key={`${q.id}-opt-${oi}`}
                className={cn(
                  "flex items-start gap-2.5 rounded-lg border px-3 py-2 text-sm",
                  isAnswer
                    ? "border-success/50 bg-success/10"
                    : isChosen
                      ? "border-destructive/50 bg-destructive/10"
                      : "border-border bg-muted/20",
                )}
              >
                <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-bold", isAnswer ? "border-success bg-success text-success-foreground" : isChosen ? "border-destructive bg-destructive text-destructive-foreground" : "border-border text-muted-foreground")}>
                  {letters[oi] ?? String.fromCharCode(65 + oi)}
                </span>
                <span className="flex-1 pt-0.5">{opt}</span>
                {isAnswer && <span className="shrink-0 pt-1 text-[11px] font-semibold text-success">{t("exam.result.answerLabel")}</span>}
                {isChosen && !isAnswer && <span className="shrink-0 pt-1 text-[11px] font-semibold text-destructive">{t("exam.result.yourChoice")}</span>}
              </div>
            );
          })}
        </div>
      )}

      {q.explanation && (
        <div className="mt-3 rounded-lg border border-border bg-muted/30 p-3">
          <div className="mb-1 text-xs font-semibold text-muted-foreground">{t("exam.result.explanation")}</div>
          <MarkdownContent
            markdown={q.explanation}
            category="exam"
            packPath=""
            highlights={[]}
            target={`exam-result-exp-${q.id}`}
            dir={contentDir}
            lang={contentDir === "rtl" ? "ar" : "en"}
            className="text-sm leading-relaxed text-muted-foreground"
          />
        </div>
      )}
    </motion.article>
  );
}
