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
import { motion } from "framer-motion";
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
import { fetchExamAttemptResult, type ExamAttemptResult, type ExamResultQuestion } from "@/lib/osler/cloud";
import { examAssetUrl } from "@/lib/osler/exams";
import { MarkdownContent } from "@/components/osler/qbank/markdown-content";
import { LoadingState, PageHeader, SectionHeading, StatTile } from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { useCountUp } from "@/hooks/use-count-up";
import type { ContentImage } from "@/lib/osler/types";

function normalizeImages(raw: unknown): ContentImage[] {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((item) => (typeof item === "string" ? { src: item } : (item as ContentImage)))
    .filter((item) => !!item?.src);
}

export interface ExamResultViewProps {
  examId: string;
  attemptId: string;
  onBack: () => void;
}

export function ExamResultView({ examId, attemptId, onBack }: ExamResultViewProps) {
  const { t, rtl } = useI18n();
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

  // One outcome haptic on the reveal moment, fired once per attempt —
  // matches the verdict the student is reading. Safe before the early
  // returns: pending stays false while data is null, so nothing fires.
  const celebratedRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (celebratedRef.current === attemptId) return;
    celebratedRef.current = attemptId;
    if (data && !data.resultsPending) {
      haptic(data.gradingPending ? "warning" : data.passed === false ? "error" : "success");
    }
  }, [attemptId, data]);

  // Count-up animation for the hero score (reduced-motion safe).
  const scoreCount = useCountUp(data ? Math.round(((data.correctCount ?? 0) / Math.max(1, data.totalQuestions ?? 0)) * 100) : 0, { suffix: "%" });

  if (error) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <Button variant="ghost" size="sm" onClick={onBack} className="w-fit gap-1.5">
            <ChevronLeft className={cn("size-4", rtl && "rotate-180")} />
            {t("exam.result.back")}
          </Button>
          <div className="rounded-xl border border-destructive/30 bg-destructive-soft p-4 text-sm text-destructive">
            {t("exam.result.loadError", { message: error })}
          </div>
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
  const incorrect = Math.max(0, total - correct);
  const pct = total > 0 ? Math.round((correct / total) * 100) : 0;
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
          subtitle={`${t("qbank.home.questions", { n: total })} · ${t("qbank.session.timedMode")}${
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
                    time: data.attempt.submittedAt ? new Date(data.attempt.submittedAt).toLocaleString() : "—",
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
                    {scoreCount.display}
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
                  <StatTile compact label={t("qbank.home.answeredLabel")} value={`${total}/${total}`} icon={ListChecks} color="primary" />
                  <StatTile compact label={t("exam.result.attemptLabel")} value={`#${data.attempt.attemptNumber}`} icon={FileBadge} color="info" />
                  <StatTile compact label={t("qbank.home.totalTime")} value={timeSpentMin != null ? `${timeSpentMin}m` : "—"} icon={Clock} color="info" />
                  <StatTile
                    compact
                    label={t("exam.result.passMarkLabel")}
                    value={data.passingPercent != null ? `${data.passingPercent}%` : "—"}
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
  ) : chosen == null ? (
    // A question nobody answered was never wrong — it was skipped. It gets
    // the neutral "owed" tone, so the destructive red stays the exclusive
    // signal for an answer that was given and marked wrong.
    <span className="inline-flex items-center gap-1 font-semibold text-info">
      <CircleDashed className="size-3.5" />
      {t("exam.result.skipped")}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 font-semibold text-destructive">
      <XCircle className="size-3.5" />
      {t("exam.result.wrong")}
    </span>
  );

  return (
    <motion.article
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index * 0.02, 0.3) }}
      // The card itself stays neutral — a full red/green wash per question
      // turned the review into a wall of colour. The verdict badge, the
      // answer rows and the model-answer block carry the outcome instead.
      className="rounded-xl border border-border bg-card p-4"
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
          {t("qbank.session.question", { n: String(index + 1), total: String(total) })}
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
            <div className="rounded-lg border border-primary/30 bg-primary-soft p-3">
              <div className="mb-1 text-xs font-semibold text-primary">{t("exam.result.teacherFeedback")}</div>
              <div dir={contentDir} className="whitespace-pre-wrap text-sm leading-relaxed">{q.feedback}</div>
            </div>
          )}
          {/* Model answer + rubric — the key is public after release */}
          {q.modelAnswer && (
            <div className="rounded-lg border border-success/30 bg-success-soft p-3">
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
                    ? "border-success/50 bg-success-soft"
                    : isChosen
                      ? "border-destructive/50 bg-destructive-soft"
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
