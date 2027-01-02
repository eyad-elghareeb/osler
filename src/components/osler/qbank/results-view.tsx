"use client";

import * as React from "react";
import { AnimatePresence, m as Motion } from "framer-motion";
import { BarChart3, BookOpen, Check, ChevronRight, FileText, Flag, Home, Layers, ListChecks, RotateCcw, Sparkles, Target, Timer, Trophy, X } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { useCountUp } from "@/hooks/use-count-up";
import type { ContentTreeNode } from "@/lib/osler/types";
import { storage, sessions } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { generateResultsPdf, downloadPdf } from "@/lib/osler/pdf";
import { autoBlockCount } from "@/lib/osler/session-options";
import { type PdfExportOptions } from "@/components/osler/pdf-export-dialog";
import { PdfExportDialog } from "@/components/osler/lazy-tools";
import { PageHeader, SectionHeading, SegmentedControl, StatTile } from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { MOTION_TRANSITION, disclosureVariants } from "@/lib/osler/motion";
import { SparkTrend } from "@/components/osler/analytics-spark";
import { choiceLetter, SessionData, formatTime, formatMs, sessionDurationSec, readQuestionTimeMs, multiSelectAnswer, questionIsMcq } from "./shared";
import {
  difficultyInsights,
  questionIsCorrect,
  questionIsAnswered,
  scoreHistory,
  topicInsights,
  repeatedErrors,
  repeatedErrorEmpty,
  type InsightBucket,
} from "./results-analytics";
import { formatPercent } from "@/lib/number-format";

/** Difficulty bucket → i18n label key. */
const DIFFICULTY_LABEL_KEY = {
  easy: "qbank.results.diffEasy",
  medium: "qbank.results.diffMedium",
  hard: "qbank.results.diffHard",
} as const;

/** Accuracy ring for one mastery row — the count beside it keeps small
 *  samples honest (a full ring on 1/1 reads as "one question", not mastery). */
function Donut({ pct, tone }: { pct: number; tone: "success" | "warning" | "destructive" }) {
  const { lang } = useI18n();
  return (
    <span role="img" aria-label={formatPercent(lang, pct)} className="relative inline-flex size-10 shrink-0">
      <svg viewBox="0 0 36 36" aria-hidden className="size-10 -rotate-90">
        <circle
          cx="18"
          cy="18"
          r="15.9155"
          fill="none"
          strokeWidth="3.5"
          className="stroke-current text-muted-foreground/25"
        />
        <circle
          cx="18"
          cy="18"
          r="15.9155"
          fill="none"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeDasharray={`${pct} 100`}
          className={cn(
            "stroke-current",
            tone === "success" && "text-success",
            tone === "warning" && "text-warning",
            tone === "destructive" && "text-destructive",
          )}
        />
      </svg>
      <span
        className={cn(
          "absolute inset-0 flex items-center justify-center text-2xs font-bold tabular-nums",
          tone === "success" && "text-success",
          tone === "warning" && "text-warning",
          tone === "destructive" && "text-destructive",
        )}
      >
        {formatPercent(lang, pct)}
      </span>
    </span>
  );
}

type RowVerdict = "strong" | "slow" | "building" | "focus";

const VERDICT_META: Record<
  RowVerdict,
  {
    icon: typeof Trophy;
    tone: string;
    key:
      | "qbank.results.verdictStrong"
      | "qbank.results.verdictSlow"
      | "qbank.results.verdictBuilding"
      | "qbank.results.verdictFocus";
  }
> = {
  strong: { icon: Trophy, tone: "text-success", key: "qbank.results.verdictStrong" },
  slow: { icon: Timer, tone: "text-warning", key: "qbank.results.verdictSlow" },
  building: { icon: Target, tone: "text-primary-bright", key: "qbank.results.verdictBuilding" },
  focus: { icon: RotateCcw, tone: "text-destructive", key: "qbank.results.verdictFocus" },
};

/** One mastery row: accuracy ring + verdict + pace, expanding to its
 *  questions. Accuracy and pacing fold into a single verdict so a 15/15
 *  that ran slow reads differently from a 15/15 run at pace. */
