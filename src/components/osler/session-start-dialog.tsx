"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import {
  ArrowUpDown,
  ArrowDown,
  BookmarkCheck,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Clock,
  Flag,
  Info,
  History,
  Layers,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Shuffle,
  Sparkles,
  Timer,
  NotebookPen,
  type LucideIcon,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { getChapters, contentToQuestions, filterPoolByChapters, filterPoolByProgress, isProgressFilterActive, poolHasSolvedQuestions, toggleProgressFilter, type PoolQuestion, type ProgressFilter } from "@/lib/osler/qbank-pool";
import type { OnlyMode } from "@/lib/osler/qbank-pool";
import type { AnyContent, BankContent, ContentTreeNode, ProgressResolution } from "@/lib/osler/types";
import type {
  SessionMode,
  SessionOrder,
  SessionStartOptions,
} from "@/lib/osler/session-options";
import { sessions, storage } from "@/lib/osler/storage";
import { haptic } from "@/lib/osler/native";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { useI18n } from "./i18n-provider";
import {
  AnimatedDisclosure,
  MetricBar,
  Pill,
  SectionLabel,
  SelectableCard,
  SectionList,
  SectionItem,
} from "./ui-primitives";
import { formatPercent } from "@/lib/number-format";

interface SessionStartDialogProps {
  open: boolean;
  item: ContentTreeNode;
  content: AnyContent;
  mode: SessionMode;
  onModeChange: (mode: SessionMode) => void;
  onlyMode: OnlyMode;
  onOnlyModeChange: (mode: OnlyMode) => void;
  /** Default wrong/flagged resolution from quiz settings (mirrors the Create tab). */
  defaultProgressResolution?: ProgressResolution;
  onStart: (options: SessionStartOptions) => void;
  onMoreOptions?: () => void;
  onClose: () => void;
}

function StatPill({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex flex-1 flex-col items-center gap-0.5 rounded-lg bg-muted/40 px-2.5 py-2">
      <div className="text-base font-bold tabular-nums text-foreground">{value}</div>
      <div className="text-2xs font-medium text-muted-foreground">{label}</div>
    </div>
  );
}

const ONLY_MODE_OPTIONS: Array<{ id: "all" | ProgressFilter; icon: LucideIcon; labelKey: string }> = [
  { id: "all", icon: Layers, labelKey: "qbank.create.onlyAll" },
  { id: "new", icon: Sparkles, labelKey: "qbank.create.onlyNew" },
  { id: "wrong", icon: RotateCcw, labelKey: "qbank.create.onlyWrong" },
  { id: "flagged", icon: Flag, labelKey: "qbank.create.onlyFlagged" },
];

