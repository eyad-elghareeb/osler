"use client";

import { readSession, writeSession, removeSession } from "@/lib/osler/local";
import { sessionIsExamMode } from "@/lib/osler/exam-settings";
import * as React from "react";
import { AnimatePresence } from "framer-motion";
import { useRouter } from "next/navigation";
import { ListChecks } from "lucide-react";
import { loadContentByUid, loadNodeByUid, nodeUrls, contentVersionForUid } from "@/lib/osler/content";
import { currentContentVersion } from "@/lib/osler/content-version";
import { toast } from "@/hooks/use-toast";
import { contentToQuestions as poolContentToQuestions, filterPoolByProgress, filterPoolByChapters, filterPoolByQuestionType, filterPoolByDifficulty, pickQuestions, getChapters, rubricText, type PoolQuestion, type OnlyMode } from "@/lib/osler/qbank-pool";
import { questionJumpIndex } from "@/lib/osler/qbank/jump";
import type { AnyContent, EngineType, ContentTreeNode, ProgressResolution } from "@/lib/osler/types";
import { RetakeResolutionDialog } from "@/components/osler/qbank/retake-resolution-dialog";
import { storage, sessions, quizSettings as quizSettingsStore, type SavedSession, type WrittenDraft, type HighlightItem } from "@/lib/osler/storage";
import { decideResume, hasExplicitQbankDestination } from "@/lib/osler/qbank/resume";
import { useToast } from "@/hooks/use-toast";
import { articlesFromManifestTree, buildArticleDisplayTree, listAllArticles, loadArticleTree } from "@/lib/osler/articles";
import { Button, buttonVariants } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import {
  LabValuesSidebar,
  CalculatorModal,
  FloatingArticleModal,
  AiAssistant,
  QuizSettingsPanel,
  NotesPanel,
  SessionStartDialog,
} from "@/components/osler/lazy-tools";
import { useContentCache } from "@/hooks/use-content-cache";
import { useLightbox } from "@/components/osler/lightbox-provider";
import { setImmersiveMode } from "@/components/osler/immersive-mode";
import { setRestrictedSession } from "@/lib/osler/restricted-session";
import { WRITTEN_PASSING_PERCENT, createManualEvaluation, rubricVerdict } from "@/lib/osler/grading";
import { gradePack, type BulkItem } from "@/lib/osler/bulk-grade";
import type { BulkGradeState } from "@/components/osler/qbank/results-view";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { EmptyState } from "@/components/osler/ui-primitives";
import { autoBlockCount, type AutoBlockRun, type SessionMode, type SessionOrder, type SessionStartOptions } from "@/lib/osler/session-options";
import { routeFor, useOslerRouter } from "@/lib/osler/navigation";
import { markSessionDismissed, isSessionDismissed, clearSessionDismissed } from "@/components/osler/resume-session-dialog";
import { queueChoiceStat, flushQuestionStats, type QuestionChoiceStats } from "@/lib/osler/question-stats";
import { useQuestionStats } from "@/hooks/use-question-stats";
import { useCalculatorInstall } from "@plugins/calculator/src/install";
import { toggleCalculatorWidget, CALCULATOR_OPEN_STATE_EVENT } from "@plugins/calculator/src/widget-events";
import { loadActiveExam, saveActiveExam, clearActiveExam, examSessionFromState, examSessionToState, examAnswersFromSession, type ActiveExamState } from "@/lib/osler/exams";
import { answerD1Question, fetchExamAttemptResult, saveExamProgress, submitExamAttempt, CloudApiError } from "@/lib/osler/cloud";
import { classifyExamWriteFailure } from "@/lib/osler/exam-write-outcome";
import { examPushIntervalMs } from "@/lib/osler/exam-autosave-cadence";
import { examResultReviewSession } from "@/components/osler/exams/exam-result-review";
import { HomeView } from "../qbank/home-view";
import { ResultsView } from "@/components/osler/lazy-tools";
import { UrWorldQuizRouter } from "@plugins/urworld/src/urworld-router";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { nodeFromPack, QuizMode, TestMode, HomeTab, SessionData, SessionQuestion, contentToQuestions, archiveDisplacedActive, saveSession, getLastFolderUid, remapSessionIndexMaps, questionTimeKey, readQuestionTimeMs, rubricScoreRatio, multiSelectScore, multiSelectAnswer, writtenVerdict, questionIsMcq, questionIsAnswered } from "../qbank/shared";
import { useSelfLoadedPack } from "./hooks";


interface QBankStudioProps {
  activeItem?: ContentTreeNode | null;
  activeContent?: AnyContent | null;
  onExit?: () => void;
  onOpenPack?: (item: ContentTreeNode) => void;
  /** Arrived via /qbank?resume=1 — restore the active in-progress session
   *  even when a pack uid is present in the URL. */
  forceResume?: boolean;
  /** Self-load a pack by uid (keeps the hub mounted across /qbank → /qbank?uid=X).
   *  When set, the studio loads the pack content itself and feeds it through
   *  the same activeItem/activeContent machinery instead of the page swapping
   *  component types (which unmounted the whole hub and reloaded its data). */
  /** A search hit: open the pack ON this question id rather than at its top. */
  question?: string | null;
  uid?: string | null;
  /** Deep-linked folder node (?folder=<uid>) — opens the Content tab inside
   *  that folder so "back from a session" restores the exact browsing spot. */
  folder?: string | null;
  /** Arrived via /qbank?tab=<name> — force the hub's initial tab. */
  tab?: string | null;
  /** Arrived via /qbank?tab=exams&exam=<id>&attempt=<id> — land on the Exams
   *  tab with the released attempt's result open (notifications, tracker,
   *  the post-submit handoff). */
  examFocus?: { examId: string | null; attemptId: string | null } | null;
  /** Arrived via /qbank?review=SESSION_ID — open the saved session in
   *  read-only review mode. The session's questionRefs are rebuilt into a
   *  PoolQuestion[] and pushed through `startCustomSession({ isReview: true })`. */
  reviewSessionId?: string | null;
  /** Arrived via /qbank?retake=SESSION_ID — restart a saved session with
   *  only its previously-wrong questions. Same rebuild path as `reviewSessionId`
   *  but with `onlyMode: "wrong"` and no `isReview` flag. */
  retakeSessionId?: string | null;
  /** Arrived via /qbank?examLaunch=1 — restore the locally persisted exam
   *  attempt and run it through the standard quiz engine. */
  examLaunch?: boolean;
  /** Arrived via /qbank?myContent=<spec> — start a native session from
   *  the My Content plugin's local library, consumed once. */
  myContentSpec?: string | null;
}

/** URL params that tie the current URL to a QBank session. When an
 * in-progress quiz is running and a navigation drops ALL of them, the user
 * is leaving the session — typically the hardware/browser back button. */
const SESSION_URL_PARAMS = ["uid", "resume", "review", "retake", "session"];


/** Content version the student is actually answering against: the stamp baked
 *  into the pack's fetched URLs, falling back to the global stamp. Recording
 *  it on the progress record is what lets a later publish tell "answered
 *  before the fix" from "already saw the fix". */
function answeredAtVersion(uid: string): string | undefined {
  return contentVersionForUid(uid) ?? currentContentVersion() ?? undefined;
}