function InsightRow({
  label,
  bucket,
  sessionAvgMs,
  onSelect,
}: {
  label: string;
  bucket: InsightBucket;
  /** Session-wide mean time, null when nothing was timed. */
  sessionAvgMs: number | null;
  onSelect: (index: number) => void;
}) {
  const { t, rtl, lang } = useI18n();
  const [open, setOpen] = React.useState(false);
  const regionId = `results-bucket-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const pct = bucket.answered > 0 ? Math.round((bucket.correct / bucket.answered) * 100) : 0;
  const tone = pct >= 70 ? "success" : pct >= 50 ? "warning" : "destructive";
  const deltaMs =
    bucket.avgMs != null && sessionAvgMs != null ? bucket.avgMs - sessionAvgMs : null;
  const showDelta = deltaMs != null && Math.abs(deltaMs) >= 1000;
  const verdict: RowVerdict =
    pct >= 85
      ? deltaMs != null && sessionAvgMs != null && deltaMs > sessionAvgMs * 0.2
        ? "slow"
        : "strong"
      : pct >= 50
        ? "building"
        : "focus";
  const meta = VERDICT_META[verdict];
  const VerdictIcon = meta.icon;
  const bucketSlowest =
    bucket.items.length >= 2
      ? bucket.items.reduce((a, b) => ((b.ms ?? -1) > (a.ms ?? -1) ? b : a))
      : null;
  return (
    <div className="rounded-xl border border-border bg-card">
      <Motion.button
        type="button"
        whileTap={{ scale: 0.99 }}
        transition={MOTION_TRANSITION.fast}
        onClick={() => {
          haptic("selection");
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-controls={open ? regionId : undefined}
        className="flex w-full items-center gap-3 px-3 py-2.5 min-h-[56px] text-start touch-manipulation select-none rounded-xl hover:bg-muted/40 active:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <Donut pct={pct} tone={tone} />
        <span className="flex-1 min-w-0">
          <span className="flex items-baseline gap-2">
            <span className="text-sm font-semibold truncate">{label}</span>
            <span className="text-2xs text-muted-foreground tabular-nums shrink-0">
              {bucket.correct}/{bucket.answered}
            </span>
          </span>
          <span className="mt-1 flex items-center gap-1.5 min-w-0">
            <span className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-2xs font-medium text-foreground shrink-0">
              <VerdictIcon className={cn("size-3", meta.tone)} />
              {t(meta.key)}
            </span>
            <span className="text-2xs text-muted-foreground tabular-nums truncate">
              {bucket.avgMs != null ? (
                <>
                  {t("qbank.results.bucketAvg", { t: formatMs(bucket.avgMs) })}
                  {showDelta && (
                    <span className={cn("ms-1.5 font-medium", deltaMs > 0 ? "text-warning" : "text-success")}>
                      {t("qbank.results.vsAvg", {
                        delta: `${deltaMs > 0 ? "+" : "−"}${formatMs(Math.abs(deltaMs))}`,
                      })}
                    </span>
                  )}
                </>
              ) : (
                t("qbank.results.noTiming")
              )}
              {bucket.answered <= 2 && ` · ${t("qbank.results.smallSample", { n: bucket.answered })}`}
            </span>
          </span>
        </span>
        {/* The chevron mirrors in RTL (rtl-flip-x below), so the wrapper
            rotation reverses with it — +90 over a flipped chevron pointed
            up when open in Arabic instead of down. */}
        <Motion.span
          animate={{ rotate: open ? (rtl ? -90 : 90) : 0 }}
          transition={MOTION_TRANSITION.quick}
          className="text-muted-foreground shrink-0"
          aria-hidden
        >
          <ChevronRight className={cn("size-4", rtl && "rtl-flip-x")} />
        </Motion.span>
      </Motion.button>
      <AnimatePresence initial={false}>
        {open && (
          <Motion.div
            id={regionId}
            key="questions"
            variants={disclosureVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
            className="overflow-hidden"
          >
            <div className="border-t border-border px-1.5 py-1.5 space-y-0.5">
              {bucket.items.map((p) => {
                const result = !p.answered
                  ? t("qbank.home.unanswered")
                  : p.correct
                    ? t("qbank.home.correct")
                    : t("qbank.home.incorrect");
                return (
                  <Motion.button
                    key={p.index}
                    type="button"
                    whileTap={{ scale: 0.99 }}
                    transition={MOTION_TRANSITION.fast}
                    onClick={() => {
                      haptic("light");
                      onSelect(p.index);
                    }}
                    aria-label={t("qbank.results.questionTimeAria", {
                      n: p.index + 1,
                      result,
                      t: p.ms != null ? formatMs(p.ms) : t("qbank.results.noTiming"),
                    })}
                    className="flex w-full items-center gap-2.5 min-h-[44px] px-2 py-2 rounded-lg text-start touch-manipulation select-none hover:bg-muted/60 active:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors"
                  >
                    {!p.answered ? (
                      <span className="size-5 rounded-full bg-muted-foreground/25 shrink-0" aria-hidden />
                    ) : p.correct ? (
                      <span className="flex size-5 items-center justify-center rounded-full bg-success/15 shrink-0" aria-hidden>
                        <Check className="size-3 text-success" />
                      </span>
                    ) : (
                      <span className="flex size-5 items-center justify-center rounded-full bg-destructive/15 shrink-0" aria-hidden>
                        <X className="size-3 text-destructive" />
                      </span>
                    )}
                    <span className="text-xs font-medium tabular-nums">Q{p.index + 1}</span>
                    {bucketSlowest && bucketSlowest.index === p.index && (p.ms ?? 0) > 0 && (
                      <span className="text-2xs font-medium text-warning shrink-0">
                        {t("qbank.results.slowest")}
                      </span>
                    )}
                    <span className="ms-auto text-2xs text-muted-foreground tabular-nums shrink-0">
                      {p.ms != null ? formatMs(p.ms) : t("qbank.results.noTiming")}
                    </span>
                    <ChevronRight className={cn("size-3.5 text-muted-foreground shrink-0", rtl && "rtl-flip-x")} />
                  </Motion.button>
                );
              })}
            </div>
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

type ReviewFilter = "all" | "missed" | "flagged";

/** What the whole-pack grading panel needs to draw itself. */
export interface BulkGradeState {
  status: "running" | "done";
  graded: number;
  total: number;
  misses: { id: string; reason: string }[];
  rows: { id: string; state: "waiting" | "passed" | "revision" | "failed"; reason?: string }[];
  ignored: string[];
}

export interface BulkGradeProps {
  state: BulkGradeState | null;
  /** Written items in the sitting, answered or not. */
  questions: number;
  /** Answers that exist and could be graded. */
  candidates: number;
  /** Of those, the ones with no mark yet - the default target. */
  ungraded: number;
  onStart: (regrade: boolean) => void;
  onStop: () => void;
}

export function ResultsView({
  session,
  item,
  onGoHome,
  onRestart,
  onReview,
  onNextBlock,
  bulk,
}: {
  session: SessionData;
  item: ContentTreeNode;
  onGoHome: () => void;
  onRestart: () => void;
  onReview: (index?: number) => void;
  onNextBlock?: () => void;
  bulk?: BulkGradeProps;
}) {
  const { t, lang } = useI18n();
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
  // A single outcome predicate for every engine. Written/OSCE/flashcard
  // questions are scored via rubric/rating, never stored in `answers` — using
  // that field alone undercounted them as "unanswered" while the score hit 100%.
  let answeredCount = 0;
  let totalCorrect = 0;
  session.questions.forEach((q, i) => {
    if (questionIsAnswered(session, q, i)) answeredCount++;
    if (questionIsCorrect(session, q, i)) totalCorrect++;
  });
  const incorrectCount = answeredCount - totalCorrect;
  const flaggedCount = Object.values(session.flagged).filter(Boolean).length;
  const pct = total ? Math.round((totalCorrect / total) * 100) : 0;
  const totalTimeSec = sessionDurationSec(session);
  const avgTimeSec = answeredCount ? Math.round(totalTimeSec / answeredCount) : 0;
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
  const scoreCount = useCountUp(pct, lang === "ar" ? { prefix: "٪" } : { suffix: "%" });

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
  const { history, difficulty, topics, repeats, repeatsEmpty } = React.useMemo(
    () => ({
      history: scoreHistory(session, sessions.list()),
      difficulty: difficultyInsights(session),
      topics: topicInsights(session),
      repeats: repeatedErrors(session),
      repeatsEmpty: repeatedErrorEmpty(session),
    }),
    [session, savedTick],
  );
  // Session-wide pacing scale — shared by every dot-map row so dot sizes
  // compare across topics, and the source of the header avg/slowest line.
  const timedEntries = React.useMemo(
    () =>
      session.questions
        .map((q, i) => ({ index: i, ms: readQuestionTimeMs(session.questionTimes, q) }))
        .filter((e): e is { index: number; ms: number } => e.ms != null),
    [session],
  );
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
    (q, i) => questionIsAnswered(session, q, i) && !questionIsCorrect(session, q, i),
  ).length;
  const visibleQuestions = React.useMemo(
    () =>
      session.questions
        .map((q, i) => ({ q, i }))
        .filter(({ q, i }) => {
          if (filter === "missed") return questionIsAnswered(session, q, i) && !questionIsCorrect(session, q, i);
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
      throw err;
    }
  };

  // Auto-block run summary — chapter runs count blocks via chapterIds,
  // custom (Create tab auto-split) runs via customBlockIds.
  const autoRun = session.autoBlocks
    ? {
        next: session.autoBlocks.index + 1,
        total: autoBlockCount(session.autoBlocks),
        nextTitle: session.autoBlocks.titles[session.autoBlocks.index + 1] ?? "",
      }
    : null;

  /**
   * The whole-pack grading panel.
   *
   * It shows what is happening per question rather than a spinner on a button:
   * nineteen answers is a minute or two of a student watching, and in that
   * window a hanging button is indistinguishable from a crash. Every row is a
   * question, filled in as its verdict lands; the count is the same number the
   * engine reports, not a second guess.
   */
  const renderBulkGrade = () => {
    if (!bulk) return null;
    const state = bulk.state;
    const running = state?.status === "running";
    const done = state?.status === "done";
    const failed = state?.misses ?? [];
    const labelFor = (row: { state: string; reason?: string }) => {
      if (row.state === "passed") return t("qbank.bulk.rowPassed");
      if (row.state === "revision") return t("qbank.bulk.rowRevision");
      if (row.state === "failed") return row.reason || t("qbank.bulk.rowFailed");
      return t("qbank.bulk.rowWaiting");
    };
    return (
      <div data-slot="bulk-grade" className="rounded-xl border border-border bg-card p-4 space-y-3">
        <div className="flex items-start gap-3">
          <div className="size-9 rounded-full flex items-center justify-center bg-primary/10 text-primary shrink-0">
            <Sparkles className="size-4" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-sm font-semibold">{t("qbank.bulk.title")}</div>
            <div className="text-xs text-muted-foreground mt-0.5">{t("qbank.bulk.desc")}</div>
          </div>
        </div>

        {/* Nothing to grade: say so rather than showing a disabled button. */}
        {!state && bulk.candidates === 0 && (
          <div className="text-xs text-muted-foreground" data-slot="bulk-nothing">
            {t("qbank.bulk.nothing")}
          </div>
        )}

        {/* Before it starts: what it will do, and what it costs. */}
        {!state && bulk.candidates > 0 && (
          <>
            <div className="text-xs text-muted-foreground" data-slot="bulk-cost">
              {t("qbank.bulk.cost", { n: bulk.ungraded })}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                onClick={() => {
                  haptic("selection");
                  bulk.onStart(false);
                }}
                disabled={bulk.ungraded === 0}
              >
                {t("qbank.bulk.start", { n: bulk.ungraded })}
              </Button>
              {bulk.ungraded < bulk.candidates && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    haptic("selection");
                    bulk.onStart(true);
                  }}
                >
                  {t("qbank.bulk.startAll", { n: bulk.candidates })}
                </Button>
              )}
            </div>
          </>
        )}

        {/* While it runs: the count, and a Stop that keeps what landed. */}
        {running && state && (
          <>
            <div className="flex items-center justify-between gap-2" data-slot="bulk-progress">
              <div className="text-sm font-medium tabular-nums">{t("qbank.bulk.running", { done: state.graded, total: state.total })}</div>
              <Button type="button" variant="outline" size="sm" onClick={bulk.onStop}>
                {t("qbank.bulk.stop")}
              </Button>
            </div>
            <div className="h-1.5 rounded-full bg-muted overflow-hidden">
              <div
                className="h-full bg-primary transition-[width] duration-300"
                style={{ width: `${state.total ? Math.round((state.graded / state.total) * 100) : 0}%` }}
              />
            </div>
          </>
        )}

        {/* The rows: one per question, filled in as it lands. */}
        {state && state.rows.length > 0 && (
          <ul className="space-y-1" data-slot="bulk-rows">
            {state.rows.map((row, i) => (
              <li key={row.id} className="flex items-start gap-2 text-xs">
                <span className="w-5 shrink-0 text-muted-foreground tabular-nums">{i + 1}.</span>
                {row.state === "passed" && <Check className="size-3.5 text-success shrink-0 mt-0.5" />}
                {row.state === "revision" && <X className="size-3.5 text-destructive shrink-0 mt-0.5" />}
                {row.state === "failed" && <Flag className="size-3.5 text-warning shrink-0 mt-0.5" />}
                {row.state === "waiting" && <Timer className="size-3.5 text-muted-foreground shrink-0 mt-0.5" />}
                <span className={cn("min-w-0", row.state === "waiting" && "text-muted-foreground")}>{labelFor(row)}</span>
              </li>
            ))}
          </ul>
        )}

        {/* When it is over: the count, the ones that failed by name, and a retry. */}
        {done && state && (
          <div className="space-y-2" data-slot="bulk-summary">
            <div className="text-sm font-medium tabular-nums">{t("qbank.bulk.done", { graded: state.graded, total: state.total })}</div>
            {failed.length > 0 && (
              <>
                <div className="text-xs text-warning">{t("qbank.bulk.misses", { n: failed.length })}</div>
                <Button type="button" variant="outline" size="sm" onClick={() => bulk.onStart(false)}>
                  {t("qbank.bulk.retry")}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    );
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
          subtitle={`${item.title} · ${(total === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: total }))} · ${
            session.mode === "timed" ? t("qbank.session.timedMode") : t("qbank.session.tutorMode")
          } · ${formatTime(totalTimeSec)}`}
        />

        <Stagger slow className="space-y-5">
          {/* Rendered whenever the sitting had written items, even when there is
              nothing to grade: a student who wrote nothing needs to see why
              there is no button, not a card that silently is not there. */}
          {bulk && bulk.questions > 0 && <StaggerItem variant="fadeUp">{renderBulkGrade()}</StaggerItem>}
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
                          delta: formatPercent(lang, `${vsPrev >= 0 ? "+" : "−"}${Math.abs(vsPrev)}`),
                        })}
                      </span>
                    )}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t("qbank.results.bestScore", { n: formatPercent(lang, Math.max(...history.scores)) })}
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
                {autoRun && onNextBlock && (
                  autoRun.next < autoRun.total ? (
                    <Button size="lg" variant="outline" onClick={onNextBlock} className="w-full border-primary/40 text-primary-bright">
                      <Layers className="size-4 me-1.5" />{" "}
                      {t("qbank.results.nextBlock", {
                        title: autoRun.nextTitle,
                        done: autoRun.next,
                        total: autoRun.total,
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

          <StaggerItem variant="fadeUp">
            <div className="osler-card--default">
              <SectionHeading icon={Target} className="mb-1">
                {t("qbank.results.repeatedTitle")}
              </SectionHeading>
              {repeats.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t(repeatsEmpty === "clean"
                    ? "qbank.results.repeatedClean"
                    : repeatsEmpty === "unanswered"
                      ? "qbank.results.repeatedUnanswered"
                      : repeatsEmpty === "untagged"
                        ? "qbank.results.repeatedUntagged"
                        : repeatsEmpty === "below"
                          ? "qbank.results.repeatedBelow"
                          : "qbank.results.repeatedNone")}
                </p>
              ) : (
                <>
                  <p className="text-2xs text-muted-foreground mb-3">{t("qbank.results.repeatedHint")}</p>
                  <ul className="space-y-1.5">
                    {repeats.map((row) => (
                      <li key={row.label}>
                        <button
                          type="button"
                          onClick={() => { haptic("selection"); onReview(row.firstIndex); }}
                          className="flex w-full items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2 text-start text-sm transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          <span className="min-w-0 truncate font-medium">{row.label}</span>
                          <span className="shrink-0 tabular-nums text-destructive">
                            {t("qbank.results.repeatedCount", { n: row.misses, total: row.answered })}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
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
                <p className="text-2xs text-muted-foreground mb-4">
                  {t("qbank.results.cardHint")}
                </p>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {topics.length > 0 && (
                    <div className={difficulty.length > 0 ? undefined : "lg:col-span-2"}>
                      <h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-3">
                        {t("qbank.results.byTopic")}
                      </h4>
                      {/* Two-up only when the group spans the card: side-by-side
                          groups stay single-column so rows never cramp. */}
                      <div className={difficulty.length > 0 ? "grid grid-cols-1 gap-2.5" : "grid grid-cols-1 md:grid-cols-2 gap-2.5"}>
                        {topics.map((b) => (
                          <InsightRow
                            key={b.key}
                            label={b.label}
                            bucket={b}
                            sessionAvgMs={sessionAvgMs}
                            onSelect={(i) => onReview(i)}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                  {difficulty.length > 0 && (
                    <div className={topics.length > 0 ? undefined : "lg:col-span-2"}>
                      <h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-3">
                        {t("qbank.results.byDifficulty")}
                      </h4>
                      <div className={topics.length > 0 ? "grid grid-cols-1 gap-2.5" : "grid grid-cols-1 md:grid-cols-2 gap-2.5"}>
                        {difficulty.map((b) => (
                          <InsightRow
                            key={b.key}
                            label={t(DIFFICULTY_LABEL_KEY[b.key as keyof typeof DIFFICULTY_LABEL_KEY])}
                            bucket={b}
                            sessionAvgMs={sessionAvgMs}
                            onSelect={(i) => onReview(i)}
                          />
                        ))}
                      </div>
                    </div>
                  )}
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
                    const picked = multiSelectAnswer(session, i);
                    const correctIdx = q.correctOptions ?? (q.multiple && q.correct >= 0 ? [q.correct] : [q.correct]);
                    const letters = (idxs: number[]) => idxs.filter((n) => n >= 0).map((n) => choiceLetter(n, item.lang)).join(", ");
                    const submittedQ = session.revealed[i];
                    const isMCQ = questionIsMcq(q);
                    const isCorrect = questionIsCorrect(session, q, i);
                    const resultLabel = !submittedQ
                      ? t("qbank.home.unanswered")
                      : isCorrect
                        ? t("qbank.home.correct")
                        : t("qbank.home.incorrect");
                    return (
                      <Motion.button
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
                            <span className="text-2xs font-medium">
                              {isCorrect ? (
                                <span className="text-success">
                                  {t("qbank.explanation.correctAnswer", { letter: letters(correctIdx) })}
                                </span>
                              ) : (
                                <span className="flex flex-col sm:flex-row gap-1 sm:gap-2">
                                  <span className="text-destructive">
                                    {t("qbank.explanation.yourAnswer", { letter: picked.length ? letters(picked) : "—" })}
                                  </span>
                                  <span className="text-success">
                                    ({t("qbank.explanation.correctAnswer", { letter: letters(correctIdx) })})
                                  </span>
                                </span>
                              )}
                            </span>
                          )}
                          {session.flagged[i] && <Flag className="size-3.5 text-warning shrink-0" />}
                          <ChevronRight className="size-4 text-muted-foreground shrink-0 rtl-flip-x" />
                        </span>
                      </Motion.button>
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
        contentLang={session.packLang}
        variant="results"
        onExport={handleExportPdf}
      />
    </div>
  );
}