export function SessionStartDialog({
  open,
  item,
  content,
  mode,
  onModeChange,
  onlyMode,
  onOnlyModeChange,
  defaultProgressResolution,
  onStart,
  onMoreOptions,
  onClose,
}: SessionStartDialogProps) {
  const { t, lang } = useI18n();
  const isBank = content.type === "bank" || content.type === "written" || content.type === "mixed";
  const chapters = React.useMemo(() => getChapters(content), [content]);
  // Chapters stay collapsed by default for bank/written/mixed packs (large
  // Block lists would otherwise push the Start button far down); quiz packs
  // keep them expanded. Reset on every open so the dialog never inherits a
  // stale toggle from a previous pack.
  const [chaptersOpen, setChaptersOpen] = React.useState(!isBank);
  // True selection semantics: empty = nothing selected (start disabled).
  // Default to every chapter selected so the dialog opens with the full pool.
  const [selectedChapters, setSelectedChapters] = React.useState<string[]>(() =>
    getChapters(content).map((c) => c.id),
  );
  // Auto is an ARMED mode, never an instant start: toggling it on only
  // explains the run and picks the starting block — the footer Start button
  // remains the single commit action.
  const [autoMode, setAutoMode] = React.useState(false);
  // Wrong/flagged resolution — mirrors the Create tab's control. Declared
  // before the pool memos because those memos must filter with this value.
  const [progressResolution, setProgressResolution] = React.useState<ProgressResolution>(
    defaultProgressResolution ?? "override"
  );

  React.useEffect(() => {
    if (!open) return;
    const chs = getChapters(content);
    setSelectedChapters(chs.map((c) => c.id));
    setAutoMode(false);
    setChaptersOpen(!(content.type === "bank" || content.type === "written" || content.type === "mixed"));
    // Quiz packs only recently gained the progress picker, so a stale
    // "new"/"wrong" launchOnlyMode persisted from a previously opened bank
    // pack must not leak into the quiz launch and filter its pool to zero.
    if (content.type === "quiz") onOnlyModeChange("all");
    // Reset only on open (never per keystroke); onOnlyModeChange is stable setState.
  }, [open, content]);

  const rawQuestions = React.useMemo(() => contentToQuestions(content), [content]);

  // Per-chapter attempt progress — a block is "finished" once every question
  // in it has a stored attempt record. Keyed by both chapterId and chapter
  // title so declarations that only match one of the two still resolve.
  const chapterAttempted = React.useMemo(() => {
    const map = new Map<string, number>();
    if (chapters.length === 0) return map;
    const attemptedQids = new Set(storage.recordsForUids([item.uid]).map((r) => r.qid));
    for (const q of rawQuestions) {
      if (!q.id || !attemptedQids.has(q.id)) continue;
      if (q.chapterId) map.set(q.chapterId, (map.get(q.chapterId) ?? 0) + 1);
      if (q.chapter) map.set(q.chapter, (map.get(q.chapter) ?? 0) + 1);
    }
    return map;
  }, [rawQuestions, chapters.length, item.uid]);

  // Pool BEFORE the progress filter — both the count fallback for an empty
  // progress selection and the resolve picker's "solved before" gate read it.
  const preProgressPool = React.useMemo(() => {
    if (chapters.length === 0) return rawQuestions;
    if (selectedChapters.length === 0) return [];
    // Full selection → untouched pool (keeps untagged questions available).
    if (selectedChapters.length === chapters.length) return rawQuestions;
    const set = new Set(selectedChapters);
    return rawQuestions.filter(
      (q) => (q.chapter && set.has(q.chapter)) || (q.chapterId && set.has(q.chapterId)),
    );
  }, [rawQuestions, chapters, selectedChapters]);

  const activeQuestions = React.useMemo(() => {
    // Progress (new / wrong / flagged) filter is available for every pack
    // type, so a quiz launch may also drill into a progress subset — the
    // counts below must agree with what startSession will actually build.
    if (onlyMode === "all") return preProgressPool;
    // The resolution state MUST reach the pool filter — otherwise the picker
    // only repaints itself while counts and the launch pool still use override.
    return filterPoolByProgress(preProgressPool as PoolQuestion[], onlyMode, item.uid, progressResolution) as typeof rawQuestions;
  }, [preProgressPool, onlyMode, item.uid, progressResolution]);

  // The wrong/flagged resolution picker appears whenever the selection can
  // re-solve previously-attempted content — not only while a wrong/flagged
  // progress filter narrows the launch pool.
  const hasSolvedContent = React.useMemo(
    () => poolHasSolvedQuestions(preProgressPool as PoolQuestion[], item.uid),
    [preProgressPool, item.uid],
  );

  const allChaptersSelected = selectedChapters.length === chapters.length;

  // Auto run entry point: first unfinished block, else Block 1. Resolved
  // here (not at Start time) so the explainer can name where Start begins.
  const autoStartChapter = React.useMemo(() => {
    if (chapters.length === 0) return undefined;
    const eligibleQuestions = filterPoolByProgress(rawQuestions as PoolQuestion[], onlyMode, item.uid, progressResolution);
    const unfinished = chapters.find((ch) => (chapterAttempted.get(ch.id) ?? 0) < ch.count);
    const start = onlyMode === "all"
      ? unfinished ?? chapters[0]
      : chapters.find((ch) => filterPoolByChapters(eligibleQuestions as PoolQuestion[], [ch.id]).length > 0);
    if (!start) return undefined;
    return {
      chapter: start,
      replayFromStart: onlyMode === "all" && !unfinished,
      index: Math.max(0, chapters.findIndex((ch) => ch.id === start.id)),
    };
  }, [chapters, chapterAttempted, rawQuestions, onlyMode, item.uid, progressResolution]);

  const totalQuestions = activeQuestions.length;
  const passageCount = content.type === "bank" || content.type === "mixed" ? (content as BankContent).passages?.length ?? 0 : 0;
  // Memoised: the dialog holds countInput and timerMinutes state, so every
  // keystroke in the session-size field re-rendered it, and this read walks the
  // whole hydrated cache AND copies + filters the entire session list. The
  // values only depend on the pack and its size, neither of which changes while
  // the dialog is open.
  const progress = React.useMemo(
    () => storageProgress(item.uid, totalQuestions),
    [item.uid, totalQuestions],
  );
  const description = content.meta.description?.startsWith("Content pack:")
    ? t("qbank.launch.subtitle", { title: item.title })
    : content.meta.description ?? t("qbank.launch.subtitle", { title: item.title });
  const strategy = isBank ? "split" : "single";
  const [order, setOrder] = React.useState<SessionOrder>("sequential");
  const [countInput, setCountInput] = React.useState(
    String(isBank ? Math.min(20, totalQuestions) : totalQuestions),
  );
  const [timerMinutes, setTimerMinutes] = React.useState(Math.max(1, isBank ? Math.min(20, totalQuestions) : totalQuestions));
  const timerEditedRef = React.useRef(false);
  React.useEffect(() => {
    if (!open) return;
    setOrder("sequential");
    setCountInput(String(isBank ? Math.min(20, totalQuestions) : totalQuestions));
    timerEditedRef.current = false;
    setTimerMinutes(Math.max(1, isBank ? Math.min(20, totalQuestions) : totalQuestions));
  }, [open, isBank, totalQuestions]);

  const maxCount = Math.max(1, totalQuestions);
  const sessionCount = Math.max(1, Math.min(parseInt(countInput, 10) || 1, maxCount));
  const selectedCount = isBank ? sessionCount : maxCount;

  React.useEffect(() => {
    if (open && !timerEditedRef.current) setTimerMinutes(selectedCount);
  }, [open, selectedCount]);

  const adjustCount = (delta: number) => {
    const nextCount = Math.max(1, Math.min(maxCount, sessionCount + delta));
    setCountInput(String(nextCount));
    if (!timerEditedRef.current) setTimerMinutes(nextCount);
  };

  const handleModeChange = (next: SessionMode) => {
    haptic("selection");
    onModeChange(next);
  };

  const handleStart = () => {
    haptic("light");
    // Armed Auto mode launches the resolved starting block as a linked
    // block-by-block run; manual mode keeps the previous selection semantics.
    if (autoMode && autoStartChapter) {
      onStart({
        mode,
        strategy,
        questionCount: autoStartChapter.chapter.count ?? totalQuestions,
        order,
        onlyMode,
        progressResolution,
        chapters: [autoStartChapter.chapter.id],
        // While the auto relay is armed, an untouched timer field still holds
        // the manual-session default (the stepper count), not this block's
        // size — so the unedited value must follow the block: every block in
        // the run then plays under the same minutes it was sized for.
        timerMinutes: mode === "timed"
          ? Math.max(1, Math.min(
              720,
              timerEditedRef.current ? timerMinutes || 1 : autoStartChapter.chapter.count ?? totalQuestions,
            ))
          : undefined,
        questionType: undefined,
        autoBlocks: true,
      });
      return;
    }
    onStart({
      mode,
      strategy,
      questionCount: selectedCount,
      order,
      onlyMode,
      progressResolution,
      // Only carry a chapter filter for a PARTIAL selection: with every
      // chapter selected (or none declared) the untouched pool — including
      // questions outside any chapter — must reach the session builder.
      chapters: chapters.length > 0 && !allChaptersSelected ? selectedChapters : undefined,
      timerMinutes: mode === "timed" ? Math.max(1, Math.min(720, timerMinutes || 1)) : undefined,
    });
  };
  const startDisabled = autoMode ? !autoStartChapter : totalQuestions === 0;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent className="flex max-h-[min(920px,calc(100dvh-1.5rem))] flex-col overflow-hidden p-0 sm:max-w-2xl">
        <Motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={MOTION_TRANSITION.normal}
          className="flex min-h-0 flex-1 flex-col"
        >
          {/* Scrollable body — stagger-animated so each section fades + lifts in sequence */}
          <SectionList className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6 space-y-4">

            {/* Header */}
            <SectionItem>
              <DialogHeader className="text-start">
                <div className="mb-2 flex items-start gap-3">
                  <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/20">
                    {content.type === "written" ? <NotebookPen className="size-5" /> : isBank ? <BookOpen className="size-5" /> : <ClipboardCheck className="size-5" />}
                  </div>
                  <div className="min-w-0">
                    <DialogTitle className="text-lg font-bold tracking-tight sm:text-xl">{item.title}</DialogTitle>
                    <DialogDescription className="mt-0.5 text-xs leading-relaxed sm:text-sm">
                      {description}
                    </DialogDescription>
                  </div>
                </div>
              </DialogHeader>
            </SectionItem>

            {/* Stats row */}
            {isBank && (
              <SectionItem>
                <div className="flex gap-2.5">
                  <StatPill label={t("qbank.launch.questions")} value={totalQuestions} />
                  <StatPill label={t("qbank.launch.passages")} value={passageCount} />
                  <StatPill label={t("qbank.launch.covered")} value={`${progress.covered}/${totalQuestions}`} />
                  <StatPill label={t("qbank.launch.sessions")} value={progress.sessions} />
                </div>
              </SectionItem>
            )}

            {/* Coverage bar */}
            {isBank && totalQuestions > 0 && (
              <SectionItem>
                <div className="rounded-xl border border-border bg-muted/20 px-3.5 py-3">
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="font-medium text-foreground">{t("qbank.launch.coverage")}</span>
                    <span className="tabular-nums text-muted-foreground">{formatPercent(lang, progress.coverage)}</span>
                  </div>
                  <MetricBar value={progress.coverage} label={t("qbank.launch.coverage")} className="mt-2" />
                </div>
              </SectionItem>
            )}

            {/* Mode picker */}
            <SectionItem>
              <div>
                <SectionLabel icon={Sparkles}>{t("qbank.launch.modeTitle")}</SectionLabel>
                <div className="grid grid-cols-2 gap-2.5" data-walkthrough="launch-mode">
                  <SelectableCard
                    active={mode === "tutor"}
                    icon={Sparkles}
                    label={t("qbank.launch.tutor")}
                    description={t("qbank.launch.tutorDesc")}
                    onClick={() => handleModeChange("tutor")}
                  />
                  <SelectableCard
                    active={mode === "timed"}
                    icon={Timer}
                    label={t("qbank.launch.exam")}
                    description={t("qbank.launch.examDesc")}
                    onClick={() => handleModeChange("timed")}
                  />
                </div>
                <AnimatePresence>
                  {mode === "timed" && (
                    <Motion.div
                      key="timer-row"
                      initial={{ opacity: 0, height: 0, marginTop: 0 }}
                      animate={{ opacity: 1, height: "auto", marginTop: 8 }}
                      exit={{ opacity: 0, height: 0, marginTop: 0 }}
                      transition={MOTION_TRANSITION.quick}
                      className="overflow-hidden"
                    >
                      <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2.5">
                        <Clock className="size-3.5 shrink-0 text-primary" />
                        <label htmlFor="session-timer-minutes" className="text-xs font-medium text-foreground">
                          {t("qbank.launch.timerMinutes")}
                        </label>
                        <input
                          id="session-timer-minutes"
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={720}
                          value={timerMinutes}
                          onChange={(e) => {
                            timerEditedRef.current = true;
                            setTimerMinutes(Math.max(1, Math.min(720, parseInt(e.target.value, 10) || 1)));
                          }}
                          className="ms-auto h-7 w-16 rounded-md border border-border bg-card text-center text-sm font-semibold tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        />
                        <span className="text-xs text-muted-foreground">{t("qbank.launch.minutes")}</span>
                      </div>
                    </Motion.div>
                  )}
                </AnimatePresence>
              </div>
            </SectionItem>

            {/* Chapters section — collapsible; collapsed by default for
                bank/written/mixed packs so large Block lists don't push the
                Start button off-screen. Header always shows the selection
                count so the collapsed state stays informative. */}
            {chapters.length > 0 && (
              <SectionItem>
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <button
                      type="button"
                      onClick={() => {
                        haptic("selection");
                        setChaptersOpen((v) => !v);
                      }}
                      aria-expanded={chaptersOpen}
                      aria-controls={chaptersOpen ? "launch-chapters-region" : undefined}
                      className="flex items-center gap-1.5 min-w-0 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-md"
                    >
                      <BookmarkCheck className="size-3.5 text-primary shrink-0" />
                      <span className="truncate">{t("qbank.chapters.title")}</span>
                      <span className="tabular-nums normal-case tracking-normal">
                        ({selectedChapters.length}/{chapters.length})
                      </span>
                      <ChevronDown
                        className={cn(
                          "size-3.5 text-muted-foreground transition-transform",
                          chaptersOpen && "rotate-180",
                        )}
                        aria-hidden
                      />
                    </button>
                    <div className="flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          haptic("selection");
                          setAutoMode(false);
                          setSelectedChapters(chapters.map((c) => c.id));
                        }}
                        disabled={autoMode || allChaptersSelected}
                        className="text-primary hover:underline font-medium disabled:opacity-40 disabled:hover:no-underline"
                      >
                        {t("qbank.chapters.selectAll")}
                      </button>
                      <span className="text-muted-foreground">·</span>
                      <button
                        type="button"
                        onClick={() => {
                          haptic("selection");
                          setAutoMode(false);
                          setSelectedChapters([]);
                        }}
                        disabled={autoMode || selectedChapters.length === 0}
                        className="text-muted-foreground hover:text-foreground font-medium disabled:opacity-40 disabled:hover:text-muted-foreground"
                      >
                        {t("qbank.chapters.clear")}
                      </button>
                      <span className="text-muted-foreground">·</span>
                      {/* Auto is an armed toggle, not a start button: it only
                          explains the run and picks the entry block. Start
                          below remains the single commit action. */}
                      <button
                        type="button"
                        aria-pressed={autoMode}
                        title={t("qbank.chapters.autoDesc")}
                        onClick={() => {
                          haptic("selection");
                          setAutoMode((v) => !v);
                        }}
                        className={cn(
                          "flex items-center gap-1 rounded-md px-1.5 py-0.5 font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                          autoMode ? "bg-primary/10 text-primary-bright" : "text-primary hover:underline",
                        )}
                      >
                        <Play className="size-3" aria-hidden />
                        {t("qbank.chapters.auto")}
                      </button>
                    </div>
                  </div>
                  {/* Auto REPLACES the manual grid (same slot, crossfade):
                      the run preview names the entry block and its order, so
                      there is never a dimmed-but-visible selection competing
                      with the explanation. Start below stays the commit. */}
                  {chaptersOpen && (
                    <AnimatePresence initial={false} mode="wait">
                      {autoMode && autoStartChapter ? (
                        <Motion.div
                          id="launch-chapters-region"
                          key="auto-preview"
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -6 }}
                          transition={MOTION_TRANSITION.quick}
                          data-walkthrough="launch-chapters"
                        >
                          <div className="rounded-xl border border-primary/20 bg-primary/[0.03] p-3">
                            <div className="flex items-start gap-2">
                              <Info className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
                              <p className="text-xs leading-relaxed text-muted-foreground">
                                {t("qbank.chapters.autoDesc")}
                              </p>
                            </div>
                            <ol className="mt-2.5 max-h-48 space-y-1.5 overflow-y-auto overscroll-contain osler-scroll pe-1">
                              {chapters.map((ch) => {
                                const attempted = chapterAttempted.get(ch.id) ?? 0;
                                const isFinished = ch.count > 0 && attempted >= ch.count;
                                const isEntry = autoStartChapter.chapter.id === ch.id;
                                return (
                                  <li
                                    key={ch.id}
                                    className={cn(
                                      "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
                                      isEntry
                                        ? "border-primary bg-primary/5 font-medium text-foreground ring-1 ring-primary/30"
                                        : "border-border text-muted-foreground",
                                    )}
                                  >
                                    <span className="flex min-w-0 items-center gap-1.5">
                                      {isFinished && (
                                        <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden />
                                      )}
                                      {isEntry && !isFinished && (
                                        <Play className="size-3 shrink-0 text-primary" aria-hidden />
                                      )}
                                      <span className="truncate">{ch.title}</span>
                                    </span>
                                    <span className="flex shrink-0 items-center gap-1.5">
                                      {isEntry ? (
                                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-semibold text-primary-bright">
                                          {t("qbank.chapters.autoEntry")}
                                        </span>
                                      ) : (
                                        <span className="tabular-nums text-2xs">
                                          {attempted > 0 ? `${attempted}/${ch.count}` : ch.count}
                                        </span>
                                      )}
                                    </span>
                                  </li>
                                );
                              })}
                            </ol>
                            <p className="mt-2.5 text-xs font-semibold text-foreground">
                              {t("qbank.chapters.autoStartsAt", {
                                title: autoStartChapter.chapter.title,
                                n: autoStartChapter.chapter.count,
                              })}
                            </p>
                            {autoStartChapter.replayFromStart && (
                              <p className="mt-0.5 text-xs text-muted-foreground">{t("qbank.chapters.autoAllDone")}</p>
                            )}
                          </div>
                        </Motion.div>
                      ) : (
                        <Motion.div
                          id="launch-chapters-region"
                          key="manual-grid"
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -6 }}
                          transition={MOTION_TRANSITION.quick}
                        >
                  <div
                    className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto overscroll-contain osler-scroll pe-1"
                    data-walkthrough="launch-chapters"
                  >
                    {chapters.map((ch) => {
                      const isSelected = selectedChapters.includes(ch.id);
                      const attempted = chapterAttempted.get(ch.id) ?? 0;
                      const isFinished = ch.count > 0 && attempted >= ch.count;
                      return (
                        <button
                          type="button"
                          key={ch.id}
                          onClick={() => {
                            haptic("selection");
                            setSelectedChapters((prev) =>
                              prev.includes(ch.id)
                                ? prev.filter((id) => id !== ch.id)
                                : [...prev, ch.id],
                            );
                          }}
                          className={cn(
                            "flex items-center justify-between p-2.5 rounded-xl border text-start transition-colors text-xs",
                            isSelected
                              ? "border-primary bg-primary/5 text-foreground font-medium"
                              : "border-border text-muted-foreground hover:border-primary/40",
                          )}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <Checkbox aria-label={ch.title}
                              checked={isSelected}
                              onCheckedChange={() => {
                                setSelectedChapters((prev) =>
                                  prev.includes(ch.id)
                                    ? prev.filter((id) => id !== ch.id)
                                    : [...prev, ch.id],
                                );
                              }}
                              className="size-3.5 shrink-0"
                            />
                            <span className="truncate">{ch.title}</span>
                          </div>
                          <span className="flex items-center gap-1 shrink-0 ms-2">
                            {isFinished && (
                              <CheckCircle2 className="size-3.5 text-success" aria-label={t("qbank.chapters.finished")} />
                            )}
                            <span className={cn("tabular-nums text-2xs", attempted > 0 && !isFinished && "text-warning")}>
                              {attempted > 0 ? `${attempted}/${ch.count}` : ch.count}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                        </Motion.div>
                      )}
                    </AnimatePresence>
                  )}
                </div>
              </SectionItem>
            )}

            {/* Filter by progress — every pack type now carries the picker */}
            <SectionItem>
              <div>
                <SectionLabel icon={Flag}>{t("qbank.create.onlyMode")}</SectionLabel>
                <div className="flex flex-wrap gap-2" data-walkthrough="launch-filters">
                  {ONLY_MODE_OPTIONS.map((opt) => (
                    <Pill
                      key={opt.id}
                      active={opt.id === "all" ? onlyMode === "all" : isProgressFilterActive(onlyMode, opt.id)}
                      icon={opt.icon}
                      onClick={() => { haptic("selection"); onOnlyModeChange(opt.id === "all" ? "all" : toggleProgressFilter(onlyMode, opt.id)); }}
                    >
                      {t(opt.labelKey as Parameters<typeof t>[0])}
                    </Pill>
                  ))}
                </div>
                <p className="mt-2 text-xs text-muted-foreground">{t("qbank.create.onlyModeHint")}</p>
                <p className="mt-2 text-xs font-medium tabular-nums text-foreground">
                  {t("qbank.create.availableAfterFilter", { n: totalQuestions })}
                </p>
                {onlyMode !== "all" && totalQuestions === 0 && (
                  <p className="mt-2 text-xs text-warning">{t("qbank.launch.filterEmpty")}</p>
                )}
                {hasSolvedContent ? (
                  <AnimatedDisclosure
                    label={t("qbank.progressResolution")}
                    icon={History}
                    defaultOpen={false}
                    className="mt-3"
                  >
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Pill
                        active={progressResolution === "override"}
                        onClick={() => { haptic("selection"); setProgressResolution("override"); }}
                      >
                        {t("qbank.progressResolutionOverride")}
                      </Pill>
                      <Pill
                        active={progressResolution === "accumulate"}
                        onClick={() => { haptic("selection"); setProgressResolution("accumulate"); }}
                      >
                        {t("qbank.progressResolutionAccumulate")}
                      </Pill>
                    </div>
                  </AnimatedDisclosure>
                ) : null}
              </div>
            </SectionItem>

            {/* Session size / question count — bank packs only */}
            {isBank && (
              <SectionItem>
                <div>
                  <SectionLabel icon={Layers}>{t("qbank.create.countStepper")}</SectionLabel>
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border border-primary/20 bg-primary/[0.03] p-3" data-walkthrough="launch-count">
                    {/* Questions count stepper */}
                    <div className="flex items-center gap-2.5 shrink-0">
                      <span className="text-xs font-medium text-foreground">{t("qbank.launch.questions")}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="iconSm"
                          onClick={() => { haptic("light"); adjustCount(-5); }}
                          aria-label={t("qbank.launch.decreaseQuestions")}
                        >
                          <Minus className="size-3" />
                        </Button>
                        <input aria-label={t("qbank.launch.questionsPerSession")}
                          id="session-question-count"
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={maxCount}
                          value={countInput}
                          onChange={(event) => {
                            const value = event.target.value;
                            setCountInput(value);
                            const nextCount = parseInt(value, 10);
                            if (!timerEditedRef.current && Number.isFinite(nextCount)) {
                              setTimerMinutes(Math.max(1, Math.min(maxCount, nextCount)));
                            }
                          }}
                          aria-describedby="session-question-count-hint"
                          className="h-7 w-14 rounded-md border border-border bg-card text-center text-sm font-semibold tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="iconSm"
                          onClick={() => { haptic("light"); adjustCount(5); }}
                          aria-label={t("qbank.launch.increaseQuestions")}
                        >
                          <Plus className="size-3" />
                        </Button>
                      </div>
                    </div>

                    {/* Question order toggle — compact on mobile (icon-only
                        buttons + "Order" label), full text on sm+ so it
                        always fits on one line. */}
                    <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                      <ArrowUpDown className="size-3.5 text-primary shrink-0" />
                      <span className="text-xs font-medium text-foreground hidden sm:inline">{t("qbank.launch.order")}</span>
                      <span className="text-xs font-medium text-foreground sm:hidden">{t("qbank.launch.orderShort")}</span>
                      <div className="flex overflow-hidden rounded-lg border border-border bg-card">
                        <button
                          type="button"
                          onClick={() => { haptic("selection"); setOrder("sequential"); }}
                          aria-label={t("qbank.launch.sequential")}
                          className={cn(
                            "flex items-center justify-center px-2 sm:px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
                            order === "sequential" ? "bg-primary/10 text-primary-bright" : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <ArrowDown className="size-3.5 sm:hidden" />
                          <span className="hidden sm:inline">{t("qbank.launch.sequential")}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => { haptic("selection"); setOrder("random"); }}
                          aria-label={t("qbank.launch.random")}
                          className={cn(
                            "border-s border-border flex items-center justify-center px-2 sm:px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
                            order === "random" ? "bg-primary/10 text-primary-bright" : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <Shuffle className="size-3.5 sm:hidden" />
                          <span className="hidden sm:inline">{t("qbank.launch.random")}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </SectionItem>
            )}
          </SectionList>

          {/* Footer — compact padding */}
          <DialogFooter className="shrink-0 border-t border-border bg-card px-5 py-3 sm:px-6 sm:py-3.5">
            <div className="flex w-full items-center justify-between gap-2">
              <div className="flex gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={onClose}>
                  {t("qbank.launch.back")}
                </Button>
                {isBank && onMoreOptions && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => { haptic("selection"); onMoreOptions(); }}
                  >
                    {t("qbank.launch.moreOptions")}
                  </Button>
                )}
              </div>
              <Button type="button" onClick={handleStart} disabled={startDisabled} data-walkthrough="launch-start">
                {isBank ? t("qbank.launch.startSession") : t("qbank.launch.start")}
              </Button>
            </div>
          </DialogFooter>
        </Motion.div>
      </DialogContent>
    </Dialog>
  );
}

function storageProgress(uid: string, totalQuestions: number) {
  const progress = storage.packProgress(uid);
  const covered = Math.min(totalQuestions, progress.attempted);
  const coverage = totalQuestions > 0 ? Math.round((covered / totalQuestions) * 100) : 0;
  return {
    covered,
    coverage,
    sessions: sessions.list().filter((session) => session.packUid === uid).length,
  };
}
