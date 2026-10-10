"use client";

import * as React from "react";
import { motion } from "framer-motion";
import { BarChart3, BookOpen, Check, ChevronRight, FileText, Flag, Home, Layers, ListChecks, RotateCcw, Target, Timer, Trophy } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { useCountUp } from "@/hooks/use-count-up";
import type { ContentTreeNode } from "@/lib/osler/types";
import { storage, sessions } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { generateResultsPdf, downloadPdf } from "@/lib/osler/pdf";
import { type PdfExportOptions } from "@/components/osler/pdf-export-dialog";
import { PdfExportDialog } from "@/components/osler/lazy-tools";
import { PageHeader, SectionHeading, SegmentedControl, StatTile } from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { SparkTrend } from "@/components/osler/analytics-spark";
import { choiceLetter, SessionData, formatTime, formatMs, sessionDurationSec } from "./shared";
import {
  difficultyInsights,
  questionIsCorrect,
  scoreHistory,
  topicInsights,
  type InsightBucket,
} from "./results-analytics";

/** Difficulty bucket → i18n label key. */
const DIFFICULTY_LABEL_KEY = {
  easy: "qbank.results.diffEasy",
  medium: "qbank.results.diffMedium",
  hard: "qbank.results.diffHard",
} as const;

/** One merged accuracy × pacing row in the performance card. Each question is
 *  a dot: color carries the outcome, diameter carries the time spent — so a
 *  1-question topic reads as one dot with its stats, not a misleading 100%
 *  bar. Dots deep-link into read-only review at that question. */
function InsightRow({
  label,
  bucket,
  maxMs,
  sessionAvgMs,
  onSelect,
}: {
  label: string;
  bucket: InsightBucket;
  /** Session-wide max time — shared so dot sizes compare across rows. */
  maxMs: number;
  /** Session-wide mean time, null when nothing was timed. */
  sessionAvgMs: number | null;
  onSelect: (index: number) => void;
}) {
  const { t } = useI18n();
  const pct = bucket.answered > 0 ? Math.round((bucket.correct / bucket.answered) * 100) : 0;
  const deltaMs =
    bucket.avgMs != null && sessionAvgMs != null ? bucket.avgMs - sessionAvgMs : null;
  const showDelta = deltaMs != null && Math.abs(deltaMs) >= 1000;
  return (
    <div>
      <div className="flex items-center justify-between gap-2 text-xs mb-1.5">
        <span className="font-medium truncate">{label}</span>
        <span className="text-muted-foreground tabular-nums shrink-0">
          {bucket.correct}/{bucket.answered} · {pct}%
        </span>
      </div>
      <div
        className="flex flex-wrap gap-1.5"
        role="img"
        aria-label={`${label}: ${bucket.correct}/${bucket.answered}`}
      >
        {bucket.items.map((p) => {
          const size = p.ms != null && maxMs > 0 ? 6 + Math.round((p.ms / maxMs) * 8) : 8;
          const result = !p.revealed
            ? t("qbank.home.unanswered")
            : p.correct
              ? t("qbank.home.correct")
              : t("qbank.home.incorrect");
          return (
            <button
              key={p.index}
              type="button"
              onClick={() => {
                haptic("light");
                onSelect(p.index);
              }}
              title={`Q${p.index + 1} · ${result}${p.ms != null ? ` · ${formatMs(p.ms)}` : ""}`}
              aria-label={t("qbank.results.dotAria", {
                n: p.index + 1,
                result,
                t: p.ms != null ? formatMs(p.ms) : t("qbank.results.noTiming"),
              })}
              style={{ width: size, height: size }}
              className={cn(
                "rounded-full shrink-0 transition-transform hover:scale-125 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                !p.revealed
                  ? "bg-muted-foreground/30"
                  : p.correct
                    ? "bg-success"
                    : "bg-destructive",
              )}
            />
          );
        })}
      </div>
      <p className="mt-1.5 text-[11px] tabular-nums text-muted-foreground">
        {bucket.avgMs != null ? (
          <>
            {t("qbank.results.bucketAvg", { t: formatMs(bucket.avgMs) })}
            {showDelta && (
              <span
                className={cn(
                  "ms-1.5 font-medium",
                  deltaMs > 0 ? "text-warning" : "text-success",
                )}
              >
                {t("qbank.results.vsAvg", {
                  delta: `${deltaMs > 0 ? "+" : "−"}${formatMs(Math.abs(deltaMs))}`,
                })}
              </span>
            )}
          </>
        ) : (
          t("qbank.results.noTiming")
        )}
      </p>
    </div>
  );
}

