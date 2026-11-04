"use client";

/**
 * ExamRunner — the proctored exam runtime.
 *
 * Deliberately NOT the QBank QuizView: a real exam is a different contract.
 * One shot at each question with no feedback, a server-enforced deadline that
 * never pauses, answers autosaved to the worker (throttled), auto-submit at
 * the bell, and no study tools that could leak the answer (no AI assistant,
 * no notes, no peer stats, no self-grading rubric). The countdown, question
 * grid, flagging and navigation mirror the familiar QBank patterns so it
 * still feels native.
 *
 * Item types (same rendering language as the QBank QuizView):
 *  - mcq     single-best-answer radio list
 *  - emq     theme banner + shared option list, one stem at a time
 *  - passage case panel above the question + its option list
 *  - written plain-text answer area with live word count (the rubric and
 *            model answer stay server-side; an admin grades them manually)
 */

import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  Flag,
  Grid3X3,
  Hourglass,
  Layers,
  Send,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { useLightbox } from "@/components/osler/lightbox-provider";
import { haptic, acquireWakeLock, releaseWakeLock } from "@/lib/osler/native";
import { LANGUAGES, type UiLang } from "@/lib/osler/i18n/languages";
import { toast } from "@/hooks/use-toast";
import {
  saveExamProgress,
  submitExamAttempt,
  type ExamAnswerValue,
  type ExamQuestionSanitized,
} from "@/lib/osler/cloud";
import {
  examAssetUrl,
  saveActiveExam,
  type ActiveExamState,
} from "@/lib/osler/exams";
import { MarkdownContent } from "@/components/osler/qbank/markdown-content";
import type { ContentImage } from "@/lib/osler/types";