export function QBankStudio({
  activeItem: activeItemProp,
  activeContent: activeContentProp,
  onExit: propOnExit,
  onOpenPack: propOnOpenPack,
  forceResume = false,
  uid,
  question = null,
  folder,
  tab,
  reviewSessionId,
  retakeSessionId,
  examLaunch = false,
  myContentSpec = null,
  examFocus = null,
}: QBankStudioProps = {}) {
  const { navigate } = useOslerRouter();
  const router = useRouter();
  const onExit = propOnExit || (() => navigate("qbank", { folder: getLastFolderUid() ?? undefined }));
  const onOpenPack = propOnOpenPack || ((item: ContentTreeNode) => navigate("qbank", { uid: item.uid }));

  // Self-load a pack by uid so the studio never unmounts when the URL gains
  // ?uid=X. The page used to swap to a separate pack view (component-type
  // swap = React unmounts the hub + boots a fresh studio, reloading its
  // tree and session state). Keeping the studio mounted with a uid prop
  // preserves the hub, then feeds the loaded pack through the same
  // activeItem/activeContent path below.
  const { selfPack, selfPackError } = useSelfLoadedPack({
    uid,
    activeItem: activeItemProp,
    activeContent: activeContentProp,
    router,
  });

  const activeItem = activeItemProp ?? selfPack?.item ?? null;
  const activeContent = activeContentProp ?? selfPack?.content ?? null;
  const [mode, setMode] = React.useState<QuizMode>("home");
  const [session, setSession] = React.useState<SessionData | null>(null);

  // Immersive chrome is declarative on `mode` so EVERY exit path restores the
  // mobile bars: explicit exits (exitToHome / saveAndExit), Android back
  // dropping ?uid mid-quiz (the !activeItem reset branch), and unmount. The
  // previous imperative setImmersiveMode(true/false) scatter left the flag
  // stuck true on any abrupt exit, keeping the tab bar + scroll-away bar
  // hidden until the next start/exit cycle.
  React.useEffect(() => {
    setImmersiveMode(mode !== "home");
    return () => setImmersiveMode(false);
  }, [mode]);
  // Publish the restricted-attempt signal for surfaces mounted
  // outside the runner (context menu, floating widgets): the tools
  // banned in-session must not open around it. Declarative on the
  // session for the same reason as immersive above — every exit,
  // completion and unmount clears it.
  const restrictedAttempt = sessionIsExamMode(session);
  React.useEffect(() => {
    setRestrictedSession(restrictedAttempt);
    return () => setRestrictedSession(false);
  }, [restrictedAttempt]);
  const [testMode, setTestMode] = React.useState<TestMode>("tutor");
  const [homeTab, setHomeTab] = React.useState<HomeTab>(() => {
    const stored = readSession("osler_qbank_initial_tab");
    if (stored === "create" || stored === "tracker" || stored === "review" || stored === "exams" || stored === "content") {
      removeSession("osler_qbank_initial_tab");
      return stored as HomeTab;
    }
    return "content";
  });
  // A deep-linked folder (?folder=<uid>) always opens on the Content tab —
  // the folder lives there, regardless of any stored tab handoff.
  React.useEffect(() => {
    if (folder) setHomeTab("content");
  }, [folder]);
  // Deep-linked tab (?tab=...) + exam focus (?exam=&attempt=&tab=exams):
  // notifications, tracker rows and the post-submit result handoff all land
  // through here (the standalone /exams route was retired — exams only live
  // in this hub now).
  React.useEffect(() => {
    if (tab === "exams" || examFocus?.examId) setHomeTab("exams");
    else if (tab === "content" || tab === "create" || tab === "tracker" || tab === "review") setHomeTab(tab);
  }, [tab, examFocus?.examId]);

  const [startDialogOpen, setStartDialogOpen] = React.useState(false);
  const [startPromptUid, setStartPromptUid] = React.useState<string | null>(null);
  // Default to "all" (not "new") so a finished pack can always be reopened
  // for a redo — a "new only" default filters to zero matches after the first
  // full pass and refuses to open. Users can still opt into "new"/"wrong"/
  // "flagged" explicitly; an empty progress filter falls back to the full
  // pool (new cycle) in startSession below instead of aborting.
  const [launchOnlyMode, setLaunchOnlyMode] = React.useState<OnlyMode>("all");
  const [, force] = React.useReducer((x) => x + 1, 0);
  const pendingQuestionLimitRef = React.useRef(0);
  const { t } = useI18n();
  const { toast } = useToast();
  const { openLightbox } = useLightbox();

  // ── Per-question timing (pause-adjusted, idle-aware) ────────────────
  // Each unanswered question gets a timer { start, pausedMs, idleMs } in a
  // ref so re-renders don't disturb it. When the answer is revealed, the
  // elapsed time (minus paused intervals and idle stretches) is stamped onto
  // session.questionTimes and passed through to storage.recordAnswer for the
  // analytics layer. `freeze` pins the committed elapsed: tutor mode stamps
  // at reveal, but a timed exam never reveals mid-attempt, so its timers are
  // frozen when the answer is chosen (or the user leaves the question) —
  // otherwise every earlier question's "time spent" would keep accruing the
  // wall clock spent on later questions until the exam ends.
  const qTimersRef = React.useRef<Record<number, { start: number; pausedMs: number; idleMs: number; freeze?: number }>>({});
  // Gaps longer than this with zero pointer/key input don't count toward
  // "active" study time — only the first minute of each gap does, so normal
  // quiet thinking still accrues but an abandoned tab doesn't.
  const IDLE_GAP_MS = 60_000;
  const lastActivityRef = React.useRef<number>(Date.now());

  // Seed a timer whenever we land on a new, unanswered question.
  React.useEffect(() => {
    if (!session) return;
    const idx = session.current;
    if (session.revealed[idx]) return;
    qTimersRef.current[idx] ??= { start: Date.now(), pausedMs: 0, idleMs: 0 };
  }, [session?.current, session?.revealed, session?.isReview]);

  // Track idle stretches so unattended time never counts toward a question.
  // Only timers that already existed when a gap began are discounted.
  React.useEffect(() => {
    const markActivity = () => {
      const now = Date.now();
      // Input can't happen while paused — the resume click only re-baselines,
      // so the pause it just ended is never also charged as idle time.
      if (sessionRef.current?.examPaused) {
        lastActivityRef.current = now;
        return;
      }
      const gapStart = lastActivityRef.current;
      const gap = now - gapStart;
      if (gap > IDLE_GAP_MS) {
        for (const timer of Object.values(qTimersRef.current)) {
          if (timer.start <= gapStart) timer.idleMs += gap - IDLE_GAP_MS;
        }
      }
      lastActivityRef.current = now;
    };
    window.addEventListener("pointerdown", markActivity, true);
    window.addEventListener("keydown", markActivity, true);
    return () => {
      window.removeEventListener("pointerdown", markActivity, true);
      window.removeEventListener("keydown", markActivity, true);
    };
  }, []);

  const getQuestionTimeMs = (idx: number): number | undefined => {
    const timer = qTimersRef.current[idx];
    if (!timer) return undefined;
    // A frozen timer stays at its commit instant, however long the session
    // runs afterwards.
    if (timer.freeze != null) return timer.freeze > 0 ? timer.freeze : undefined;
    // Paused stretches and unattended gaps are not reading time. The idle
    // credit keeps the first minute of a quiet stretch (see above), so normal
    // thinking still accrues while an abandoned tab doesn't.
    const elapsed = Date.now() - timer.start - timer.pausedMs - timer.idleMs;
    return elapsed > 0 ? Math.round(elapsed) : undefined;
  };

  const stampQuestionTime = (idx: number, q: SessionQuestion): number | undefined => {
    const timeMs = getQuestionTimeMs(idx);
    if (timeMs == null) return undefined;
    setSession((s) => (s ? { ...s, questionTimes: { ...s.questionTimes, [questionTimeKey(q)]: timeMs } } : s));
    return timeMs;
  };

  // Timed-mode only (tutor mode stamps at reveal instead). First freeze wins:
  // re-selecting an answer or re-visiting the question never rewinds it. The
  // value is also stamped into session.questionTimes, so the 500ms/5s
  // auto-saves carry committed times through a mid-exam hard refresh —
  // qTimersRef is a ref and dies with the mount.
  const freezeQuestionTime = (idx: number): number | undefined => {
    const timer = qTimersRef.current[idx];
    if (!timer || timer.freeze != null) return undefined;
    timer.freeze = Math.max(0, Date.now() - timer.start - timer.pausedMs - timer.idleMs);
    const timeMs = timer.freeze > 0 ? timer.freeze : undefined;
    const q = sessionRef.current?.questions[idx];
    if (q && timeMs != null) {
      setSession((s) => (s ? { ...s, questionTimes: { ...s.questionTimes, [questionTimeKey(q)]: timeMs } } : s));
    }
    return timeMs;
  };

  // ── Auto-persist active session to IndexedDB ─────────────────────
  // Prevents data loss on hard refresh (Ctrl+Shift+R, Cmd+Shift+R, etc.)
  // Three layers of protection (modeled after MU61S8 reference):
  //   1. Debounced save (500ms) on every session state change
  //   2. Periodic interval save (5s) as a safety net
  //   3. beforeunload handler for immediate save on tab close / refresh
  const autoSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionRef = React.useRef(session);
  sessionRef.current = session;

  /**
   * Grading the whole pack from the summary.
   *
   * The state lives here because the session does: each verdict is written into
   * the same `writtenDrafts` field the card and the rail read, the moment it is
   * validated, so the summary's rail turns as the batch runs and a Stop keeps
   * what landed.
   */
  const bulkAbortRef = React.useRef<AbortController | null>(null);
  const [bulk, setBulk] = React.useState<BulkGradeState | null>(null);

  const bulkCandidates = React.useCallback((s: SessionData): BulkItem[] => {
    const items: BulkItem[] = [];
    for (const q of s.questions) {
      // My Content written answers are never AI-graded: grading would
      // send the private question and answer to an AI provider.
      if (q.sourceUid === "osler.my-content") continue;
      const draft = s.writtenDrafts[q.id];
      const answer = (draft?.text ?? "").trim();
      // Only an answer that exists can be graded. A blank written item is not a
      // failure of the batch, it is simply not a candidate.
      if (!answer) continue;
      if (!q.rubric?.length && q.correct >= 0) continue;
      items.push({
        id: q.id,
        question: q.stem,
        modelAnswer: q.modelAnswer,
        rubric: rubricText(q.rubric),
        userAnswer: answer,
      });
    }
    return items;
  }, []);

  const startBulkGrade = React.useCallback(
    async (regrade: boolean) => {
      const s = sessionRef.current;
      if (!s) return;
      const all = bulkCandidates(s);
      const targets = regrade ? all : all.filter((item) => !s.writtenDrafts[item.id]?.evaluation);
      const rows: BulkGradeState["rows"] = targets.map((item) => ({ id: item.id, state: "waiting" }));
      if (targets.length === 0) {
        setBulk({ status: "done", graded: 0, total: 0, misses: [], rows: [], ignored: [] });
        return;
      }
      const controller = new AbortController();
      bulkAbortRef.current = controller;
      setBulk({ status: "running", graded: 0, total: targets.length, misses: [], rows, ignored: [] });

      const result = await gradePack({
        items: targets,
        mode: quizSettingsStore.getSync().writtenGradeMode ?? "decisions",
        signal: controller.signal,
        onVerdict: (verdict) => {
          setSession((prev) => {
            if (!prev) return prev;
            const draft = prev.writtenDrafts[verdict.id] ?? { text: "", rubricChecked: [], submitted: false };
            return {
              ...prev,
              writtenDrafts: { ...prev.writtenDrafts, [verdict.id]: { ...draft, submitted: true, evaluation: verdict.evaluation } },
            };
          });
          setBulk((b) =>
            b
              ? {
                  ...b,
                  graded: b.graded + 1,
                  rows: b.rows.map((row) =>
                    row.id === verdict.id ? { ...row, state: verdict.evaluation.passed ? "passed" : "revision" } : row,
                  ),
                }
              : b,
          );
        },
        onProgress: (progress) => {
          setBulk((b) =>
            b
              ? {
                  ...b,
                  graded: progress.done,
                  misses: progress.misses,
                  rows: b.rows.map((row) => {
                    const miss = progress.misses.find((m) => m.id === row.id);
                    return miss && row.state === "waiting" ? { ...row, state: "failed", reason: miss.reason } : row;
                  }),
                }
              : b,
          );
        },
      });

      setBulk((b) => (b ? { ...b, status: "done", graded: result.graded, misses: result.misses, ignored: result.ignored } : b));
      bulkAbortRef.current = null;
    },
    [bulkCandidates],
  );

  const stopBulkGrade = React.useCallback(() => {
    bulkAbortRef.current?.abort();
  }, []);

  /**
   * Keep the finished record in step with the marks.
   *
   * A sitting that is over is not autosaved: endSession() wrote the record and
   * cleared the active one, and persistLiveSession() refuses anything with
   * completedAt set. So a verdict landed from the summary would live only on the
   * screen - gone on a reload of the summary, and never in the record the
   * tracker and Previous Tests read. Writing it here, once the state carrying
   * the verdicts has rendered, is the same path the flag toggle on a finished
   * sitting already takes.
   */
  React.useEffect(() => {
    const s = sessionRef.current;
    if (!bulk || !s || s.examAttempt || s.isReview || !s.completedAt) return;
    saveSession(s);
  }, [bulk]);


  // ── Pause bookkeeping — one writer, one place ───────────────────────
  // Pausing stamps the pause instant onto the session (persisted, so a hard
  // refresh mid-pause keeps the frozen countdown and still credits the pause
  // back). Resuming credits that stretch to every question timer it
  // overlapped, to the session's pause total, and to the timed-exam deadline —
  // so the countdown, the elapsed clock, per-question pacing, and the reported
  // durations all agree. Nothing else may touch these three fields.
  const setExamPaused = React.useCallback((paused: boolean) => {
    const s = sessionRef.current;
    if (!s || s.isReview) return;
    const now = Date.now();
    if (paused) {
      setSession((cur) =>
        cur && !cur.examPaused
          ? { ...cur, examPaused: true, pauseStartedAt: cur.pauseStartedAt ?? now }
          : cur
      );
      return;
    }
    if (!s.examPaused) return;
    const start = s.pauseStartedAt ?? null;
    const pausedFor = start != null ? Math.max(0, now - start) : 0;
    // Credit only the overlap: navigating while paused must never misattribute
    // a paused stretch to a question that was opened afterwards.
    for (const timer of Object.values(qTimersRef.current)) {
      const overlap = start != null ? now - Math.max(start, timer.start) : 0;
      if (overlap > 0) timer.pausedMs += overlap;
    }
    // A pause is not an idle gap — the resume click must not double-charge it.
    lastActivityRef.current = now;
    setSession((cur) =>
      cur
        ? {
            ...cur,
            examPaused: false,
            pauseStartedAt: undefined,
            pausedMs: (cur.pausedMs ?? 0) + pausedFor,
            timeEndsAt: cur.timeEndsAt != null ? cur.timeEndsAt + pausedFor : undefined,
          }
        : cur
    );
  }, []);

  // Timed mode: freeze the question the user just LEFT. Selection freezes the
  // current one when it's answered (onSelect below); this covers unanswered
  // questions (and written drafts, which have no onSelect) so a question's
  // "time spent" is the time spent on IT — never the rest-of-exam wall clock
  // since first viewing it.
  const timedPrevRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    const s = sessionRef.current;
    const prev = timedPrevRef.current;
    timedPrevRef.current = s ? s.current : null;
    if (prev == null || prev === s?.current) return;
    if (!s || s.mode !== "timed" || s.isReview || s.completedAt) return;
    freezeQuestionTime(prev);
  }, [session]);

  // A fresh sessionId (start, restart, tracker relaunch) starts its
  // per-question timers from scratch — index-keyed timers for the OLD
  // questions must never leak into the new pool, or its first question
  // inherits the previous attempt's elapsed time.
  const sessionIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const id = session?.sessionId ?? null;
    if (sessionIdRef.current === id) return;
    sessionIdRef.current = id;
    if (id == null) return;
    qTimersRef.current = {};
    timedPrevRef.current = null;
  }, [session?.sessionId]);

  // Track whether this component instance has ever owned a live session.
  // The auto-save effect must NOT clear the active record on initial mount
  // (when `session` starts null) — otherwise a session saved via "Save &
  // exit" or still in-flight from a refresh gets wiped from IDB before the
  // restore effect can pick it up. Only clear when we actually transition
  // out of a session we owned (endSession / exitToHome / discard).
  const hadSessionRef = React.useRef(false);

  // ── Exam autosave bridge ──────────────────────────────────────────────
  // Exam sessions never touch the local sessions store — their persistence
  // lives in ActiveExamState (exams.ts, survives refresh) plus the worker's
  // autosave endpoint (server-side truth). pushExamProgress mirrors the live
  // session into both; persistLiveSession routes each save site to the right
  // store. The 20s throttle keeps the worker's autosave row-write cost low.
  const examStateRef = React.useRef<ActiveExamState | null>(null);
  const examPushAtRef = React.useRef(0);
  // Last answers payload the worker ACKed (or is currently sending), keyed by
  // attempt. The 5s periodic persist + 20s throttle used to PUT the identical
  // answers every 20s for as long as the student sat thinking, and the
  // hide/pagehide/beforeunload handlers each force-sent the same payload
  // again — every one a Worker request and a billed D1 row write. An
  // unchanged payload is skipped entirely; a failed send clears the marker
  // so the next tick retries instead of believing a save that never landed.
  const examPushedRef = React.useRef<{ attemptId: string; payload: string } | null>(null);
  /** Set once the worker has closed this attempt (409 submitted, or 410 past
   *  the deadline). After that there is nothing left to autosave, and the
   *  hand-over to the result page must happen exactly once. */
  const examClosedRef = React.useRef(false);

  /** The attempt is over on the server: submitted, or the deadline sweep
   *  already graded the saved answers. Both leave a result behind, so stop the
   *  runner, drop the local copy (Resume must not offer a dead attempt) and
   *  land the student on that result. Returns false for a retryable failure,
   *  which the caller reports its own way. */
  const handleExamWriteClosed = React.useCallback(
    (error: unknown, ref: { examId: string; attemptId: string }): boolean => {
      const outcome = classifyExamWriteFailure(
        error instanceof CloudApiError ? error.status : undefined,
        error instanceof CloudApiError ? error.code : undefined,
      );
      if (outcome === "retryable") return false;
      if (examClosedRef.current) return true;
      examClosedRef.current = true;
      haptic("error");
      examStateRef.current = null;
      void clearActiveExam();
      sessions.clearActive();
      hadSessionRef.current = false;
      setSession(null);
      setMode("home");
      // A hidden tab is closing or backgrounded (pagehide / beforeunload fire
      // an autosave). Clearing the dead attempt is still right, but navigating
      // and toasting out from under an unloading page is not: the hub re-pulls
      // when the student comes back and renders the state the exam is in.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return true;
      const expired = outcome === "deadline_passed";
      toast({
        title: t(expired ? "exam.errors.deadlinePassedTitle" : "exam.errors.alreadySubmittedTitle"),
        description: t(expired ? "exam.errors.deadlinePassedBody" : "exam.errors.alreadySubmittedBody"),
      });
      navigate("qbank", { exam: ref.examId, attempt: ref.attemptId });
      return true;
    },
    [navigate, t],
  );

  const pushExamProgress = React.useCallback((force = false) => {
    const s = sessionRef.current;
    const base = examStateRef.current;
    if (!s?.examAttempt || !base || examClosedRef.current) return;
    const state = examSessionToState(s, base);
    examStateRef.current = state;
    void saveActiveExam(state);
    const answers = examAnswersFromSession(s);
    const payload = JSON.stringify(answers);
    const pushed = examPushedRef.current;
    if (pushed && pushed.attemptId === s.examAttempt.attemptId && pushed.payload === payload) return;
    const now = Date.now();
    if (!force && now - examPushAtRef.current < examPushIntervalMs(s.examAttempt.deadlineAt, now)) return;
    examPushAtRef.current = now;
    examPushedRef.current = { attemptId: s.examAttempt.attemptId, payload };
    // A rejected autosave is not noise: 409/410 mean the worker has closed the
    // attempt and the answers being typed are no longer being saved anywhere.
    void saveExamProgress(s.examAttempt.examId, s.examAttempt.attemptId, answers).catch(
      (error: unknown) => {
        // Never landed: forget the marker (unless a newer payload already
        // replaced it) so the next persist tick re-sends these answers.
        if (examPushedRef.current?.payload === payload) examPushedRef.current = null;
        handleExamWriteClosed(error, s.examAttempt!);
      },
    );
  }, [handleExamWriteClosed]);

  const persistLiveSession = React.useCallback((s: SessionData | null, force = false) => {
    if (!s || s.isReview || s.completedAt) return;
    if (s.examAttempt) pushExamProgress(force);
    else sessions.saveActive(s.d1Grading ? { ...s, d1Grading: undefined } : s);
  }, [pushExamProgress]);

  // Debounced save on state change
  React.useEffect(() => {
    if (session) {
      hadSessionRef.current = true;
    }
    if (!session || session.isReview || session.completedAt) {
      // "Save & exit" nulls the session on purpose — the active in-progress
      // record was already persisted before the navigation, so don't wipe it.
      if (!session && keepProgressOnExitRef.current) {
        keepProgressOnExitRef.current = false;
        return;
      }
      // Initial-mount guard: if we never owned a session in this component
      // instance, there is nothing to clear — wiping the active record here
      // would destroy a session saved by a previous mount (Save & exit,
      // refresh, or cross-tab resume). Only clear on a real transition out
      // of a live session we controlled.
      if (!session && !hadSessionRef.current) {
        return;
      }
      sessions.clearActive();
      if (!session) hadSessionRef.current = false;
      return;
    }
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(() => {
      persistLiveSession(session);
    }, 500);
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    };
  }, [session, persistLiveSession]);

  // Periodic backup save every 5 seconds
  React.useEffect(() => {
    const id = setInterval(() => {
      persistLiveSession(sessionRef.current);
    }, 5000);
    return () => clearInterval(id);
  }, [persistLiveSession]);

  // Force-save on tab close / browser refresh
  React.useEffect(() => {
    const handleBeforeUnload = () => {
      persistLiveSession(sessionRef.current, true);
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [persistLiveSession]);

  // Force-save on pagehide too — fires on iOS Safari and bfcache round-trips
  // where `beforeunload` is unreliable or suppressed entirely.
  React.useEffect(() => {
    const handlePageHide = () => {
      persistLiveSession(sessionRef.current, true);
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, [persistLiveSession]);

  // Save when tab goes hidden (app switch, tab switch, screen lock)
  React.useEffect(() => {
    const handleVisibility = () => {
      if (document.hidden) {
        persistLiveSession(sessionRef.current, true);
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [persistLiveSession]);

  // Save on unmount (client-side navigation away from /qbank). The handlers
  // above cover page unload and tab switching, but NONE of them fire on a
  // Next.js router push (e.g. clicking "Dashboard" in the nav while mid-quiz).
  // Without this, the latest answers could be lost if the user navigates
  // away within the 500ms debounce window. The empty dependency array means
  // the cleanup runs only on true unmount, not on every session state change.
  React.useEffect(() => {
    return () => {
      persistLiveSession(sessionRef.current, true);
    };
  }, [persistLiveSession]);

  // ── Restore active session from IndexedDB on mount ─────────────────
  // Only restores when no pack is selected via URL (activeItem is null),
  // so the startSession effect for URL packs is never overridden. An
  // explicit /qbank?resume=1 arrival overrides that rule and restores even
  // when a pack uid is present.
  const restoreBlockedRef = React.useRef(false);
  // Set by "Save & exit": the session state is cleared on purpose but the
  // active in-progress record stays in IndexedDB for later resumption.
  const keepProgressOnExitRef = React.useRef(false);

  // Cache lever: when a real pack session (re)starts, quietly ask the service
  // worker to precache the pack's data + images so resume stays snappy and
  // works offline. Custom-built sessions carry a "custom-" id and are skipped.
  const { precache: cachePrecache } = useContentCache();
  const precacheSessionPack = React.useCallback(
    async (itemId?: string, engine?: EngineType) => {
      if (!itemId || itemId.startsWith("custom-")) return;
      try {
        const node = await loadNodeByUid(itemId, engine);
        const urls = nodeUrls(node);
        if (urls.length > 0) cachePrecache(itemId, urls);
      } catch {
        // Non-fatal — the session still resumes from IndexedDB regardless.
      }
    },
    [cachePrecache],
  );

  // Restore an unfinished active session in place (shared by the mount
  // restore effect and the in-progress Resume actions in Tracker/Home).
  const resumeActiveSession = React.useCallback((saved?: SessionData | null) => {
    const candidate = saved ?? (sessions.getActive() as SessionData | null);
    // A timed session with no stored deadline cannot resume as timed: the
    // runner would count elapsed time with no expiry, which is an untimed exam
    // wearing a timed exam's label. Resume the attempt - the answers are real -
    // and say the clock is gone, rather than inventing a deadline.
    const decision = decideResume(candidate as SessionData | null);
    if (decision.resume && candidate) {
      if (decision.timerLost) {
        toast({ title: t("qbank.session.timerLost") });
      }
      restoreBlockedRef.current = true;
      keepProgressOnExitRef.current = false;
      // Clear the dismissed flag — the user is back in the quiz, so if they
      // navigate away again the auto-pop SHOULD fire (they didn't dismiss
      // it this time, they just left mid-quiz).
      clearSessionDismissed(candidate.sessionId);
      // The live ref is updated SYNCHRONOUSLY, before the state update
      // lands: the "no pack selected" reset effect below runs in the same
      // effect flush and reads the live session to decide whether a quiz is
      // running. With a stale closure it saw "no session" and wiped the
      // session this call had just restored — the resume deep-link landed
      // on the hub instead of the quiz.
      sessionRef.current = candidate;
      // A session saved mid-pause (or by a build that didn't stamp the pause
      // instant) resumes running: heal the stamp so the pause is credited from
      // here on instead of being silently folded into study time.
      setSession(
        candidate.examPaused && candidate.pauseStartedAt == null
          ? { ...candidate, pauseStartedAt: Date.now() }
          : candidate
      );
      setTestMode(candidate.mode);
      setMode("quiz");
      precacheSessionPack(candidate.itemId, candidate.engine);
      return true;
    }
    if (candidate) sessions.clearActive();
    return false;
  }, [precacheSessionPack]);

  React.useEffect(() => {
    if (mode !== "home" || session || ((uid || activeItem) && !forceResume)) {
      restoreBlockedRef.current = true;
      return;
    }
    // Suppress auto-restore for sessions the user explicitly dismissed via
    // "Save & exit" — they chose to leave, so landing on /qbank shouldn't
    // pull them back in. They can still resume from the dashboard card,
    // the tracker's "In progress" panel, or an explicit /qbank?resume=1
    // (forceResume bypasses this check). A non-dismissed active session
    // (e.g. the user navigated to /library mid-quiz and came back) DOES
    // auto-restore, preserving the original refresh-recovery behavior.
    if (!forceResume) {
      // An arrival that named its destination (?tab=tracker, a folder, an
      // exam result, a review) is an explicit choice: auto-restoring the
      // active session over it landed every such link back in the quiz -
      // the tracker deep link included, which is how the sheet flows timed
      // out waiting for a hub that was never going to paint. The resume
      // strip and the tracker's in-progress panel still offer the session.
      if (hasExplicitQbankDestination({
        tab,
        folder,
        examId: examFocus?.examId,
        reviewSessionId,
        retakeSessionId,
        examLaunch,
        myContentSpec,
      })) {
        restoreBlockedRef.current = true;
        return;
      }
      const activeRaw = sessions.getActive() as SessionData | null;
      if (activeRaw?.sessionId && isSessionDismissed(activeRaw.sessionId)) {
        restoreBlockedRef.current = true;
        return;
      }
    }
    restoreBlockedRef.current = false;
    const restore = () => {
      if (restoreBlockedRef.current) return;
      resumeActiveSession();
    };
    restore();
    const unsub = storage.onHydrated(restore);
    return unsub;
  }, [resumeActiveSession, forceResume]);

  // Cross-tab plumbing (P0-4): a pack picked from Content tab gets handed to
  // Create Test as `initialSourceUid`. The custom-session callback is
  // implemented here so Create Test / Tracker / Previous Tests can all
  // spin up a session from a built question pool without going through the
  // `activeItem`/`activeContent` effect.
  const [pendingCreateTestSourceUid, setPendingCreateTestSourceUid] =
    React.useState<string | null>(() => {
      const stored = readSession("osler_qbank_initial_source");
      if (!stored) return null;
      removeSession("osler_qbank_initial_source");
      return stored;
    });

  const handlePickForCreateTest = React.useCallback(
    (node: ContentTreeNode) => {
      setPendingCreateTestSourceUid(node.uid);
      setHomeTab("create");
    },
    [],
  );

  const startCustomSession = React.useCallback(
    async (pool: PoolQuestion[], meta: { title: string; engine: EngineType; mode?: TestMode; timerMinutes?: number; dismissAfterCorrect?: boolean; tagsFilter?: string[]; onlyMode?: OnlyMode; progressResolution?: ProgressResolution; autoBlocks?: AutoBlockRun; isReview?: boolean; savedDrafts?: Record<string, WrittenDraft>; savedRubricState?: Record<string, boolean[]>; savedAnswers?: Record<number, number>; savedMultiAnswers?: Record<number, number[]>; savedRevealed?: Record<number, boolean>; savedFlagged?: Record<number, boolean>; savedRatings?: Record<string, "easy" | "hard" | "unknown">; savedQuestionTimes?: Record<string, number>; savedHighlights?: Record<number, HighlightItem[]>; packLang?: string; current?: number }) => {
      if (pool.length === 0) return;
      const sessionId = `custom-${Date.now()}`;
      const totalTime = (meta.timerMinutes ?? pool.length) * 60;
      await archiveDisplacedActive();
      setSession({
        itemId: sessionId,
        itemTitle: meta.title,
        packLang: meta.packLang,
        engine: meta.engine,
        mode: meta.mode ?? testMode,
        questions: pool as SessionQuestion[],
        answers: meta.savedAnswers ?? {},
        multiAnswers: meta.savedMultiAnswers ?? {},
        revealed: meta.savedRevealed ?? {},
        flagged: meta.savedFlagged ?? {},
        current: Math.min(Math.max(meta.current ?? 0, 0), pool.length - 1),
        startedAt: Date.now(),
        examTimeRemaining: totalTime,
        timeEndsAt: (meta.mode ?? testMode) === "timed" ? Date.now() + totalTime * 1000 : undefined,
        examPaused: false,
        pausedMs: 0,
        sessionId,
        writtenDrafts: meta.savedDrafts ?? {},
        rubricState: meta.savedRubricState ?? {},
        ratings: meta.savedRatings ?? {},
        questionTimes: meta.savedQuestionTimes ?? {},
        highlights: meta.savedHighlights ?? {},
        strikethroughs: {},
        tagsFilter: meta.tagsFilter,
        onlyMode: meta.onlyMode,
        progressResolution: meta.progressResolution,
        dismissAfterCorrect: meta.dismissAfterCorrect,
        autoBlocks: meta.autoBlocks,
        isReview: meta.isReview,
      });
      setMode(meta.isReview ? "review" : "quiz");
    },
    [testMode],
  );

  // A released exam result opens through exactly the same review path a
  // Tracker session uses: fetch the result, map it to a pool + saved state,
  // then start a read-only session where every question is revealed.
  const reviewExamResult = React.useCallback(async (examId: string, attemptId: string) => {
    try {
      const result = await fetchExamAttemptResult(examId, attemptId);
      const review = examResultReviewSession(result, t);
      if (!review) return;
      void startCustomSession(review.pool, review.meta);
    } catch (e: unknown) {
      haptic("error");
      toast({ title: t("exam.result.loadError", { message: e instanceof Error ? e.message : String(e) }), variant: "destructive" });
    }
  }, [startCustomSession, t]);

  // /qbank?review=SESSION_ID or /qbank?retake=SESSION_ID — rebuild a saved
  // session's pool from its questionRefs and push it through the same
  // startCustomSession path used by the Tracker tab. Fires once when the
  // studio mounts with one of these params, then clears the URL so a refresh
  // doesn't replay the action. The `reviewSessionId` / `retakeSessionId`
  // props are read from the URL by the page component (see src/app/(app)/qbank/page.tsx).
  const consumedDeepLinkRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const targetId = reviewSessionId ?? retakeSessionId ?? null;
    if (!targetId) return;
    // Guard against StrictMode double-invoke + re-runs when unrelated state changes.
    if (consumedDeepLinkRef.current === targetId) return;
    consumedDeepLinkRef.current = targetId;
    const isReview = !!reviewSessionId;
    let cancelled = false;
    void (async () => {
      try {
        const s = sessions.get(targetId);
        if (!s) {
          toast({ title: t("qbank.review.noQuestions") });
          return;
        }
        const refs = s.questionRefs ?? [];
        const bySource = new Map<string, string[]>();
        if (refs.length > 0) {
          for (const r of refs) {
            const list = bySource.get(r.sourceUid) ?? [];
            list.push(r.id);
            bySource.set(r.sourceUid, list);
          }
        } else {
          bySource.set(s.packUid, []);
        }
        const pool: PoolQuestion[] = [];
        for (const [sourceUid, ids] of bySource.entries()) {
          if (sourceUid.startsWith("d1:")) {
            const byId = new Map((s.bankQuestions ?? []).map((q) => [q.id, q]));
            for (const id of ids) { const q = byId.get(id); if (q) pool.push(q); }
            continue;
          }
          try {
            const content = await loadContentByUid(sourceUid);
            let node: ContentTreeNode | undefined;
            try {
              node = await loadNodeByUid(sourceUid, content.type as EngineType);
            } catch {
              node = undefined;
            }
            const stamped = poolContentToQuestions(content, sourceUid, content.meta.title, node) as PoolQuestion[];
            if (ids.length === 0) pool.push(...stamped);
            else {
              const byId = new Map(stamped.map((q) => [q.id, q]));
              for (const id of ids) {
                const q = byId.get(id);
                if (q) pool.push(q);
              }
            }
          } catch (e) {
            console.warn(`[deep-link] Failed to load source ${sourceUid}:`, e);
          }
        }
        if (cancelled) return;
        if (isReview) {
          const finalPool = pool;
          if (finalPool.length === 0) {
            toast({ title: t("qbank.review.noQuestions") });
            return;
          }
          const meta: Parameters<typeof startCustomSession>[1] = {
            title: s.packTitle,
            engine: s.engine,
            mode: s.mode,
            isReview: true,
            savedDrafts: s.writtenDrafts,
            savedRubricState: s.rubricState,
          };
          const remapped = remapSessionIndexMaps(s, finalPool);
          meta.savedAnswers = remapped.answers;
          meta.savedMultiAnswers = remapped.multiAnswers;
          meta.savedRevealed = remapped.revealed;
          meta.savedFlagged = remapped.flagged;
          meta.savedRatings = s.ratings;
          meta.savedQuestionTimes = s.questionTimes;
          // Session-bound highlights replay with the session they belong to.
          meta.savedHighlights = remapped.highlights;
          await archiveDisplacedActive();
          startCustomSession(finalPool, meta);
        } else {
          // Retakes of completed sessions ask how to resolve wrong/flagged
          // progress (override vs accumulate) before starting — the choice
          // drives both the pool predicate and the session's record mode.
          setRetakeAsk({ session: s, pool });
        }
        // Clean the URL so a refresh doesn't replay the deep link.
        router.replace("/qbank");
      } catch (e) {
        console.error("[deep-link] Failed to load session", targetId, e);
        toast({ title: t("qbank.review.noQuestions") });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reviewSessionId, retakeSessionId]);

  // /qbank?myContent=<spec> — the My Content plugin hands its local
  // questions to the native player/core. Fires once, clears the URL so
  // a refresh does not replay it, and refuses when the plugin is known
  // disabled/uninstalled (offline, the device flag decides).
  const consumedMyContentRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!myContentSpec) return;
    if (consumedMyContentRef.current === myContentSpec) return;
    consumedMyContentRef.current = myContentSpec;
    let cancelled = false;
    void (async () => {
      try {
        const launch = await import("@plugins/my-content/src/launch");
        if (!(await launch.myContentEnabled())) {
          if (!cancelled) toast({ title: t("myContent.disabled") });
          return;
        }
        const pool = await launch.buildMyContentPool(myContentSpec, t("myContent.title"));
        if (cancelled) return;
        if (pool.length === 0) {
          toast({ title: t("myContent.noQuestions") });
          return;
        }
        await archiveDisplacedActive();
        await startCustomSession(pool, {
          title: t("myContent.title"),
          engine: "mixed",
          mode: "tutor",
        });
      } catch (e) {
        console.error("[my-content] launch failed", e);
        if (!cancelled) toast({ title: t("myContent.failed"), variant: "destructive" });
      } finally {
        if (!cancelled) router.replace("/qbank");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [myContentSpec]);

  // The runner the user actually has mounted. The router picks between the
  // Osler view and the UrWorld view from this same reactive value, so reading
  // it here keeps end-of-test handling in step with what is on screen; a store
  // read can be a beat ahead of the mounted tree.
  const { settings: interfaceSettings } = useQuizSettings();

  // Tools state (calculator, lab values, article modal, AI, quiz settings, notes)
  const [calculatorOpen, setCalculatorOpen] = React.useState(false);
  // Installed scientific-calculator plugin: the session calculator
  // button opens its floating widget instead of the built-in modal.
  const calculatorInstall = useCalculatorInstall();
  const toggleCalculator = React.useCallback(() => {
    if (calculatorInstall) {
      toggleCalculatorWidget();
    } else {
      setCalculatorOpen((o) => !o);
    }
  }, [calculatorInstall]);
  React.useEffect(() => {
    if (!calculatorInstall) return;
    const onState = (e: Event) => setCalculatorOpen((e as CustomEvent).detail === true);
    window.addEventListener(CALCULATOR_OPEN_STATE_EVENT, onState);
    return () => window.removeEventListener(CALCULATOR_OPEN_STATE_EVENT, onState);
  }, [calculatorInstall]);
  // Retake resolution popup — pending deep-link retake awaiting the user's
  // override/accumulate choice. The pool is prebuilt (source packs already
  // loaded); confirming applies the chosen predicate and starts the session.
  const [retakeAsk, setRetakeAsk] = React.useState<{ session: SavedSession; pool: PoolQuestion[] } | null>(null);
  const [retakeResolution, setRetakeResolution] = React.useState<ProgressResolution>(
    quizSettingsStore.getSync().progressResolution ?? "override"
  );
  const [retakeRemember, setRetakeRemember] = React.useState(true);
  const confirmRetake = async () => {
    const ask = retakeAsk;
    if (!ask) return;
    setRetakeAsk(null);
    if (retakeRemember) void quizSettingsStore.save({ progressResolution: retakeResolution });
    // A tutor retake keeps the bank key for instant feedback; a timed
    // retake goes back to key-stripped. Either way the source rate resets,
    // so the new sitting's answers still record on the server.
    const finalPool = filterPoolByProgress(
      ask.pool.map((q) => q.d1BankId
        ? ask.session.mode === "tutor"
          ? { ...q, d1SourceRate: undefined }
          : { ...q, correct: -1, correctOptions: undefined, explanation: "", d1SourceRate: undefined }
        : q),
      "wrong", undefined, retakeResolution,
    );
    if (finalPool.length === 0) {
      toast({ title: t("qbank.review.noQuestions") });
      return;
    }
    await archiveDisplacedActive();
    startCustomSession(finalPool, {
      title: `${ask.session.packTitle} — ${t("qbank.review.retakeWrong")}`,
      engine: ask.session.engine,
      mode: ask.session.mode,
      onlyMode: "wrong",
      progressResolution: retakeResolution,
      savedDrafts: ask.session.writtenDrafts,
      savedRubricState: ask.session.rubricState,
    });
  };
  const [labValuesOpen, setLabValuesOpen] = React.useState(false);
  const [articleModalId, setArticleModalId] = React.useState<string | null>(null);
  const [aiAssistantOpen, setAiAssistantOpen] = React.useState(false);
  const [quizSettingsOpen, setQuizSettingsOpen] = React.useState(false);
  const timedExamActive = session?.mode === "timed" && !session.isReview;

  React.useEffect(() => {
    if (timedExamActive) {
      setAiAssistantOpen(false);
      setArticleModalId(null);
    }
  }, [timedExamActive]);
  // The AI assistant receives the current question as context; a My
  // Content question must never be sent to an AI provider, so the
  // panel closes (and cannot reopen — quiz-view hides its buttons)
  // while one is current.
  const currentIsMyContent = session?.questions[session.current]?.sourceUid === "osler.my-content";
  React.useEffect(() => {
    if (currentIsMyContent) setAiAssistantOpen(false);
  }, [currentIsMyContent]);
  const [notesOpen, setNotesOpen] = React.useState(false);
  React.useEffect(() => {
    if (timedExamActive) setNotesOpen(false);
  }, [timedExamActive]);
  // Pause lock: parent panels paint above the runner's overlay, so any of
  // them left open is unlimited AI/notes/article/lab time with the clock
  // frozen. Force-close every panel on pause (they do not restore on
  // resume — reopening is one tap, and a restored AI panel would also
  // re-focus its input over the resumed question).
  const sessionPaused = !!session?.examPaused;
  React.useEffect(() => {
    if (!sessionPaused) return;
    setCalculatorOpen(false);
    setLabValuesOpen(false);
    setArticleModalId(null);
    setAiAssistantOpen(false);
    setQuizSettingsOpen(false);
    setNotesOpen(false);
  }, [sessionPaused]);
  // Incremented to request "create a note now" from the qbank.notesNew
  // shortcut — NotesPanel consumes it via its `createSignal` prop.
  const [notesCreateSeq, setNotesCreateSeq] = React.useState(0);
  const [exitConfirmOpen, setExitConfirmOpen] = React.useState(false);
  const [finishConfirmOpen, setFinishConfirmOpen] = React.useState(false);
  const [navOpenMobile, setNavOpenMobile] = React.useState(false);
  // null = still loading. The picker must not read the initial empty
  // tree as "no articles available" while the library fetch is in flight.
  const [articleTree, setArticleTree] = React.useState<ContentTreeNode[] | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const tree = await loadArticleTree();
        if (cancelled) return;
        // Paint from the manifest first, like the Library hub does.
        // listAllArticles() fetches every article body leaf by leaf to
        // read frontmatter titles, so awaiting it before showing
        // anything left the picker on its loading state long after the
        // manifest (folders + file names) had already arrived. The
        // enriched tree replaces the manifest one when it lands; a
        // failed enrichment keeps the usable manifest tree on screen.
        setArticleTree(buildArticleDisplayTree(tree, articlesFromManifestTree(tree)));
        const all = await listAllArticles();
        if (!cancelled) setArticleTree(buildArticleDisplayTree(tree, all));
      } catch {
        if (!cancelled) setArticleTree((prev) => prev ?? []);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const startSession = React.useCallback(
    async (
      item: ContentTreeNode,
      content: AnyContent,
      options: { maxQuestions?: number; order?: SessionOrder; mode?: SessionMode; timerMinutes?: number; onlyMode?: OnlyMode; progressResolution?: ProgressResolution; chapters?: string[]; questionType?: "all" | "mcq" | "written"; difficulty?: "all" | "easy" | "medium" | "hard"; autoBlocks?: boolean; focus?: { itemId: string | null; index: number | null } } = {},
    ) => {
      let questions = contentToQuestions(content, item.uid, item.title, item);
      if (questions.length === 0) return;
      const sessionMode = options.mode ?? testMode;
      // Apply chapter filter before progress filter.
      if (options.chapters && options.chapters.length > 0) {
        const filtered = filterPoolByChapters(questions as PoolQuestion[], options.chapters);
        if (filtered.length > 0) questions = filtered as typeof questions;
      }
      // Apply question type filter.
      if (options.questionType && options.questionType !== "all") {
        questions = filterPoolByQuestionType(questions as PoolQuestion[], options.questionType) as typeof questions;
      }
      // Apply difficulty filter.
      if (options.difficulty && options.difficulty !== "all") {
        questions = filterPoolByDifficulty(questions as PoolQuestion[], options.difficulty) as typeof questions;
      }
      // Apply selected progress categories as a union before picking.
      // Pass the pack uid as fallbackUid so single-pack paths (where
      // sourceUid may not be stamped on every question) still resolve
      // progress records correctly. Empty results remain empty so filtered
      // sessions never silently repeat questions outside the selection.
      if (options.onlyMode && options.onlyMode !== "all") {
        const filtered = filterPoolByProgress(questions as PoolQuestion[], options.onlyMode, item.uid, options.progressResolution);
        if (filtered.length === 0) {
          toast({ title: t("qbank.create.filterEmptyTitle"), description: t("qbank.create.filterEmptyDesc") });
          return;
        }
        questions = filtered as typeof questions;
      }
      if (options.maxQuestions && options.maxQuestions > 0 && options.maxQuestions < questions.length) {
        questions = pickQuestions(questions, options.maxQuestions, options.order ?? "sequential");
      }
      // Where a search hit wants the runner to open. Resolved against the FINAL
      // pool (after every filter), because a filtered session may not contain
      // the question at all - in which case the jump is dropped rather than
      // landing the student on a neighbour (see lib/osler/qbank/jump.ts).
      const focusIndex = options.focus ? questionJumpIndex(questions as PoolQuestion[], options.focus) : null;
      const totalTime = (options.timerMinutes ?? questions.length) * 60;
      const sessionId = `${item.uid}-${Date.now()}`;

      // Resume-aware: if an unfinished active session exists for the SAME
      // pack and question set, restore it instead of silently restarting —
      // this is what makes a hard refresh on /qbank?uid=<pack> mid-session
      // resume exactly where you left off. Custom pools bypass this (their
      // itemId is `custom-<ts>` so the match below never fires).
      let active: SessionData | null = null;
      try {
        active = (await sessions.getActiveFromDb()) as SessionData | null;
        if (
          active &&
          active.sessionId &&
          active.itemId === item.uid &&
          !active.completedAt &&
          !active.isReview &&
          Array.isArray(active.questions) &&
          active.questions.length === questions.length &&
          active.questions[0]?.id === questions[0]?.id &&
          // Staleness check: discard if older than 7 days
          Date.now() - (active.startedAt ?? 0) < 7 * 24 * 60 * 60 * 1000
        ) {
          restoreBlockedRef.current = true;
          // An explicit jump outranks the saved position: the student asked for
          // THIS question, and resuming them three questions earlier would look
          // like the click did nothing.
          setSession(focusIndex != null ? { ...active, current: focusIndex } : active);
          setTestMode(active.mode);
          setMode("quiz");
          precacheSessionPack(active.itemId, active.engine);
          return;
        }
      } catch {}

      // The active record couldn't be resumed (different pack / different
      // question set). Preserve it as a saved session before the fresh session
      // overwrites it — a mid-session hard refresh on /qbank?uid=<other> (or
      // starting another pack from the hub) must never silently destroy the
      // in-progress progress. Stale and review sessions are skipped.
      await archiveDisplacedActive();

      setSession({
        itemId: item.uid,
        itemTitle: item.title,
        packLang: item.lang,
        engine: item.type,
        mode: sessionMode,
        questions,
        answers: {},
        multiAnswers: {},
        revealed: {},
        flagged: {},
        current: focusIndex ?? 0,
        startedAt: Date.now(),
        examTimeRemaining: totalTime,
        timeEndsAt: sessionMode === "timed" ? Date.now() + totalTime * 1000 : undefined,
        examPaused: false,
        pausedMs: 0,
        sessionId,
        writtenDrafts: {},
        rubricState: {},
        ratings: {},
        questionTimes: {},
        highlights: {},
        strikethroughs: {},
        autoBlocks: options.autoBlocks
          ? (() => {
              let blockPool = poolContentToQuestions(content, item.uid, item.title, item);
              if (options.questionType && options.questionType !== "all") {
                blockPool = filterPoolByQuestionType(blockPool, options.questionType);
              }
              if (options.difficulty && options.difficulty !== "all") {
                blockPool = filterPoolByDifficulty(blockPool, options.difficulty);
              }
              if (options.onlyMode && options.onlyMode !== "all") {
                blockPool = filterPoolByProgress(blockPool, options.onlyMode, item.uid, options.progressResolution);
              }
              const allChapters = getChapters(content);
              const chs = options.onlyMode && options.onlyMode !== "all"
                ? allChapters.filter((chapter) => filterPoolByChapters(blockPool, [chapter.id]).length > 0)
                : allChapters;
              const chapterIds = chs.map((c) => c.id);
              const startedIdx = options.chapters && options.chapters.length > 0
                ? Math.max(0, chapterIds.indexOf(options.chapters[0]))
                : 0;
              return {
                chapterIds,
                titles: chs.map((c) => c.title),
                index: startedIdx,
                mode: sessionMode,
                order: options.order ?? "sequential",
                onlyMode: options.onlyMode,
                progressResolution: options.progressResolution,
                questionType: options.questionType,
                difficulty: options.difficulty,
                // Every block in the run plays under the same timer the entry
                // block committed — without it a next block would silently
                // recompute the default (question-count minutes).
                timerMinutes: sessionMode === "timed" ? (options.timerMinutes ?? questions.length) : undefined,
              };
            })()
          : undefined,
      });
      setMode("quiz");
      precacheSessionPack(item.uid, item.type);
    },
    [testMode, precacheSessionPack]
  );

  // First-time entry uses a shared launch dialog for quiz and bank packs.
  // The bank dialog adds session sizing and can hand off to the advanced
  // Create tab without losing the selected source.
  //
  // IMPORTANT: this effect must only re-run when the *pack identity*
  // (activeItem/activeContent) changes — NOT on every `session`/`mode`
  // change. `session` gets a new object reference on every quiz
  // interaction (selecting an answer, pausing, flagging, navigating
  // questions...). If it were a dependency here, each of those
  // interactions would re-trigger this effect while activeItem/activeContent
  // are still set, falling through to `startSession(...)` again — silently
  // restoring a stale auto-saved copy (or a completely unrelated pack's
  // session, e.g. one left over from launching a custom session while a
  // pack was still open) and clobbering whatever the user just did. That's
  // what made pause/select/exit/custom-sessions appear broken. `mode` and
  // `session` are only read here, never watched.
  React.useEffect(() => {
    if (activeItem && activeContent) {
      if ((activeContent.type === "quiz" || activeContent.type === "bank" || activeContent.type === "written" || activeContent.type === "mixed") && !session && mode === "home") {
        if (question) {
          // A search hit names one question, so the pack opens on it rather
          // than on the launch dialog: the student already made the choice the
          // dialog would ask for.
          if (startPromptUid !== activeItem.uid) setStartPromptUid(activeItem.uid);
          startSession(activeItem, activeContent, { focus: { itemId: question, index: null } });
          return;
        }
        if (startPromptUid !== activeItem.uid) {
          setStartPromptUid(activeItem.uid);
          setStartDialogOpen(true);
        }
        return;
      }
      if (session || mode !== "home") return;
      const limit = pendingQuestionLimitRef.current;
      pendingQuestionLimitRef.current = 0;
      startSession(activeItem, activeContent, { maxQuestions: limit || undefined });
    } else if (!activeItem) {
      // Android/browser back just dropped ?uid while a guardable quiz runs:
      // keep the session mounted and let the back-press guard open the exit
      // dialog (below). Wiping here would quit directly — exactly what the
      // guard exists to prevent. "Stay" walks history forward to restore the
      // uid; Save/Discard run the normal exit flows on the already-clean URL.
      //
      // The live session is read from the REF, not from this effect's
      // closure: `session`/`mode` are deliberately not dependencies (the
      // effect must not re-run on every answer), so the closure is stale by
      // the time the effect runs — and in the same flush the restore effect
      // above may have just restored a session that this branch would then
      // wipe, dropping the user on the hub instead of the quiz.
      const liveSession = sessionRef.current;
      if (liveSession && !liveSession.completedAt && !liveSession.isReview) {
        return;
      }
      // Reset unconditionally on `!activeItem` (not gated on `mode`) — by
      // the time the URL actually drops `uid`, `exitToHome` has usually
      // already set mode to "home" synchronously, so a `mode !== "home"`
      // guard here would never run and `startPromptUid` would stay stale,
      // permanently blocking the launch dialog from reopening if the user
      // navigates back to the same pack later. These setters are all
      // idempotent no-ops when already at their reset values.
      setMode("home");
      setSession(null);
      setStartDialogOpen(false);
      setStartPromptUid(null);
    }
  }, [activeItem?.uid, activeContent?.meta.uid, activeContent?.type, startPromptUid, startSession, question]);

  // ── Exam launch ───────────────────────────────────────────────────────
  // /qbank?examLaunch=1 — restore the locally persisted exam attempt and run
  // it through the standard quiz engine. Runs once per mount (firedRef), so
  // re-renders can't re-launch. The attempt's server clock, autosave, and
  // submit all ride on the exam bridge above; nothing else in the studio
  // needs to know the session is an exam.
  const examLaunchFiredRef = React.useRef(false);
  React.useEffect(() => {
    if (!examLaunch) {
      examLaunchFiredRef.current = false;
      return;
    }
    if (examLaunchFiredRef.current) return;
    examLaunchFiredRef.current = true;
    void loadActiveExam().then((state) => {
      if (!state || state.questions.length === 0) {
        setHomeTab("exams");
        return;
      }
      examStateRef.current = state;
      setSession(examSessionFromState(state));
      setMode("quiz");
    });
  }, [examLaunch, navigate]);

  const startExamSession = React.useCallback((state: ActiveExamState) => {
    examStateRef.current = state;
    examLaunchFiredRef.current = true;
    setSession(examSessionFromState(state));
    setMode("quiz");
  }, []);

  const handleStartPrompt = React.useCallback((options: SessionStartOptions) => {
    if (!activeItem || !activeContent) return;
    setTestMode(options.mode);
    setStartDialogOpen(false);
    // Quiz packs now carry the progress picker (they used to be hidden), so
    // the launch must honor it — otherwise picking "Wrong only" on a quiz
    // would silently start the full pool anyway.
    startSession(activeItem, activeContent, {
      maxQuestions: options.questionCount,
      order: options.order,
      mode: options.mode,
      timerMinutes: options.timerMinutes,
      onlyMode: options.onlyMode ?? "all",
      progressResolution: options.progressResolution,
      chapters: options.chapters,
      questionType: options.questionType,
      difficulty: options.difficulty,
      autoBlocks: options.autoBlocks,
    });
  }, [activeContent, activeItem, startSession]);

  const openBankMoreOptions = React.useCallback(() => {
    if (!activeItem) return;
    haptic("selection");
    setStartDialogOpen(false);
    setStartPromptUid(activeItem.uid);
    try {
      writeSession("osler_qbank_initial_tab", "create");
      writeSession("osler_qbank_initial_source", activeItem.uid);
    } catch {}
    setPendingCreateTestSourceUid(activeItem.uid);
    setHomeTab("create");
    setMode("home");
    navigate("qbank");
  }, [activeItem, navigate]);

  // Bank a finished timed attempt into per-question progress records. The
  // timed flow blocks per-question reveals (and therefore the reveal-path
  // recordAnswer), so a timed session reached the tracker (session record)
  // while the daily activity and recent activity cards — both built from
  // progress: records — never counted it. Written prompts are skipped: they
  // grade later (rubric / AI evaluation), not at finish. The completedAt
  // guard at the call site keeps a timer-expiry + manual-finish race from
  // recording each answer twice.
  const recordTimedAnswers = (s: SessionData) => {
    for (let i = 0; i < s.questions.length; i++) {
      const q = s.questions[i];
      const picked = q?.multiple ? multiSelectAnswer(s, i) : [s.answers[i]].filter((v) => v !== undefined);
      if (!q || q.correct < 0 || picked.length === 0) continue;
      // P2-5 chain, same as recordAnswer: real source pack, then the
      // single-pack path, then the session item id (legacy).
      const uid = q.sourceUid ?? activeItem?.uid ?? s.itemId;
      if (!uid) continue;
      const correct = q.multiple ? multiSelectScore(s, q, i) >= 0.5 : picked[0] === q.correct;
      storage.recordAnswer(uid, q.id, "quiz", {
        selected: picked[0],
        correct,
        flagged: !!s.flagged[i],
        dismissed: !!s.dismissAfterCorrect && correct,
        // Frozen committed time, else the ref-timer's live elapsed. The
        // questionTimes fallback covers a mid-exam refresh: qTimersRef dies
        // with the mount, but the commit-time stamps auto-saved before it.
        timeMs: stampQuestionTime(i, q) ?? readQuestionTimeMs(s.questionTimes, q) ?? undefined,
        tags: q.tags,
        difficulty: q.difficulty,
        answeredVersion: answeredAtVersion(uid),
      });
      // Peer stats, same as the reveal path — endSession flushes the buffer
      // right after this, and the worker dedupes per contributor.
      if (!q.d1BankId && uid !== "osler.my-content") picked.forEach((choice) => queueChoiceStat(uid, q.id, choice, q.choices.length));
    }
    force();
  };

  // ── Exam submit ────────────────────────────────────────────────────────
  // Exam sessions bypass the local endSession machinery entirely: the worker
  // grades, the attempt state is cleared, and the student lands on the exam's
  // result page. On a retryable failure the session stays live — the student
  // can retry End test, and the deadline sweep force-submits the saved
  // answers. On 409/410 the attempt is already closed server-side, so there is
  // a result waiting and no retry to offer.
  const examSubmitInFlightRef = React.useRef(false);
  const finishExamAttempt = React.useCallback(async (s: SessionData, auto: boolean) => {
    const ref = s.examAttempt!;
    // A double tap on End test, or the countdown firing while a confirmed
    // submit is still in flight, must not submit twice: the second request
    // comes back 409 and would paint an error over a successful hand-in.
    if (examSubmitInFlightRef.current) return;
    examSubmitInFlightRef.current = true;
    try {
      await submitExamAttempt(ref.examId, ref.attemptId, examAnswersFromSession(s));
      examStateRef.current = null;
      void clearActiveExam();
      sessions.clearActive();
      hadSessionRef.current = false;
      if (auto) toast({ title: t("exam.submitted.autoTitle"), description: t("exam.submitted.body") });
      setSession(null);
      setMode("home");
      navigate("qbank", { exam: ref.examId, attempt: ref.attemptId });
    } catch (error) {
      if (!handleExamWriteClosed(error, ref)) {
        toast({ title: t("exam.runner.submitErrorTitle"), variant: "destructive" });
      }
    } finally {
      examSubmitInFlightRef.current = false;
    }
  }, [handleExamWriteClosed, navigate, t]);

  // D1 bank answers are graded and recorded by the server in every mode.
  // A timed sitting is key-stripped, so the verdict (correct set,
  // explanation, source rate) patches in only when it lands; a tutor
  // sitting already carries the key, so the reveal is instant and this
  // round-trip only records the answer and patches the source rate in.
  // Either way every normal quiz-view/results surface works unchanged.
  // Grading merges into the live session
  // (never a stale snapshot), is guarded per question against duplicate
  // submits — the answer endpoint records every call — and keeps partial
  // successes, so a retry only re-grades what actually failed. A question
  // withdrawn mid-test (404) is revealed ungraded instead of blocking the
  // finish forever.
  const d1GradingRef = React.useRef<Set<string>>(new Set());
  const recordAnswerRef = React.useRef<(idx: number, q: SessionQuestion, s?: SessionData) => void>(() => {});
  const gradeD1Questions = React.useCallback(
    async (s: SessionData, indices: number[]): Promise<{ session: SessionData; failed: number }> => {
      const todo = indices.filter((idx) => !d1GradingRef.current.has(`${s.sessionId}:${idx}`));
      todo.forEach((idx) => d1GradingRef.current.add(`${s.sessionId}:${idx}`));
      // Instant feedback: the tap itself paints the grading state, so a
      // server-graded answer never feels like the tap was swallowed while
      // the verdict round-trips. Merged functionally so the just-tapped
      // answer (queued in the same tick) is never clobbered.
      if (todo.length > 0) {
        setSession((live) => {
          if (!live || live.sessionId !== s.sessionId) return live;
          const d1Grading = { ...live.d1Grading };
          const revealed = { ...live.revealed };
          todo.forEach((idx) => {
            d1Grading[idx] = true;
            // Tutor key already in hand: feedback paints now, not when the
            // recording round-trip lands.
            if (live.questions[idx]?.correct >= 0) revealed[idx] = true;
          });
          return { ...live, d1Grading, revealed };
        });
      }
      try {
        const settled = await Promise.allSettled(
          todo.map(async (idx) => {
            const q = s.questions[idx];
            const chosen = q.multiple ? multiSelectAnswer(s, idx) : [s.answers[idx]].filter((v) => v !== undefined);
            const result = await answerD1Question(q.d1BankId!, q.id, chosen);
            return { idx, result };
          }),
        );
        let failed = indices.length - todo.length;
        const patches = new Map<number, Partial<SessionQuestion>>();
        settled.forEach((outcome, i) => {
          const idx = todo[i];
          if (outcome.status === "fulfilled") {
            const { result } = outcome.value;
            patches.set(idx, {
              correct: result.correctAnswers[0] ?? -1,
              correctOptions: result.correctAnswers,
              explanation: result.explanation ?? "",
              d1SourceRate: result.source,
            });
          } else if (outcome.reason instanceof CloudApiError && outcome.reason.status === 404) {
            patches.set(idx, { explanation: "", d1SourceRate: null });
          } else {
            failed += 1;
          }
        });
        const live = sessionRef.current;
        const base = live && live.sessionId === s.sessionId ? live : s;
        const questions = base.questions.map((q, idx) => (patches.has(idx) ? { ...q, ...patches.get(idx) } : q));
        const revealed = { ...base.revealed };
        patches.forEach((_, idx) => { revealed[idx] = true; });
        const d1Grading = { ...base.d1Grading };
        todo.forEach((idx) => { delete d1Grading[idx]; });
        const patched = { ...base, questions, revealed, d1Grading };
        if (live && live.sessionId === s.sessionId) {
          sessionRef.current = patched;
          setSession(patched);
        }
        return { session: patched, failed };
      } finally {
        todo.forEach((idx) => d1GradingRef.current.delete(`${s.sessionId}:${idx}`));
      }
    },
    [],
  );

  const endSession = React.useCallback((auto = false) => {
    const preFinish = sessionRef.current;
    if (preFinish?.examAttempt) {
      void finishExamAttempt(preFinish, auto);
      return;
    }
    // Grade every answered bank question on the server before results, or
    // the summary would score key-stripped questions as written. A tutor
    // question carries its key, so it is pending only while its server
    // recording has not landed (`d1SourceRate` still undefined) — finishing
    // retries that recording instead of dropping it. A grading failure
    // keeps the session live for a retry.
    const pendingD1 = preFinish && !preFinish.isReview && !preFinish.completedAt
      ? preFinish.questions
          .map((q, idx) => ({ q, idx }))
          .filter(({ q, idx }) => q.d1BankId && (q.correct < 0 || q.d1SourceRate === undefined) && multiSelectAnswer(preFinish, idx).length > 0)
          .map(({ idx }) => idx)
      : [];
    if (preFinish && pendingD1.length > 0) {
      void gradeD1Questions(preFinish, pendingD1).then(({ session: patched, failed }) => {
        if (failed > 0) {
          toast({ title: t("qbank.banks.runnerFailed"), description: t("qbank.banks.loadFailedBody"), variant: "destructive" });
          return;
        }
        // Tutor answers graded only at the end still record locally.
        if (patched.mode !== "timed") {
          pendingD1.forEach((idx) => recordAnswerRef.current(idx, patched.questions[idx], patched));
        }
        endSession(auto);
      });
      return;
    }
    if (preFinish && preFinish.mode === "timed" && !preFinish.isReview && !preFinish.completedAt) {
      recordTimedAnswers(preFinish);
    }
    setSession((s) => {
      if (!s) return s;
      const now = Date.now();
      // A test finished from behind the pause overlay (keyboard end-test)
      // banks the in-flight pause and unpauses — a finished session must never
      // come back paused.
      const pauseTail = s.examPaused && s.pauseStartedAt != null ? Math.max(0, now - s.pauseStartedAt) : 0;
      const completed = {
        ...s,
        completedAt: now,
        examPaused: false,
        pauseStartedAt: undefined,
        pausedMs: (s.pausedMs ?? 0) + pauseTail,
        // Timed exams keep every answer hidden during the attempt. Once the
        // session is finished, the summary and read-only review may reveal it.
        revealed: s.mode === "timed"
          ? Object.fromEntries(s.questions.map((_, i) => [i, true]))
          : s.revealed,
      };
      // P3-1: don't persist review sessions — they're read-only replays.
      if (!s.isReview) {
        saveSession(completed);
      }
      return completed;
    });
    sessions.clearActive();
    // Flush buffered first-attempt choice stats — one small POST per pack,
    // exactly once per finished session. A successful flush drops the read
    // cache and bumps the stats epoch, so the results view shows fresh
    // aggregates (including this session's own contribution).
    void flushQuestionStats();
    // P3-1: review sessions skip the results view and exit straight to home
    // (no score to show — answers were already known at save time).
    if (session?.isReview) {
      exitToHome();
      return;
    }
    setMode("results");
  }, [session?.isReview, finishExamAttempt, gradeD1Questions, t]);

  // End-of-test confirmation — honors the quiz setting so a stray tap on
  // the last question can't finish the session. Time-up expiry bypasses it.
  // An exam attempt ALWAYS confirms: submitting is a graded, server-side
  // hand-in that cannot be undone, so the "confirm before ending" setting
  // never gets to skip that gate.
  const requestFinish = React.useCallback(() => {
    haptic("selection");
    const isExamAttempt = !!sessionRef.current?.examAttempt;
    // The UrWorld runner owns its own two-step End Test confirmation (the
    // NBME theme is that same runner re-skinned, so it owns it too). Showing
    // Osler's dialog on top would stack two modals, so finish directly there.
    if (interfaceSettings.interfaceMode === "urworld" || interfaceSettings.interfaceMode === "nbme") {
      endSession();
    } else if (isExamAttempt || (interfaceSettings.confirmFinish ?? true)) {
      setFinishConfirmOpen(true);
    } else {
      endSession();
    }
  }, [endSession, interfaceSettings.interfaceMode, interfaceSettings.confirmFinish]);

  // Restart the finished session with EXACTLY the question set it contained —
  // same questions, same order, fresh answers/flags/timer. Previously this
  // relaunched the whole pack (ignoring the session's size and filters) and
  // custom sessions couldn't restart at all. Progress records are kept: a
  // restart is just another attempt, same as the tracker's retake flow.
  const restartSession = React.useCallback(() => {
    const s = sessionRef.current;
    if (!s || s.isReview) return;
    haptic("selection");
    const pool = s.questions.map((q) => ({
      ...q,
      // A restarted bank question keeps its key in a tutor sitting (instant
      // feedback again) and goes back to key-stripped in a timed one, like
      // retry. The source rate resets either way so answers re-record.
      ...(q.d1BankId
        ? s.mode === "tutor"
          ? { d1SourceRate: undefined }
          : { correct: -1, correctOptions: undefined, explanation: "", d1SourceRate: undefined }
        : {}),
      // Defensive stamp for questions missing sourceUid — custom pools must
      // never fall back to their synthetic custom-<ts> session id.
      sourceUid: q.sourceUid ?? (s.itemId.startsWith("custom-") ? undefined : s.itemId),
    }));
    void startCustomSession(pool, {
      title: s.itemTitle,
      engine: s.engine,
      mode: s.mode,
      // examTimeRemaining holds the full committed duration (it never
      // decrements), so restarting resets the countdown to it — not the
      // pool-sized default.
      timerMinutes: s.mode === "timed" ? Math.max(1, Math.round(s.examTimeRemaining / 60)) : undefined,
      tagsFilter: s.tagsFilter,
      onlyMode: s.onlyMode,
      progressResolution: s.progressResolution,
      dismissAfterCorrect: s.dismissAfterCorrect,
      // Keep a block run attached: restarting block 2 then finishing still
      // offers block 3, exactly as a fresh launch would.
      autoBlocks: s.autoBlocks,
    });
  }, [startCustomSession]);

  // Auto-block run: launch the next block of the same run with the run's
  // stored mode/order/filters. Chapter runs (launch dialog's Auto button)
  // re-resolve the active pack's chapters; custom runs (Create tab
  // auto-split) reload the stored source packs and serve the frozen block —
  // a multi-pack, randomized split keeps running session-by-session with no
  // repeats. Each results screen offers the next block until the run ends.
  const startNextAutoBlock = React.useCallback(() => {
    const s = sessionRef.current;
    const run = s?.autoBlocks;
    if (!run || s.isReview) return;
    const startIndex = run.index + 1;
    if (startIndex >= autoBlockCount(run)) return;
    haptic("selection");
    setStartDialogOpen(false);
    const customBlockKeys = run.customBlockKeys;
    if (!customBlockKeys) {
      if (!activeItem || !activeContent) return;
      // Progress filters are resolved live per block, so a chapter may have
      // gone empty since the run started (after a "wrong only" block 1,
      // chapter 2 can hold no wrong questions). Skip past empties — and end
      // the run in the UI when none remain — instead of stalling on a toast.
      let chapterPool = poolContentToQuestions(activeContent, activeItem.uid, activeItem.title, activeItem) as PoolQuestion[];
      if (run.questionType && run.questionType !== "all") chapterPool = filterPoolByQuestionType(chapterPool, run.questionType);
      if (run.difficulty && run.difficulty !== "all") chapterPool = filterPoolByDifficulty(chapterPool, run.difficulty);
      if (run.onlyMode && run.onlyMode !== "all") chapterPool = filterPoolByProgress(chapterPool, run.onlyMode, activeItem.uid, run.progressResolution);
      const chapterIds = run.chapterIds;
      let next = startIndex;
      while (next < chapterIds.length && filterPoolByChapters(chapterPool, [chapterIds[next]]).length === 0) next++;
      if (next >= chapterIds.length) {
        // Advancing the index past the last block flips the results screen to
        // its "run complete" line — nothing further is offered.
        setSession((cur) => (cur?.autoBlocks ? { ...cur, autoBlocks: { ...cur.autoBlocks, index: autoBlockCount(cur.autoBlocks) } } : cur));
        return;
      }
      void startSession(activeItem, activeContent, {
        order: run.order,
        mode: run.mode,
        timerMinutes: run.timerMinutes,
        onlyMode: run.onlyMode ?? "all",
        progressResolution: run.progressResolution,
        chapters: [chapterIds[next]],
        questionType: run.questionType,
        difficulty: run.difficulty,
        autoBlocks: true,
      });
      return;
    }
    void (async () => {
      try {
        // Blocks are FROZEN at plan time: their composite keys
        // (`<sourceUid>|<qid>`) already encode every filter that built the
        // pool, so the rebuild only reloads the sources and selects by key —
        // no re-filtering. Re-applying a time-varying progress filter here
        // would drop the block's own untouched questions (they are neither
        // wrong nor flagged yet), and bare qids collide across packs (every
        // pack numbers its questions q1, q2, …). The final sort restores the
        // exact question order the planner dealt for this block.
        const next = startIndex;
        const keys = customBlockKeys[next];
        const keyOrder = new Map(keys.map((key, i) => [key, i]));
        const keyOf = (q: PoolQuestion) => `${q.sourceUid}|${q.id ?? ""}`;
        let pool: PoolQuestion[] = [];
        let firstType: EngineType | undefined;
        for (const uid of run.customSourceUids ?? []) {
          try {
            const content = await loadContentByUid(uid);
            if (!content) continue;
            firstType ??= content.type as EngineType;
            let node: ContentTreeNode | undefined;
            try {
              node = await loadNodeByUid(uid, content.type as EngineType);
            } catch {}
            pool.push(...poolContentToQuestions(content, uid, content.meta.title, node) as PoolQuestion[]);
          } catch (e) {
            console.warn(`[auto-block] Failed to load source ${uid}:`, e);
          }
        }
        pool = pool
          .filter((q) => keyOrder.has(keyOf(q)))
          .sort((a, b) => (keyOrder.get(keyOf(a)) ?? 0) - (keyOrder.get(keyOf(b)) ?? 0));
        if (pool.length === 0) {
          // Mirror the chapter path: an empty block must advance the run,
          // otherwise "Next block" keeps failing on the same missing pack.
          toast({ title: t("qbank.review.noQuestions") });
          setSession((cur) => (cur?.autoBlocks
            ? { ...cur, autoBlocks: { ...cur.autoBlocks, index: autoBlockCount(cur.autoBlocks) } }
            : cur));
          return;
        }
        const hasMcq = pool.some((q) => q.correct >= 0);
        const hasWritten = pool.some((q) => q.correct < 0);
        const engine: EngineType = hasMcq && hasWritten ? "mixed" : firstType ?? "quiz";
        // A chained block's title builds on the previous block's — which
        // already carries its own "Auto Session N" label. Strip every
        // labelled tail before appending this block's, or block 5 reads
        // "8 Source packs — Auto Session 2 — Auto Session 3 — …".
        // Sessions resumed mid-run can even chain several labels.
        const labelSep = " — ";
        let baseTitle = s.itemTitle;
        for (;;) {
          const found = run.titles.find((label) => baseTitle.endsWith(labelSep + label));
          if (!found) break;
          baseTitle = baseTitle.slice(0, baseTitle.length - (labelSep + found).length);
        }
        await startCustomSession(pool, {
          title: run.titles[next] ? `${baseTitle} — ${run.titles[next]}` : baseTitle,
          engine,
          mode: run.mode,
          timerMinutes: run.timerMinutes,
          onlyMode: run.onlyMode,
          progressResolution: run.progressResolution,
          autoBlocks: { ...run, index: next },
        });
      } catch (e) {
        console.error("[auto-block] Failed to start the next block:", e);
        toast({ title: t("qbank.review.noQuestions") });
      }
    })();
  }, [activeContent, activeItem, startSession, startCustomSession, t]);

  // Enter read-only review for the just-finished session, reusing the
  // in-memory questions/answers — no pool rebuild, no tracker write. In
  // review `readonly` is true so timed-exam restrictions lift and every
  // question shows its full explanation. An optional index deep-links the
  // results screen's tappable review rows straight to that question.
  const enterReviewMode = React.useCallback((index?: number) => {
    haptic("selection");
    setSession((s) => {
      if (!s || s.isReview) return s;
      const at = typeof index === "number" ? Math.min(Math.max(index, 0), s.questions.length - 1) : 0;
      return { ...s, isReview: true, current: at };
    });
    setMode("review");
  }, []);

  const exitToHome = React.useCallback(() => {
    if (sessionRef.current?.examAttempt) {
      // Exam "Discard" cannot delete the server attempt — it stays live and
      // resumable from the Exams tab until the deadline sweep force-submits.
      pushExamProgress(true);
      keepProgressOnExitRef.current = true;
      setHomeTab("exams");
      setMode("home");
      setSession(null);
      setExitConfirmOpen(false);
      navigate("qbank");
      return;
    }
    sessions.clearActive();
    setMode("home");
    setSession(null);
    setStartDialogOpen(false);
    // NOTE: do NOT reset `startPromptUid` here. It's a dependency of the
    // auto-open effect above, and `navigate("qbank")` below is async
    // (router.push) — activeItem/activeContent stay non-null for at least
    // one more render. Clearing startPromptUid synchronously would make
    // that effect re-fire immediately (before the URL actually changes),
    // see `!session && mode === "home"` as true again, and reopen the
    // dialog it was just asked to close. The effect's own `!activeItem`
    // branch clears startPromptUid once the navigation has truly landed.
    // Always land on a bare home URL: session deep-link params (?uid /
    // ?resume / ?review / ?retake) must not survive an exit, or the next
    // mount replays them. The last-browsed folder IS carried forward
    // (?folder=<uid>) so the user re-enters the exact folder they were
    // studying from instead of restarting at the root grid. Sessions
    // resumed via ?resume=1 (and custom sessions) have no activeItem,
    // which previously skipped the navigation entirely and left the
    // stale query in the address bar.
    if (activeItem || (typeof window !== "undefined" && !!window.location.search)) {
      navigate("qbank", { folder: getLastFolderUid() ?? undefined });
    }
  }, [activeItem?.uid, navigate]);

  // "Save & exit": persist the in-progress session, then leave the quiz view
  // WITHOUT clearing it, so a refresh or the Resume flow picks it back up.
  // The session appears in the Tracker's "In progress" panel (via
  // sessions.getActive()). It is NOT also saved as a SavedSession here —
  // that would create a duplicate in the tracker's "Recent sessions" list.
  // It gets archived to a SavedSession only when another session later
  // displaces it (see archiveDisplacedActive).
  const saveAndExit = () => {
    const s = sessionRef.current;
    if (s && !s.isReview && !s.completedAt) {
      if (s.examAttempt) {
        // Exam attempts persist through ActiveExamState + the worker's
        // autosave, never the local sessions store — the attempt stays
        // resumable from the QBank Exams tab.
        pushExamProgress(true);
        keepProgressOnExitRef.current = true;
        setHomeTab("exams");
        setMode("home");
        setSession(null);
        setExitConfirmOpen(false);
        navigate("qbank");
        return;
      }
      sessions.saveActive(s.d1Grading ? { ...s, d1Grading: undefined } : s);
      // Suppress the auto-pop resume dialog on the immediately-following
      // /qbank navigation — the user just chose to leave, so prompting
      // them to resume right away would be annoying. They can still resume
      // from the dashboard card or the tracker's "In progress" panel.
      markSessionDismissed(s.sessionId);
    }
    keepProgressOnExitRef.current = true;
    setMode("home");
    setSession(null);
    onExit();
  };

  // Request exit confirmation — opens a modal when there is an in-progress
  // session; otherwise just exits immediately. Review sessions skip confirmation.
  const requestExit = () => {
    if (mode === "review" || (mode === "quiz" && session?.isReview)) {
      if (session?.completedAt) {
        // Reviewing a finished session (entered from the results screen):
        // the exit path leads back to results, not home — the tapped
        // review index is preserved in session.current for re-entry.
        haptic("selection");
        setSession((s) => (s ? { ...s, isReview: false } : s));
        setMode("results");
        return;
      }
      exitToHome();
    } else if (mode === "quiz" && session) {
      setExitConfirmOpen(true);
    } else {
      exitToHome();
    }
  };

  // ── Back-press guard ────────────────────────────────────────────────
  // Android/browser back during an in-progress session must behave like the
  // close button: prompt Save / Discard / Stay instead of quitting. Every
  // session URL carries a marker (?uid, ?resume, ?review, ?retake — or a
  // pushed ?session=1 for custom pools that run at a bare /qbank), so a back
  // press lands on /qbank and merely drops the marker. The popstate listener
  // catches exactly that, the !activeItem reset above skips guardable
  // sessions, and the shared exit dialog asks the user. "Stay" walks history
  // forward to restore the marker URL the back press dropped.
  const backGuardRef = React.useRef(false);
  React.useEffect(() => {
    if (mode !== "quiz" || !session || session.completedAt || session.isReview) return;
    const hasMarker = () => {
      const p = new URLSearchParams(window.location.search);
      return SESSION_URL_PARAMS.some((k) => !!p.get(k));
    };
    // Custom pools run at a bare /qbank — push a marker entry so the first
    // back press lands on /qbank (interceptable above) instead of leaving
    // the route entirely, which unmounts the studio and can't be prompted.
    // Skipped while a back press is being handled so the marker entry stays
    // one history.forward() away for "Stay". If pushState is unavailable,
    // back falls back to the route exit (auto-saved, resumable later).
    if (!hasMarker() && !backGuardRef.current) {
      try {
        window.history.pushState(window.history.state, "", "/qbank?session=1");
      } catch {}
    }
    const onPop = () => {
      if (hasMarker() || backGuardRef.current) return;
      backGuardRef.current = true;
      setExitConfirmOpen(true);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // The URL props re-run this when the router adds/drops session params
    // (popstate AND app-driven replaces), so the marker is (re-)asserted
    // whenever a guardable session is live without one.
  }, [mode, session?.sessionId, session?.completedAt, session?.isReview, uid, forceResume, reviewSessionId, retakeSessionId]);

  const stayFromBackGuard = () => {
    if (!backGuardRef.current) return;
    window.history.forward(); // restore the session URL the back press dropped
  };

  // Live remaining time for timed mode is owned by the isolated <QBankTimer>
  // component below, so per-second ticks re-render only that small subtree
  // instead of the whole QuizView (which would disturb the highlighter).

  // Record answers to storage when revealed
  const recordAnswer = (idx: number, q: SessionQuestion, sessionOverride?: SessionData) => {
    const session = sessionOverride ?? sessionRef.current;
    if (!session) return;
    // P3-1: read-only review mode — no progress writes.
    if (session.isReview) return;
    // Exam attempts are server-authoritative — no local progress record, no
    // peer choice stats (exam content never touches the qbank stats tables).
    if (session.examAttempt) return;
    // P2-5: route progress through the question's real sourceUid, not the
    // synthetic session id. Fall back to activeItem.uid (single-pack path)
    // and finally session.itemId (legacy compat).
    const uid = q.sourceUid ?? activeItem?.uid ?? session.itemId;
    if (!uid) return;
    const picked = q.multiple ? multiSelectAnswer(session, idx) : [session.answers[idx]].filter((v) => v !== undefined);
    const selected = picked[0];
    const correct = q.multiple
      ? multiSelectScore(session, q, idx) >= 0.5
      : selected === q.correct;
    // P5-6: dismiss-after-correct semantics — if the session was started
    // with dismissAfterCorrect=true and the answer is correct, mark the
    // record as dismissed (Tracker will hide it from the default view).
    const shouldDismiss = !!session.dismissAfterCorrect && correct;
    // Per-question engine detection for mixed sessions.
    const qEngine = q.correct >= 0 ? "quiz" : (q.rubric?.length ? "written" : session.engine);
    storage.recordAnswer(uid, q.id, qEngine, {
      selected,
      correct,
      flagged: !!session.flagged[idx],
      dismissed: shouldDismiss,
      timeMs: stampQuestionTime(idx, q),
      tags: q.tags,
      difficulty: q.difficulty,
      answeredVersion: answeredAtVersion(uid),
    });
    // Peer stats: report every answered MCQ — the worker dedupes per
    // contributor, so repeats never inflate the aggregates.
    if (q.correct >= 0 && !q.d1BankId && uid !== "osler.my-content") {
      picked.forEach((choice) => queueChoiceStat(uid, q.id, choice, q.choices.length));
    }
    force();
  };

  recordAnswerRef.current = recordAnswer;

  // Peer choice stats — resolve once per session across the questions'
  // distinct source packs, then flatten to a `${uid}::${qid}` map for
  // QuizView's choice rows. Exam questions carry no source packs and the
  // qstats table must stay exam-free, so skip the lookup entirely.
  const statsUids = React.useMemo(
    () =>
      session && !session.examAttempt
        ? [...new Set(session.questions.filter((q) => !q.d1BankId).map((q) => q.sourceUid ?? activeItem?.uid ?? session.itemId))]
        : [],
    [session, activeItem?.uid]
  );
  const packStatsMap = useQuestionStats(statsUids);
  const peerStats = React.useMemo(() => {
    const out: Record<string, QuestionChoiceStats> = {};
    for (const [uid, pack] of Object.entries(packStatsMap)) {
      for (const [qid, s] of Object.entries(pack)) out[`${uid}::${qid}`] = s;
    }
    return out;
  }, [packStatsMap]);

  if ((mode === "quiz" || mode === "review") && session) {
    return (
      <>
        <UrWorldQuizRouter
          session={session}
          activeItem={activeItem ?? undefined}
          peerStats={peerStats}
          calculatorOpen={calculatorOpen}
          labValuesOpen={labValuesOpen}
          aiAssistantOpen={aiAssistantOpen}
          quizSettingsOpen={quizSettingsOpen}
          notesOpen={notesOpen}
          parentDialogOpen={exitConfirmOpen || finishConfirmOpen || articleModalId != null}
          navOpenMobile={navOpenMobile}
          articleTree={articleTree ?? []}
          articlesLoading={articleTree === null}
          onToggleCalculator={toggleCalculator}
          onToggleLabValues={() => setLabValuesOpen((o) => !o)}
          onToggleAiAssistant={() => setAiAssistantOpen((o) => !o)}
          onToggleQuizSettings={() => setQuizSettingsOpen((o) => !o)}
          onCloseQuizSettings={() => setQuizSettingsOpen(false)}
          onToggleNotes={() => setNotesOpen((o) => !o)}
          onNewNote={() => { setNotesOpen(true); setNotesCreateSeq((n) => n + 1); }}
          onNavMobileChange={(open) => setNavOpenMobile(open)}
          onOpenArticle={(id) => setArticleModalId(id)}
          onExitRequest={requestExit}
          onSelect={(idx) => {
            if (session.isReview) return;
            if (session.revealed[session.current]) return;
            // A D1 verdict is already in flight for this question: changing
            // the pick now would grade the old answer and paint it over the
            // new one. The grading state is on screen; the tap waits.
            if (session.d1Grading?.[session.current]) return;
            const q = session.questions[session.current];
            const isMCQ = questionIsMcq(q, session.examAttempt);
            const settings = quizSettingsStore.getSync();
            const willAutoSubmit =
              settings.autoSubmit && session.mode === "tutor" && isMCQ && !q?.multiple;

            setSession((s) => {
              if (!s) return s;
              if (q?.multiple) {
                const current = s.multiAnswers?.[s.current] ?? [];
                const picked = current.includes(idx)
                  ? current.filter((i) => i !== idx)
                  : [...current, idx].sort((a, b) => a - b);
                const max = q.maxSelect ?? q.choices.length;
                if (!current.includes(idx) && picked.length > max) return s;
                return { ...s, multiAnswers: { ...s.multiAnswers, [s.current]: picked } };
              }
              const next = { ...s, answers: { ...s.answers, [s.current]: idx } };
              // Instant reveal when the key is already in hand: a pack
              // question, or a tutor bank question. A key-stripped (timed)
              // bank question reveals only when the verdict lands below.
              if (willAutoSubmit && (!q?.d1BankId || q.correct >= 0) && !next.revealed[s.current]) {
                next.revealed = { ...next.revealed, [s.current]: true };
              }
              return next;
            });

            // Timed exam: picking an answer commits the question — freeze its
            // elapsed time here (tutor mode instead stamps at reveal / submit).
            if (session.mode === "timed") freezeQuestionTime(session.current);

            if (willAutoSubmit && q?.d1BankId) {
              const answeredIdx = session.current;
              const answeredSession = { ...session, answers: { ...session.answers, [answeredIdx]: idx } };
              const keyed = q.correct >= 0;
              // Tutor: the key is in hand, so progress records now and the
              // server round-trip below only records the answer there.
              // Key-stripped: record from the verdict, as before.
              if (keyed) recordAnswer(answeredIdx, q, answeredSession);
              const autoAdvance = () => {
                if (!settings.autoAdvance) return;
                const lastIdx = session.questions.length - 1;
                window.setTimeout(() => {
                  setSession((live) => {
                    if (!live || live.current !== answeredIdx || answeredIdx >= lastIdx) return live;
                    if (!live.revealed[answeredIdx]) return live;
                    return { ...live, current: answeredIdx + 1 };
                  });
                }, 1200);
              };
              // Same auto-advance a local reveal gets: from the tap when
              // keyed, from the verdict landing when key-stripped, so the
              // explanation is actually seen either way.
              if (keyed) autoAdvance();
              void gradeD1Questions(answeredSession, [answeredIdx]).then(({ session: patched, failed }) => {
                if (failed > 0) {
                  toast({ title: t("qbank.banks.runnerFailed"), description: t("qbank.banks.loadFailedBody"), variant: "destructive" });
                  return;
                }
                if (!keyed) {
                  recordAnswer(answeredIdx, patched.questions[answeredIdx], patched);
                  autoAdvance();
                }
              });
            } else if (willAutoSubmit && q && isMCQ) {
              // Record progress for the auto-submitted answer.
              const correct = idx === q.correct;
              // P2-5: route through sourceUid if present (merged/custom sessions).
              const uid = q.sourceUid ?? activeItem?.uid ?? session.itemId;
              const shouldDismiss = !!session.dismissAfterCorrect && correct;
              storage.recordAnswer(uid, q.id, session.engine, {
                selected: idx,
                correct,
                flagged: !!session.flagged[session.current],
                dismissed: shouldDismiss,
                timeMs: stampQuestionTime(session.current, q),
                tags: q.tags,
                difficulty: q.difficulty,
                answeredVersion: answeredAtVersion(uid),
              });
              if (uid !== "osler.my-content") queueChoiceStat(uid, q.id, idx, q.choices.length);
              force();
              // Auto-advance: step forward after a beat so the learner sees
              // the reveal. Pinned to the answered index so a manual
              // navigation in the meantime doesn't double-skip.
              if (settings.autoAdvance) {
                const answeredIdx = session.current;
                const lastIdx = session.questions.length - 1;
                window.setTimeout(() => {
                  setSession((s) => {
                    if (!s || s.current !== answeredIdx || answeredIdx >= lastIdx) return s;
                    if (!s.revealed[answeredIdx]) return s;
                    return { ...s, current: answeredIdx + 1 };
                  });
                }, 1200);
              }
            }
          }}
          onToggleStrikethrough={(idx) => {
            setSession((s) => {
              if (!s) return s;
              const cur = s.strikethroughs[s.current] ?? [];
              const next = cur.includes(idx)
                ? cur.filter((i) => i !== idx)
                : [...cur, idx];
              return {
                ...s,
                strikethroughs: { ...s.strikethroughs, [s.current]: next },
              };
            });
          }}
          onSubmit={() => {
            // Timed exams submit the whole attempt only when they finish.
            if (session.mode === "timed" && !session.isReview) return;
            const q = session.questions[session.current];
            if (session.d1Grading?.[session.current]) return;
            if (q?.d1BankId && q.correct < 0) {
              const answeredIdx = session.current;
              void gradeD1Questions(session, [answeredIdx]).then(({ session: patched, failed }) => {
                if (failed > 0) {
                  toast({ title: t("qbank.banks.runnerFailed"), description: t("qbank.banks.loadFailedBody"), variant: "destructive" });
                  return;
                }
                recordAnswer(answeredIdx, patched.questions[answeredIdx], patched);
              });
              return;
            }
            if (q?.d1BankId && q.correct >= 0) {
              // Tutor bank question: reveal and record progress from the key
              // in hand; the server still grades and records the answer
              // behind the feedback, and finishing retries it if it failed.
              const answeredIdx = session.current;
              setSession((s) => (s ? { ...s, revealed: { ...s.revealed, [s.current]: true } } : s));
              recordAnswer(answeredIdx, q);
              void gradeD1Questions(session, [answeredIdx]).then(({ failed }) => {
                if (failed > 0) {
                  toast({ title: t("qbank.banks.runnerFailed"), description: t("qbank.banks.loadFailedBody"), variant: "destructive" });
                }
              });
              return;
            }
            const answeredIdx = session.current;
            setSession((s) =>
              s
                ? { ...s, revealed: { ...s.revealed, [s.current]: true } }
                : s
            );
            if (q && q.correct >= 0) {
              recordAnswer(session.current, q);
            } else if (q) {
              // Non-MCQ: record based on rubric/written
              // A recorded verdict wins over the rubric ticks: the AI grader
              // and the student's own pass/fail marking write there, and a
              // written item can be passed without a single tick.
              const correct =
                writtenVerdict(session, q) ??
                (q.rubric && q.rubric.length > 0
                  ? rubricScoreRatio(session, q) >= WRITTEN_PASSING_PERCENT / 100
                  : true);
              const uid = q.sourceUid ?? activeItem?.uid ?? session.itemId;
              const shouldDismiss = !!session.dismissAfterCorrect && correct;
              const qEngine = q.rubric?.length ? "written" : session.engine;
              storage.recordAnswer(uid, q.id, qEngine, {
                selected: undefined,
                correct,
                flagged: !!session.flagged[session.current],
                dismissed: shouldDismiss,
                timeMs: stampQuestionTime(session.current, q),
                tags: q.tags,
                difficulty: q.difficulty,
                answeredVersion: answeredAtVersion(uid),
              });
              force();
            }
          }}
          onWrittenDraftChange={(qid, draft) => {
            setSession((s) => {
              if (!s) return s;
              // Written exam answers may be edited during the attempt, but
              // evaluation is deferred until the finished summary/review.
              if (s.mode === "timed" && !s.isReview && draft.evaluation) return s;
              const drafts = { ...s.writtenDrafts, [qid]: draft };
              // Session-bound: drafts live only inside the session record —
              // the active-session autosave persists them locally (resume
              // keeps them), and a saved session carries them into review.
              const next: SessionData = { ...s, writtenDrafts: drafts };
              // Reveal the question that was GRADED, which is not necessarily the
              // one on screen: this callback carries `qid`, and the draft can
              // land after the student has moved on (a save, a grade from the
              // navigator, a resumed session). Revealing `next.current` put the
              // model answer on a question nobody had graded and left the graded
              // one with no verdict in the rail - the red cell he reported.
              const gradedIdx = s.questions.findIndex((q) => q.id === qid);
              if (draft.evaluation && gradedIdx >= 0 && !next.revealed[gradedIdx]) {
                next.revealed = { ...next.revealed, [gradedIdx]: true };
              }
              return next;
            });
          }}
          onRubricToggle={(qid, idx) => {
            setSession((s) => {
              if (!s) return s;
              const cur = s.rubricState[qid] ?? [];
              const q = s.questions.find((q) => q.id === qid);
              const maxLen = q?.rubric?.length ?? 0;
              const next = [...cur];
              while (next.length < maxLen) next.push(false);
              next[idx] = !next[idx];
              // A rubric-marked answer's stored mark follows its ticks. The
              // card and the rail cell both read rubricVerdict, so a tick after
              // grading must not leave the record saying something else.
              const draft = s.writtenDrafts[qid];
              const verdict =
                q && draft?.evaluation?.source === "Manual grade"
                  ? rubricVerdict(q.rubric, next, q.maxScore)
                  : null;
              const writtenDrafts =
                verdict && draft
                  ? { ...s.writtenDrafts, [qid]: { ...draft, evaluation: createManualEvaluation(draft.text, false, verdict) } }
                  : s.writtenDrafts;
              return {
                ...s,
                rubricState: { ...s.rubricState, [qid]: next },
                writtenDrafts,
              };
            });
          }}
          onRate={(qid, rating) => {
            setSession((s) => {
              if (!s) return s;
              return {
                ...s,
                ratings: { ...s.ratings, [qid]: rating },
              };
            });
            // Record answer for flashcard
            const q = session.questions.find((q) => q.id === qid);
            if (q) {
              const correct = rating === "easy";
              const uid = q.sourceUid ?? activeItem?.uid ?? session.itemId;
              const shouldDismiss = !!session.dismissAfterCorrect && correct;
              const qIdx = session.questions.findIndex((x) => x.id === qid);
              storage.recordAnswer(uid, qid, session.engine, {
                selected: undefined,
                correct,
                flagged: !!session.flagged[session.current],
                dismissed: shouldDismiss,
                timeMs: stampQuestionTime(qIdx, q),
                tags: q.tags,
                difficulty: q.difficulty,
                answeredVersion: answeredAtVersion(uid),
              });
            }
            force();
          }}
          onToggleFlag={() => {
            const nextFlagged = !session.flagged[session.current];
            const updated = session
              ? {
                  ...session,
                  flagged: {
                    ...session.flagged,
                    [session.current]: nextFlagged,
                  },
                }
              : session;
            setSession(updated);
            // Persist flag change to storage immediately so that
            // "flagged only" sessions can find this question later.
            const q = session.questions[session.current];
            // Exam flags travel through the ActiveExamState payload; writing
            // them to the shared progress store would cross the exam boundary.
            if (q && !session.examAttempt) {
              const uid = q.sourceUid ?? activeItem?.uid ?? session.itemId;
              if (uid) {
                const qEngine = q.correct >= 0 ? "quiz" : (q.rubric?.length ? "written" : session.engine);
                storage.setFlagged(uid, q.id, qEngine, nextFlagged, {
                  tags: q.tags,
                  difficulty: q.difficulty,
                });
                force();
              }
            }
            if (updated && !updated.examAttempt && (updated.isReview || updated.completedAt)) {
              saveSession(updated);
            }
          }}
          onTogglePause={() => { if (!session.examAttempt) setExamPaused(!session.examPaused); }}
          onTimeUp={() => endSession(true)}
          onPrev={() =>
            setSession((s) =>
              s ? { ...s, current: Math.max(0, s.current - 1) } : s
            )
          }
          onNext={() => {
            if (session.current >= session.questions.length - 1) {
              requestFinish();
            } else {
              setSession((s) => (s ? { ...s, current: s.current + 1 } : s));
            }
          }}
          onJumpTo={(i) =>
            setSession((s) => (s ? { ...s, current: i } : s))
          }
          onRetry={() => {
            setSession((s) => {
              if (!s) return s;
              const q = s.questions[s.current];
              const newAnswers = { ...s.answers };
              delete newAnswers[s.current];
              const newMultiAnswers = { ...s.multiAnswers };
              delete newMultiAnswers[s.current];
              const newRevealed = { ...s.revealed };
              delete newRevealed[s.current];
              const newRatings = { ...s.ratings };
              delete newRatings[q.id];
              const newDrafts = { ...s.writtenDrafts };
              delete newDrafts[q.id];
              // Clear session-bound highlights for this question on retry
              const newHighlights = { ...s.highlights };
              delete newHighlights[s.current];
              // A retried D1 question keeps its key in a tutor sitting —
              // it was there from the start, so the retry's feedback is
              // instant too — and goes back to key-stripped in a timed
              // one. The source rate resets so the retry re-records.
              const questions = q?.d1BankId
                ? s.questions.map((item, i) => (i === s.current
                  ? s.mode === "tutor"
                    ? { ...item, d1SourceRate: undefined }
                    : { ...item, correct: -1, correctOptions: undefined, explanation: "", d1SourceRate: undefined }
                  : item))
                : s.questions;
              return {
                ...s,
                questions,
                answers: newAnswers,
                multiAnswers: newMultiAnswers,
                revealed: newRevealed,
                ratings: newRatings,
                writtenDrafts: newDrafts,
                highlights: newHighlights,
              };
            });
            // Restart the per-question timer so the retried attempt isn't
            // measured from the original (already-answered) reading.
            delete qTimersRef.current[session.current];
          }}
          onGoHome={requestExit}
          onSaveAndExit={saveAndExit}
          onFinish={requestFinish}
          onHighlightAdd={(questionIdx, item) => {
            setSession((s) => {
              if (!s) return s;
              const prev = s.highlights?.[questionIdx] ?? [];
              return { ...s, highlights: { ...s.highlights, [questionIdx]: [...prev, item] } };
            });
          }}
          onHighlightRemove={(questionIdx, id) => {
            setSession((s) => {
              if (!s) return s;
              const prev = s.highlights?.[questionIdx] ?? [];
              return { ...s, highlights: { ...s.highlights, [questionIdx]: prev.filter((h) => h.id !== id) } };
            });
          }}
          onHighlightClearAll={() => {
            // Question-scoped. The toolbar's clear-all lives in the
            // per-question top bar, so wiping the entire session map would
            // silently destroy every other question's highlights; erase
            // only the current question's list instead.
            setSession((s) => {
              if (!s || s.highlights?.[s.current] === undefined) return s;
              const highlights = { ...s.highlights };
              delete highlights[s.current];
              return { ...s, highlights };
            });
          }}
        />
        {/* Floating tools */}
        <AnimatePresence>
          {calculatorOpen && !calculatorInstall && (
            <CalculatorModal onClose={() => setCalculatorOpen(false)} />
          )}
        </AnimatePresence>
        <AnimatePresence>
          {labValuesOpen && (
            <LabValuesSidebar
              open={labValuesOpen}
              onClose={() => setLabValuesOpen(false)}
            />
          )}
        </AnimatePresence>
        {!timedExamActive && (
          <FloatingArticleModal
            articleId={articleModalId}
            boundaryOpen={articleModalId != null}
            onClose={() => setArticleModalId(null)}
          />
        )}
        {!timedExamActive && (
          <AiAssistant
            open={aiAssistantOpen}
            boundaryOpen={aiAssistantOpen}
          onClose={() => setAiAssistantOpen(false)}
          questionContext={
            session.questions[session.current] && !currentIsMyContent
              ? {
                  stem: session.questions[session.current].stem,
                  choices: session.questions[session.current].choices,
                  correct: session.questions[session.current].correct,
                  engine: session.engine,
                  submitted: session.revealed[session.current] || false,
                  lang: session.packLang,
                }
              : undefined
          }
          />
        )}
        <QuizSettingsPanel
          open={quizSettingsOpen}
          // Read by withChunkBoundary (lazy-tools.tsx:68-76), not by the panel:
          // it decides whether a FAILED dynamic import renders null or paints
          // the offline fallback inside the studio, and flipping false -> true
          // retries the loader. The component never declares it, which is
          // exactly why it looks dead - nothing reads it, but the wrapper
          // between them does.
          boundaryOpen={quizSettingsOpen}
          examMode={sessionIsExamMode(session)}
          onClose={() => setQuizSettingsOpen(false)}
          tone="header"
        />
        <NotesPanel
          open={notesOpen && !timedExamActive}
          boundaryOpen={notesOpen}
          onClose={() => setNotesOpen(false)}
          createSignal={notesCreateSeq}
          packUid={activeItem?.uid}
          packTitle={activeItem?.title}
          currentQuestionIdx={session.current}
        />
        <AlertDialog
          open={exitConfirmOpen}
          onOpenChange={(open) => {
            // Any close (button action, Escape, overlay) retires a pending
            // back-press guard — the URL decision already happened.
            if (!open) backGuardRef.current = false;
            setExitConfirmOpen(open);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("qbank.exit.title")}</AlertDialogTitle>
              <AlertDialogDescription>
                {session?.examAttempt ? t("qbank.exit.examBody") : t("qbank.exit.bodyResumable")}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <AlertDialogCancel asChild>
                <Button variant="ghost" onClick={stayFromBackGuard}>
                  {t("qbank.exit.stay")}
                </Button>
              </AlertDialogCancel>
              <AlertDialogAction
                className={cn(buttonVariants({ variant: "destructive" }))}
                onClick={exitToHome}
              >
                {t("qbank.exit.discard")}
              </AlertDialogAction>
              <AlertDialogAction asChild>
                <Button onClick={saveAndExit}>
                  {t("qbank.exit.saveLater")}
                </Button>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog open={finishConfirmOpen} onOpenChange={setFinishConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {session?.examAttempt ? t("qbank.finishConfirm.examTitle") : t("qbank.finishConfirm.title")}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {session?.examAttempt
                  ? t("qbank.finishConfirm.examBody", {
                      answered: session.questions.filter((q, i) => questionIsAnswered(session, q, i)).length,
                      total: session.questions.length,
                    })
                  : t("qbank.finishConfirm.body", {
                      answered: session.questions.filter((q, i) => questionIsAnswered(session, q, i)).length,
                      total: session.questions.length,
                    })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <AlertDialogCancel asChild>
                <Button variant="ghost">
                  {session?.examAttempt ? t("qbank.finishConfirm.examStay") : t("qbank.finishConfirm.stay")}
                </Button>
              </AlertDialogCancel>
              <AlertDialogAction
                className={cn(buttonVariants({ variant: "destructive" }))}
                onClick={() => {
                  haptic("success");
                  setFinishConfirmOpen(false);
                  endSession();
                }}
              >
                {session?.examAttempt ? t("qbank.finishConfirm.examFinish") : t("qbank.finishConfirm.finish")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <RetakeResolutionDialog
          open={!!retakeAsk}
          title={retakeAsk?.session.packTitle ?? ""}
          resolution={retakeResolution}
          onResolutionChange={setRetakeResolution}
          rememberDefault={retakeRemember}
          onRememberDefaultChange={setRetakeRemember}
          onConfirm={() => void confirmRetake()}
          onCancel={() => setRetakeAsk(null)}
        />
      </>
    );
  }

  if (mode === "results" && session) {
    const resultsItem = activeItem ?? {
      uid: session.itemId,
      title: session.itemTitle,
      type: session.engine,
      path: "",
      items: [],
    } as ContentTreeNode;
    return (
      <ResultsView
        session={session}
        item={resultsItem}
        onGoHome={exitToHome}
        onRestart={restartSession}
        onReview={enterReviewMode}
        onNextBlock={startNextAutoBlock}
        bulk={{
          state: bulk,
          questions: session.questions.filter((q) => !q.rubric?.length || q.correct < 0).length,
          candidates: bulkCandidates(session).length,
          ungraded: bulkCandidates(session).filter((item) => !session.writtenDrafts[item.id]?.evaluation).length,
          onStart: startBulkGrade,
          onStop: stopBulkGrade,
        }}
      />
    );
  }

  if (selfPackError && uid && !activeItem && !activeContent) {
    return (
      // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0`, not the `h-full` that
      // `.osler-page` carries — this root is a direct child of the
      // `overflow: visible` `.osler-vt-content`, so a percentage height is
      // INDEFINITE for CSS Flexbox 9.9.4 and collapses to 0 on Safari <= 17.x.
      <div className="osler-page flex-1 min-h-0">
        <div className="osler-page__inner flex min-h-[60vh] items-center">
          <EmptyState
            icon={ListChecks}
            title={t("empty.qbank.title")}
            description={t("empty.qbank.description")}
            actions={
              <Button variant="outline" size="lg" onClick={() => navigate("qbank")}>
                {t("empty.qbank.back")}
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <>
      <HomeView
        testMode={testMode}
        onTestModeChange={setTestMode}
        onOpenPack={onOpenPack}
        homeTab={homeTab}
        onHomeTabChange={setHomeTab}
        onSetQuestionLimit={(n) => { pendingQuestionLimitRef.current = n; }}
        pendingCreateTestSourceUid={pendingCreateTestSourceUid}
        onPickForCreateTest={handlePickForCreateTest}
        onClearPendingCreateTestSource={() => setPendingCreateTestSourceUid(null)}
        onStartCustomSession={startCustomSession}
        onStartExam={startExamSession}
        onReviewExamResult={reviewExamResult}
        onResumeActive={resumeActiveSession}
        folderUid={folder}
        examFocus={examFocus}
      />
      {startDialogOpen && activeItem && activeContent && (activeContent.type === "quiz" || activeContent.type === "bank" || activeContent.type === "written") && (
        <SessionStartDialog
          open={startDialogOpen}
          item={activeItem}
          content={activeContent}
          mode={testMode}
          onModeChange={setTestMode}
          onlyMode={launchOnlyMode}
          onOnlyModeChange={setLaunchOnlyMode}
          defaultProgressResolution={quizSettingsStore.getSync().progressResolution}
          onStart={handleStartPrompt}
          onMoreOptions={(activeContent.type === "bank" || activeContent.type === "written") ? openBankMoreOptions : undefined}
          onClose={exitToHome}
        />
      )}
    </>
  );
}