type ReviewFilter = "all" | "missed" | "flagged";

export function ResultsView({
  session,
  item,
  onGoHome,
  onRestart,
  onReview,
  onNextBlock,
}: {
  session: SessionData;
  item: ContentTreeNode;
  onGoHome: () => void;
  onRestart: () => void;
  onReview: (index?: number) => void;
  onNextBlock?: () => void;
}) {
  const { t } = useI18n();
  const [pdfDialogOpen, setPdfDialogOpen] = React.useState(false);
  const [filter, setFilter] = React.useState<ReviewFilter>("all");

  // Saved-sessions feed — reactive so the score-history trend stays current.
  // The just-finished session was persisted by endSession before this view
  // mounted, so it is always the newest point of the trend.
  const [savedTick, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => {
    const unsub = sessions.subscribe(force);
    const unsubHydrated = storage.onHydrated(force);
    return () => {
      unsub();
      unsubHydrated();
    };
  }, []);

  const total = session.questions.length;
  // One pass: the four separate filter/count walks below used to traverse the
  // session once each. Conditions preserved verbatim — correctCount
  // deliberately has no q.correct >= 0 guard (a revealed non-MCQ whose stored
  // answer equals its correct marker counts), matching the old filters.
  let answeredCount = 0;
  let correctCount = 0;
  let nonMcqCorrect = 0;
  session.questions.forEach((q, i) => {
    if (session.answers[i] !== undefined) answeredCount++;
    if (!session.revealed[i]) return;
    if (session.answers[i] === q.correct) correctCount++;
    if (q.correct >= 0) return;
    if (session.engine === "flashcard" && !q.rubric?.length) {
      if (session.ratings[q.id] === "easy") nonMcqCorrect++;
      return;
    }
    // Per-question: if the question has a rubric, use rubric-based scoring
    // (handles mixed sessions where written questions coexist with other types).
    if (q.rubric && q.rubric.length > 0) {
      const rubric = session.rubricState[q.id] ?? [];
      if (rubric.filter(Boolean).length / q.rubric.length >= 0.6) nonMcqCorrect++;
    }
  });
  const totalCorrect = correctCount + nonMcqCorrect;
  const incorrectCount = answeredCount - correctCount;
  const flaggedCount = Object.values(session.flagged).filter(Boolean).length;
  const pct = total ? Math.round((totalCorrect / total) * 100) : 0;
  const totalTimeSec = sessionDurationSec(session);
  const avgTimeSec = answeredCount ? Math.round(totalTimeSec / answeredCount) : 0;
  const percentile = Math.min(99, Math.max(1, Math.round(pct * 0.9 + 5)));
  const tone = pct >= 70 ? "success" : pct >= 50 ? "warning" : "destructive";
  const verdictKey =
    pct >= 85
      ? "qbank.results.verdictExcellent"
      : pct >= 70
        ? "qbank.results.verdictPassed"
        : pct >= 50
          ? "qbank.results.verdictProgress"
          : "qbank.results.verdictReview";
  const VerdictIcon = pct >= 70 ? Trophy : pct >= 50 ? Target : RotateCcw;

  // Count-up animation for the hero score (reduced-motion safe).
  const scoreCount = useCountUp(pct, { suffix: "%" });

  // Apple §13 multimodal feedback: one outcome haptic on the reveal moment,
  // fired once per finished session — success / warning / error matches the
  // verdict the user is reading.
  const celebratedRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (celebratedRef.current === session.sessionId) return;
    celebratedRef.current = session.sessionId;
    haptic(pct >= 70 ? "success" : pct >= 50 ? "warning" : "error");
  }, [session.sessionId, pct]);

  // Session analytics — per-topic / per-difficulty accuracy with the
  // per-question times behind each bucket, plus the score history of this
  // content across saved sessions.
  const { history, difficulty, topics } = React.useMemo(
    () => ({
      history: scoreHistory(session, sessions.list()),
      difficulty: difficultyInsights(session),
      topics: topicInsights(session),
    }),
    [session, savedTick],
  );
  // Session-wide pacing scale — shared by every dot-map row so dot sizes
  // compare across topics, and the source of the header avg/slowest line.
  const timedEntries = React.useMemo(
    () =>
      session.questions
        .map((q, i) => ({ index: i, ms: session.questionTimes?.[q.id] ?? null }))
        .filter((e): e is { index: number; ms: number } => e.ms != null),
    [session],
  );
  const maxPacingMs = timedEntries.length > 0 ? Math.max(...timedEntries.map((e) => e.ms)) : 0;
  const sessionAvgMs =
    timedEntries.length > 0
      ? Math.round(timedEntries.reduce((a, b) => a + b.ms, 0) / timedEntries.length)
      : null;
  const slowest =
    timedEntries.length >= 2
      ? timedEntries.reduce((a, b) => (b.ms > a.ms ? b : a))
      : null;
  const vsPrev =
    history.previous != null && history.scores.length > 1
      ? history.scores[history.scores.length - 1] - history.previous
      : null;

  // Review list — filter keeps long sessions scannable (missed-only review
  // is the common path after a test). Indices are preserved so a tap
  // deep-links straight into read-only review at that question.
  const missedCount = session.questions.filter(
    (q, i) => session.revealed[i] && !questionIsCorrect(session, q, i),
  ).length;
  const visibleQuestions = React.useMemo(
    () =>
      session.questions
        .map((q, i) => ({ q, i }))
        .filter(({ q, i }) => {
          if (filter === "missed") return session.revealed[i] && !questionIsCorrect(session, q, i);
          if (filter === "flagged") return !!session.flagged[i];
          return true;
        }),
    [session, filter],
  );
  const correctShare = total ? (totalCorrect / total) * 100 : 0;
  const incorrectShare = total ? (incorrectCount / total) * 100 : 0;

  const handleExportPdf = async (opts: PdfExportOptions) => {
    try {
      const questions = session.questions.map((q) => ({
        stem: q.stem,
        choices: q.choices,
        correct: q.correct,
        explanation: q.explanation,
        modelAnswer: q.modelAnswer,
        isWritten: q.correct < 0,
        difficulty: q.difficulty,
        tags: q.tags,
        rubric: q.rubric,
      }));

      const doc = await generateResultsPdf({
        packTitle: item.title,
        mode: session.mode,
        score: {
          pct,
          correct: totalCorrect,
          total,
          answered: answeredCount,
          incorrect: incorrectCount,
          flagged: flaggedCount,
          percentile,
          totalTime: formatTime(totalTimeSec),
          avgTime: formatTime(avgTimeSec),
        },
        questions,
        userAnswers: session.answers,
        revealed: session.revealed,
        flagged: session.flagged,
        opts,
      });
      downloadPdf(doc, `${item.title} - ${t("pdf.tpl.results")}`);
      toast({ title: t("pdf.pdfReady"), description: t("pdf.pdfReadyDesc") });
    } catch (err) {
      console.error("[osler/pdf] results export failed:", err);
      toast({ title: t("pdf.exportFailed"), description: String(err), variant: "destructive" });
    }
  };

  return (
    // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0`, not the `h-full` that
    // `.osler-page` carries — this root mounts directly under the
    // `overflow: visible` `.osler-vt-content` in QBank's results mode, so a
    // percentage height is INDEFINITE for CSS Flexbox 9.9.4 and collapses to 0
    // on Safari <= 17.x.
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner space-y-4">
        <PageHeader
          inline
          inlineIcon={Trophy}
          eyebrow={t(verdictKey)}
          title={t("qbank.home.testResults")}
          subtitle={`${item.title} · ${t("qbank.home.questions", { n: total })} · ${
            session.mode === "timed" ? t("qbank.session.timedMode") : t("qbank.session.tutorMode")
          } · ${formatTime(totalTimeSec)}`}
        />

        <Stagger slow className="space-y-6">
          <StaggerItem variant="fadeUp">
            <div className="osler-surface-hero osler-card--roomy shadow-e2">
              <div className="flex flex-col items-center text-center">
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold",
                    tone === "success" && "border-success/30 bg-success-soft text-success",
                    tone === "warning" && "border-warning/30 bg-warning-soft text-warning",
                    tone === "destructive" && "border-destructive/30 bg-destructive-soft text-destructive",
                  )}
                >
                  <VerdictIcon className="size-3.5" />
                  {t(verdictKey)}
                </span>
                <span
                  ref={scoreCount.ref as React.RefObject<HTMLSpanElement>}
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
                  {t("qbank.home.correctOf", { correct: totalCorrect, total })}
                </p>
                {history.scores.length >= 2 && (
                  <div className="mt-3 flex items-center justify-center gap-2.5 flex-wrap">
                    <SparkTrend data={history.scores} tone="auto" />
                    {vsPrev !== null && (
                      <span
                        className={cn(
                          "text-xs font-medium tabular-nums",
                          vsPrev >= 0 ? "text-success" : "text-destructive",
                        )}
                      >
                        {t("qbank.results.vsPrevious", {
                          delta: `${vsPrev >= 0 ? "+" : "−"}${Math.abs(vsPrev)}%`,
                        })}
                      </span>
                    )}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t("qbank.home.scoredHigher", { n: percentile })}
                    </span>
                  </div>
                )}
              </div>

              <div className="mt-5">
                <div
                  className="flex h-2.5 rounded-full overflow-hidden bg-muted"
                  role="img"
                  aria-label={t("qbank.home.scoreDistribution")}
                >
                  <div className="bg-success" style={{ width: `${correctShare}%` }} />
                  <div className="bg-destructive" style={{ width: `${incorrectShare}%` }} />
                </div>
                <div className="mt-2 flex items-center gap-4 text-xs text-muted-foreground flex-wrap">
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-full bg-success" /> {t("qbank.home.correct")} · {totalCorrect}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-full bg-destructive" /> {t("qbank.home.incorrect")} · {incorrectCount}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-full bg-muted-foreground/30" /> {t("qbank.home.unanswered")} · {total - answeredCount}
                  </span>
                </div>
              </div>

              <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3">
                <StatTile compact label={t("qbank.home.answeredLabel")} value={`${answeredCount}/${total}`} icon={ListChecks} color="primary" />
                <StatTile compact label={t("qbank.home.flaggedLabel")} value={`${flaggedCount}`} icon={Flag} color="warning" />
                <StatTile compact label={t("qbank.home.totalTime")} value={formatTime(totalTimeSec)} icon={Timer} color="info" />
                <StatTile compact label={t("qbank.home.avgPerQuestion")} value={formatTime(avgTimeSec)} icon={Timer} color="info" />
              </div>
            </div>
          </StaggerItem>

          <StaggerItem variant="fadeUp">
            <div className="osler-card--default">
              <SectionHeading className="mb-3">{t("qbank.results.nextSteps")}</SectionHeading>
              <div className="flex flex-col gap-2">
                <Button size="lg" onClick={() => onReview()} className="w-full">
                  <BookOpen className="size-4 me-1.5" /> {t("qbank.review.title")}
                </Button>
                {session.autoBlocks && onNextBlock && (
                  session.autoBlocks.index + 1 < session.autoBlocks.chapterIds.length ? (
                    <Button size="lg" variant="outline" onClick={onNextBlock} className="w-full border-primary/40 text-primary-bright">
                      <Layers className="size-4 me-1.5" />{" "}
                      {t("qbank.results.nextBlock", {
                        title: session.autoBlocks.titles[session.autoBlocks.index + 1] ?? "",
                        done: session.autoBlocks.index + 1,
                        total: session.autoBlocks.chapterIds.length,
                      })}
                    </Button>
                  ) : (
                    <p className="text-center text-xs text-success">{t("qbank.results.autoBlocksDone")}</p>
                  )
                )}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <Button variant="outline" onClick={onRestart}>
                    <RotateCcw className="size-4 me-1.5" /> {t("qbank.home.restart")}
                  </Button>
                  <Button variant="outline" onClick={() => setPdfDialogOpen(true)}>
                    <FileText className="size-4 me-1.5" /> {t("pdf.exportResults")}
                  </Button>
                  <Button variant="outline" onClick={onGoHome}>
                    <Home className="size-4 me-1.5" /> {t("qbank.home.backToQBank")}
                  </Button>
                </div>
              </div>
            </div>
          </StaggerItem>

          {(difficulty.some((b) => b.answered > 0) || topics.length > 0) && (
            <StaggerItem variant="fadeUp">
              <div className="osler-card--default">
                <SectionHeading
                  icon={BarChart3}
                  className="mb-1"
                  actions={
                    sessionAvgMs != null ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t("qbank.results.bucketAvg", { t: formatMs(sessionAvgMs) })}
                        {slowest ? ` · ${t("qbank.results.slowest")} Q${slowest.index + 1} · ${formatMs(slowest.ms)}` : ""}
                      </span>
                    ) : undefined
                  }
                >
                  {t("qbank.results.performance")}
                </SectionHeading>
                <p className="text-[11px] text-muted-foreground mb-4">
                  {t("qbank.results.sizeLegend")}
                </p>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {topics.length > 0 && (
                    <div>
                      <h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-3">
                        {t("qbank.results.byTopic")}
                      </h4>
                      <div className="space-y-4">
                        {topics.map((b) => (
                          <InsightRow
                            key={b.key}
                            label={b.label}
                            bucket={b}
                            maxMs={maxPacingMs}
                            sessionAvgMs={sessionAvgMs}
                            onSelect={(i) => onReview(i)}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                  {difficulty.length > 0 && (
                    <div>
                      <h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-3">
                        {t("qbank.results.byDifficulty")}
                      </h4>
                      <div className="space-y-4">
                        {difficulty.map((b) => (
                          <InsightRow
                            key={b.key}
                            label={t(DIFFICULTY_LABEL_KEY[b.key as keyof typeof DIFFICULTY_LABEL_KEY])}
                            bucket={b}
                            maxMs={maxPacingMs}
                            sessionAvgMs={sessionAvgMs}
                            onSelect={(i) => onReview(i)}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                <div className="mt-4 flex items-center gap-4 text-xs text-muted-foreground flex-wrap border-t border-border pt-3">
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-full bg-success" /> {t("qbank.home.correct")}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-full bg-destructive" /> {t("qbank.home.incorrect")}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-full bg-muted-foreground/30" /> {t("qbank.home.unanswered")}
                  </span>
                </div>
              </div>
            </StaggerItem>
          )}

          <StaggerItem variant="fadeUp">
            <div className="osler-card--default">
              <SectionHeading icon={ListChecks} className="mb-3">
                {t("qbank.home.questionReview")}
              </SectionHeading>
              <SegmentedControl<ReviewFilter>
                label={t("qbank.home.questionReview")}
                value={filter}
                onChange={(v) => {
                  haptic("selection");
                  setFilter(v);
                }}
                fullWidth
                className="mb-3"
                options={[
                  { value: "all", label: `${t("qbank.results.filterAll")} · ${total}` },
                  { value: "missed", label: `${t("qbank.results.filterMissed")} · ${missedCount}` },
                  { value: "flagged", label: `${t("qbank.results.filterFlagged")} · ${flaggedCount}` },
                ]}
              />
              {visibleQuestions.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {t("qbank.results.filterEmpty")}
                </p>
              ) : (
                <div className="space-y-1.5">
                  {visibleQuestions.map(({ q, i }) => {
                    const ans = session.answers[i];
                    const submittedQ = session.revealed[i];
                    const isMCQ = q.correct >= 0;
                    const isCorrect = questionIsCorrect(session, q, i);
                    const resultLabel = !submittedQ
                      ? t("qbank.home.unanswered")
                      : isCorrect
                        ? t("qbank.home.correct")
                        : t("qbank.home.incorrect");
                    return (
                      <motion.button
                        key={q.id}
                        type="button"
                        whileTap={{ scale: 0.99 }}
                        transition={MOTION_TRANSITION.fast}
                        onClick={() => onReview(i)}
                        aria-label={t("qbank.results.questionAria", { n: i + 1, result: resultLabel })}
                        className="flex w-full items-center gap-3 px-3 py-2 rounded-xl border border-border bg-card justify-between text-start hover:border-primary/40 hover:shadow-e1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors"
                      >
                        <span className="flex items-center gap-3 flex-1 min-w-0">
                          <span
                            className={cn(
                              "w-7 h-7 rounded-full flex items-center justify-center text-xs font-semibold shrink-0",
                              isCorrect
                                ? "bg-success/15 text-success"
                                : submittedQ
                                  ? "bg-destructive/15 text-destructive"
                                  : "bg-muted text-muted-foreground",
                            )}
                          >
                            {submittedQ ? (isCorrect ? <Check className="size-3.5" /> : <span>{i + 1}</span>) : i + 1}
                          </span>
                          <span className="text-xs line-clamp-2 flex-1">{q.stem}</span>
                        </span>
                        <span className="flex items-center gap-2 shrink-0 ms-2">
                          {isMCQ && submittedQ && (
                            <span className="text-[11px] font-medium">
                              {isCorrect ? (
                                <span className="text-success">
                                  {t("qbank.explanation.correctAnswer", { letter: choiceLetter(q.correct, item.lang) })}
                                </span>
                              ) : (
                                <span className="flex flex-col sm:flex-row gap-1 sm:gap-2">
                                  <span className="text-destructive">
                                    {t("qbank.explanation.yourAnswer", { letter: ans !== undefined ? choiceLetter(ans, item.lang) : "—" })}
                                  </span>
                                  <span className="text-success">
                                    ({t("qbank.explanation.correctAnswer", { letter: choiceLetter(q.correct, item.lang) })})
                                  </span>
                                </span>
                              )}
                            </span>
                          )}
                          {session.flagged[i] && <Flag className="size-3.5 text-warning shrink-0" />}
                          <ChevronRight className="size-4 text-muted-foreground shrink-0 rtl-flip-x" />
                        </span>
                      </motion.button>
                    );
                  })}
                </div>
              )}
            </div>
          </StaggerItem>

        </Stagger>
      </div>

      <PdfExportDialog
        open={pdfDialogOpen}
        onOpenChange={setPdfDialogOpen}
        defaultTitle={item.title}
        defaultSubtitle={session.mode === "timed" ? t("qbank.session.timedMode") : t("qbank.session.tutorMode")}
        variant="results"
        onExport={handleExportPdf}
      />
    </div>
  );
}