/** Normalize the sanitized `images` field (object | array | string) to a list. */
function examImagesOf(raw: unknown): ContentImage[] {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((item) => (typeof item === "string" ? { src: item } : (item as ContentImage)))
    .filter((item) => !!item?.src);
}

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`;
}

function wordCountOf(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** True when the item has a real answer: a choice, or non-blank written text. */
function isAnswered(item: ExamQuestionSanitized, answers: Record<string, ExamAnswerValue>): boolean {
  const value = answers[item.id];
  if (value == null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

export interface ExamRunnerProps {
  state: ActiveExamState;
  /** Called once the worker accepted the final submit (auto or manual). */
  onFinish: (outcome: { auto: boolean; error?: string }) => void;
}

export function ExamRunner({ state: initialState, onFinish }: ExamRunnerProps) {
  const { t, rtl } = useI18n();
  const { openLightbox } = useLightbox();
  const contentDir: "ltr" | "rtl" = initialState.language === "ar" ? "rtl" : "ltr";
  const contentLang = initialState.language === "ar" ? "ar" : "en";
  const optionLetters = LANGUAGES[(contentLang as UiLang) ?? "en"]?.optionLetters ?? LANGUAGES.en.optionLetters;

  const [state, setState] = React.useState<ActiveExamState>(initialState);
  const [now, setNow] = React.useState(() => Date.now());
  const [navOpen, setNavOpen] = React.useState(false);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const submittedRef = React.useRef(false);
  const lastSavedRef = React.useRef("");
  const stateRef = React.useRef(state);
  stateRef.current = state;

  const questions = state.questions;
  const current = questions[Math.min(state.currentIndex, questions.length - 1)];
  const answeredCount = questions.filter((q) => isAnswered(q, state.answers)).length;
  const remainingSec = Math.max(0, Math.ceil((state.deadlineAt - (now + state.clockSkewMs)) / 1000));
  const lowTime = remainingSec <= 300;

  const patch = React.useCallback((mutate: (draft: ActiveExamState) => ActiveExamState) => {
    setState((prev) => {
      const draft = mutate(prev);
      saveActiveExam(draft);
      return draft;
    });
  }, []);

  /* ── Clock ── */
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  /* ── Wake lock: an exam screen must not sleep mid-attempt ── */
  React.useEffect(() => {
    acquireWakeLock(() => true).catch(() => {});
    return () => {
      releaseWakeLock().catch(() => {});
    };
  }, []);

  /* ── Autosave: every 20s when dirty, plus on tab hide/unmount ── */
  const autosave = React.useCallback(async (force = false) => {
    const snapshot = stateRef.current;
    if (submittedRef.current) return;
    const fingerprint = JSON.stringify(snapshot.answers);
    if (!force && fingerprint === lastSavedRef.current) return;
    lastSavedRef.current = fingerprint;
    try {
      await saveExamProgress(snapshot.examId, snapshot.attemptId, snapshot.answers);
    } catch {
      // Best-effort: the explicit submit is the authoritative write, and the
      // server sweep grades the last SAVED progress when the deadline passes.
    }
  }, []);

  React.useEffect(() => {
    const timer = window.setInterval(() => void autosave(), 20_000);
    const onHide = () => {
      if (document.visibilityState === "hidden") void autosave(true);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onHide);
      void autosave(true);
    };
  }, [autosave]);

  /* ── Submit ── */
  const doSubmit = React.useCallback(
    async (auto: boolean) => {
      if (submittedRef.current) return;
      submittedRef.current = true;
      setSubmitting(true);
      const snapshot = stateRef.current;
      try {
        // A final autosave first: if the submit POST itself fails on a flaky
        // network, the server still holds the freshest progress for the sweep.
        await saveExamProgress(snapshot.examId, snapshot.attemptId, snapshot.answers).catch(() => {});
        await submitExamAttempt(snapshot.examId, snapshot.attemptId, snapshot.answers);
        haptic(auto ? "warning" : "success");
        onFinish({ auto });
      } catch (error: unknown) {
        // The worker may still have accepted it (410 = deadline passed, graded
        // from progress) — either way this attempt is finished on our side.
        const message = error instanceof Error ? error.message : String(error);
        toast({ title: t("exam.runner.submitErrorTitle"), description: message, variant: "destructive" });
        haptic("error");
        onFinish({ auto, error: message });
      }
    },
    [onFinish, t],
  );

  /* ── Auto-submit at the bell ── */
  React.useEffect(() => {
    if (remainingSec > 0 || submittedRef.current) return;
    void doSubmit(true);
  }, [remainingSec, doSubmit]);

  /* ── Guard accidental reload/close while the attempt is live ── */
  React.useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => {
      if (submittedRef.current) return;
      e.preventDefault();
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, []);

  if (!current) return null;

  const isWritten = current.type === "written";
  const selected = isWritten ? undefined : (state.answers[current.id] as number | undefined);
  const writtenText = isWritten ? String(state.answers[current.id] ?? "") : "";
  const images = examImagesOf(current.images);
  const isFlagged = !!state.flagged[current.id];
  const wordCount = wordCountOf(writtenText);
  const overLimit = current.wordLimit != null && wordCount > current.wordLimit;

  const select = (choice: number) => {
    if (submittedRef.current) return;
    haptic("light");
    patch((prev) => {
      const answers = { ...prev.answers };
      if (answers[current.id] === choice) delete answers[current.id];
      else answers[current.id] = choice;
      return { ...prev, answers };
    });
  };

  /** Written answers replace the text wholesale (controlled textarea). */
  const setWritten = (text: string) => {
    if (submittedRef.current) return;
    patch((prev) => {
      const answers = { ...prev.answers };
      if (text.length === 0) delete answers[current.id];
      else answers[current.id] = text.slice(0, 20000);
      return { ...prev, answers };
    });
  };

  const go = (index: number) => {
    const clamped = Math.max(0, Math.min(questions.length - 1, index));
    if (clamped === state.currentIndex) return;
    haptic("selection");
    patch((prev) => ({ ...prev, currentIndex: clamped }));
  };

  const toggleFlag = () => {
    haptic("light");
    patch((prev) => ({ ...prev, flagged: { ...prev.flagged, [current.id]: !prev.flagged[current.id] } }));
  };

  return (
    <div className="flex min-h-[100dvh] flex-col bg-background text-foreground">
      {/* ── Header: title + clock + actions ── */}
      <header className="sticky top-0 z-30 border-b border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80 safe-pt">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-3 pt-[calc(env(safe-area-inset-top,0px))] sm:px-4">
          <div className="min-w-0 flex-1 py-2.5">
            <div className="truncate text-sm font-semibold leading-tight">{state.title}</div>
            <div className="text-[11px] text-muted-foreground">
              {t("exam.runner.progress", { answered: String(answeredCount), total: String(questions.length) })}
            </div>
          </div>
          <div
            className={cn(
              "flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 font-mono text-sm font-semibold tabular-nums",
              lowTime
                ? "animate-pulse border-destructive/40 bg-destructive/10 text-destructive"
                : "border-border bg-muted/40 text-foreground",
            )}
            aria-live="polite"
            aria-label={t("exam.runner.timeRemaining")}
          >
            <Hourglass className={cn("size-3.5", lowTime && "text-destructive")} />
            {formatClock(remainingSec)}
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="size-9 shrink-0"
            onClick={() => {
              haptic("selection");
              setNavOpen(true);
            }}
            aria-label={t("exam.runner.navigator")}
            title={t("exam.runner.navigator")}
          >
            <Grid3X3 className="size-4" />
          </Button>
        </div>
      </header>

      {/* ── Question body ── */}
      <main className="mx-auto w-full flex-1 max-w-4xl px-3 py-4 safe-pb sm:px-4">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={current.id}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.18 }}
            dir={contentDir}
            lang={contentLang}
            className="flex flex-col gap-4"
          >
            <div className="flex items-center gap-2 text-xs text-muted-foreground" dir={rtl ? "rtl" : "ltr"}>
              <span className="font-semibold text-foreground">
                {t("exam.runner.questionOf", { n: String(state.currentIndex + 1), total: String(questions.length) })}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5">
                {current.type === "mcq" && <Check className="size-3" />}
                {current.type === "emq" && <Layers className="size-3" />}
                {current.type === "passage" && <BookOpen className="size-3" />}
                {current.type === "written" && <FileText className="size-3" />}
                {t(`exam.runner.type.${current.type}`)}
              </span>
              {isFlagged && (
                <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-warning">
                  <Flag className="size-3" />
                  {t("exam.runner.flagged")}
                </span>
              )}
            </div>

            {/* EMQ theme banner — stems of one set share an option list, so
                the theme + instruction stay visible above every stem, exactly
                like the QBank session renderer. */}
            {current.type === "emq" && current.emq && (
              <div className="rounded-xl border border-primary/30 bg-primary/5 px-3 py-2">
                <div className="text-xs font-semibold text-primary">
                  {t("exam.runner.emqLabel")}{current.emq.theme ? ` · ${current.emq.theme}` : ""}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {current.emq.instruction || t("exam.runner.emqInstructionDefault")}
                </div>
                {(current.emq.total ?? 0) > 1 && (
                  <div className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                    {t("exam.runner.emqStemOf", { i: String((current.emq.index ?? 0) + 1), n: String(current.emq.total ?? 1) })}
                  </div>
                )}
              </div>
            )}

            {/* Passage panel — the case text sits above its questions. */}
            {current.type === "passage" && current.passage && (
              <details
                open
                className="group rounded-xl border border-border bg-muted/20"
                dir={contentDir}
              >
                <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-semibold text-muted-foreground">
                  <BookOpen className="size-3.5 shrink-0" />
                  {t("exam.runner.passageLabel")}
                  <span className="ms-auto inline-flex items-center gap-1 text-[11px] font-normal opacity-70 group-open:hidden">
                    {t("exam.runner.passageExpand")}
                  </span>
                </summary>
                <div className="border-t border-border px-3 py-2.5">
                  {examImagesOf(current.passage.images).map((img, i) => (
                    <img
                      key={`${current.id}-passage-img-${i}`}
                      src={examAssetUrl(img.src, state)}
                      alt={img.alt ?? ""}
                      loading="lazy"
                      onClick={(e) => {
                        e.stopPropagation();
                        openLightbox(examAssetUrl(img.src, state), img.alt ?? "");
                      }}
                      className="mb-2 max-h-72 w-auto max-w-full cursor-zoom-in rounded-lg border border-border"
                    />
                  ))}
                  <div className="max-h-[40dvh] overflow-y-auto osler-scroll pe-1">
                    <MarkdownContent
                      markdown={current.passage.content}
                      category="exam"
                      packPath=""
                      highlights={[]}
                      target={`exam-passage-${current.id}`}
                      dir={contentDir}
                      lang={contentLang}
                      className="text-sm leading-relaxed text-muted-foreground"
                    />
                  </div>
                </div>
              </details>
            )}

            {images.length > 0 && (
              <div className="flex flex-col gap-2">
                {images.map((img, i) => (
                  <figure key={`${current.id}-img-${i}`} className="m-0">
                    <img
                      src={examAssetUrl(img.src, state)}
                      alt={img.alt ?? ""}
                      loading="lazy"
                      onClick={(e) => {
                        e.stopPropagation();
                        openLightbox(examAssetUrl(img.src, state), img.alt ?? "");
                      }}
                      className="max-h-72 w-auto max-w-full cursor-zoom-in rounded-lg border border-border"
                    />
                    {img.caption && (
                      <figcaption className="mt-1.5 text-center text-xs text-muted-foreground">{img.caption}</figcaption>
                    )}
                  </figure>
                ))}
              </div>
            )}

            <MarkdownContent
              markdown={current.question || ""}
              category="exam"
              packPath=""
              highlights={[]}
              target={`exam-q-${current.id}`}
              dir={contentDir}
              lang={contentLang}
              className="text-base leading-relaxed"
            />

            {/* ── Answer area, per item type ── */}
            {isWritten ? (
              <div className="flex flex-col gap-2 pt-1">
                <div className="flex items-center justify-between" dir={rtl ? "rtl" : "ltr"}>
                  <label htmlFor={`exam-written-${current.id}`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("exam.runner.writtenResponse")}
                  </label>
                  <span
                    className={cn(
                      "text-xs tabular-nums",
                      overLimit ? "font-semibold text-destructive" : "text-muted-foreground",
                    )}
                  >
                    {current.wordLimit != null
                      ? t("exam.runner.wordsLimit", { n: String(wordCount), max: String(current.wordLimit) })
                      : t("exam.runner.words", { n: String(wordCount) })}
                  </span>
                </div>
                <textarea
                  id={`exam-written-${current.id}`}
                  value={writtenText}
                  onChange={(e) => setWritten(e.target.value)}
                  dir={contentDir}
                  lang={contentLang}
                  placeholder={t("exam.runner.writtenPlaceholder")}
                  spellCheck
                  className={cn(
                    "min-h-[220px] w-full resize-y rounded-xl border bg-background p-3.5 text-sm leading-relaxed outline-none transition-colors",
                    "focus-visible:ring-2 focus-visible:ring-primary/40",
                    overLimit ? "border-destructive/60" : "border-border",
                  )}
                />
                <p className="text-[11px] leading-relaxed text-muted-foreground" dir={rtl ? "rtl" : "ltr"}>
                  {t("exam.runner.writtenNote")}
                </p>
              </div>
            ) : (
              <div role="radiogroup" aria-label={t("exam.runner.options")} className="flex flex-col gap-2 pt-1">
                {(current.options ?? []).map((opt, i) => {
                  const isSelected = selected === i;
                  return (
                    <button
                      key={`${current.id}-opt-${i}`}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      dir={contentDir}
                      onClick={() => select(i)}
                      className={cn(
                        "group flex w-full items-start gap-3 rounded-xl border p-3.5 text-start text-sm leading-relaxed transition-colors",
                        isSelected ? "border-primary bg-primary/10" : "border-border bg-muted/20 hover:bg-muted/50",
                      )}
                    >
                      <span
                        className={cn(
                          "flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-bold",
                          isSelected ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background text-muted-foreground",
                        )}
                      >
                        {optionLetters[i] ?? String.fromCharCode(65 + i)}
                      </span>
                      <span className="flex-1 pt-0.5">{opt}</span>
                      {isSelected && <Check className="mt-1 size-4 shrink-0 text-primary" />}
                    </button>
                  );
                })}
              </div>
            )}

            {lowTime && (
              <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" dir={rtl ? "rtl" : "ltr"}>
                <AlertTriangle className="size-3.5 shrink-0" />
                {t("exam.runner.lowTime")}
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </main>

      {/* ── Footer: prev / flag / next / submit ── */}
      <footer className="sticky bottom-0 z-30 border-t border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80 safe-pb">
        <div className="mx-auto flex max-w-4xl items-center gap-2 px-3 py-2.5 sm:px-4" dir={rtl ? "rtl" : "ltr"}>
          <Button variant="outline" size="icon" className="size-9" onClick={() => go(state.currentIndex - 1)} disabled={state.currentIndex === 0} aria-label={t("exam.runner.prev")}>
            {rtl ? <ChevronRight className="size-4" /> : <ChevronLeft className="size-4" />}
          </Button>
          <Button variant="ghost" size="sm" onClick={toggleFlag} className={cn("gap-1.5", isFlagged && "text-warning")} aria-pressed={isFlagged}>
            <Flag className="size-3.5" />
            <span className="hidden sm:inline">{t("exam.runner.flag")}</span>
          </Button>
          <div className="flex-1" />
          <Button
            variant="outline"
            size="icon"
            className="size-9"
            onClick={() => go(state.currentIndex + 1)}
            disabled={state.currentIndex >= questions.length - 1}
            aria-label={t("exam.runner.next")}
          >
            {rtl ? <ChevronLeft className="size-4" /> : <ChevronRight className="size-4" />}
          </Button>
          <Button size="sm" onClick={() => { haptic("selection"); setConfirmOpen(true); }} className="gap-1.5">
            <Send className="size-3.5" />
            <span className="hidden sm:inline">{t("exam.runner.submit")}</span>
            <span className="sm:hidden">{t("exam.runner.submitShort")}</span>
          </Button>
        </div>
      </footer>

      {/* ── Navigator sheet ── */}
      <Sheet open={navOpen} onOpenChange={setNavOpen}>
        <SheetContent side="bottom" className="h-[70dvh] px-0 pb-[calc(env(safe-area-inset-bottom,0px)+1rem)]">
          <SheetHeader className="sr-only">
            <SheetTitle>{t("exam.runner.navigator")}</SheetTitle>
          </SheetHeader>
          <div className="flex flex-col gap-3 overflow-y-auto px-4 pt-1">
            <div className="flex items-center justify-between text-xs text-muted-foreground" dir={rtl ? "rtl" : "ltr"}>
              <span>{t("exam.runner.answeredCount", { answered: String(answeredCount), total: String(questions.length) })}</span>
              <span className="inline-flex items-center gap-3">
                <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-primary" />{t("exam.runner.legendAnswered")}</span>
                <span className="inline-flex items-center gap-1"><span className="size-2 rounded-full bg-warning" />{t("exam.runner.legendFlagged")}</span>
              </span>
            </div>
            <div className="grid grid-cols-6 gap-2 sm:grid-cols-8 md:grid-cols-10">
              {questions.map((q, i) => {
                const answered = isAnswered(q, state.answers);
                const flagged = state.flagged[q.id];
                const isCurrent = i === state.currentIndex;
                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => {
                      go(i);
                      setNavOpen(false);
                    }}
                    className={cn(
                      "relative flex size-10 items-center justify-center rounded-lg border text-sm font-semibold tabular-nums transition-colors",
                      isCurrent
                        ? "border-primary bg-primary text-primary-foreground"
                        : answered
                          ? "border-primary/40 bg-primary/10 text-foreground"
                          : "border-border bg-muted/30 text-muted-foreground hover:bg-muted/60",
                    )}
                    aria-current={isCurrent ? "true" : undefined}
                  >
                    {i + 1}
                    {flagged && <span className="absolute -top-1 -end-1 size-2.5 rounded-full border-2 border-background bg-warning" />}
                  </button>
                );
              })}
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {/* ── Submit confirmation ── */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("exam.runner.confirmTitle")}</DialogTitle>
            <DialogDescription>
              {answeredCount === questions.length
                ? t("exam.runner.confirmAllAnswered", { total: String(questions.length) })
                : t("exam.runner.confirmUnanswered", {
                    unanswered: String(questions.length - answeredCount),
                    total: String(questions.length),
                  })}
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-lg bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
            {t("exam.runner.confirmRules")}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfirmOpen(false)} disabled={submitting}>
              {t("common.cancel")}
            </Button>
            <Button size="sm" onClick={() => void doSubmit(false)} disabled={submitting} className="gap-1.5">
              <Send className="size-3.5" />
              {t("exam.runner.submitFinal")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
