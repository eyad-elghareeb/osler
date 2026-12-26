"use client";

/**
 * ExamsView — the student exams surface, rendered as the QBank hub's Exams
 * tab (exams have no standalone route; deep links land on
 * /qbank/?tab=exams&exam=<id>&attempt=<id>).
 *
 * Two render modes driven by local state + the hub's URL params:
 *   list   → every exam visible to me, grouped by folder (Content-tab style
 *            NavigationStack layering) and state: in-progress / available /
 *            awaiting-results / released results
 *   result → ExamResultView for a released attempt (deep-linked from the
 *            notification center, the tracker and the post-submit handoff)
 *
 * Starting or resuming an attempt hands the ActiveExamState to the standard
 * QBank quiz engine through the onStartExam callback. The attempt itself is
 * persisted in ActiveExamState either way.
 */

import * as React from "react";
import { scopePrefix } from "@/lib/osler/scope-path";
import { useRouter } from "next/navigation";
import { m as Motion } from "framer-motion";
import {
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  FileBadge,
  Flag,
  Folder,
  Hourglass,
  Info,
  Lock,
  LogIn,
  PlayCircle,
  RefreshCw,
  RotateCcw,
  Trophy,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { CloudApiError, readCloudSession, startExamAttempt, fetchExamAttempt, type ExamSummary, type ExamResultSummary, type ExamFolderInfo } from "@/lib/osler/cloud";
import {
  activeExamFromPayload,
  attemptIsResumable,
  clearActiveExam,
  hydrateExamCache,
  loadActiveExam,
  refreshExamsCache,
  saveActiveExam,
  getCachedExamsSync,
  canStartExam,
  EXAMS_EVENT,
  type ActiveExamState,
} from "@/lib/osler/exams";
import { examsInSubtree, folderChildren, folderExamCounts, folderPath, folderSubtreeIds } from "@/lib/osler/exam-folders";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { accountScopedKey, getAccountScopedSetting, settings as idbSettings } from "@/lib/osler/storage";
import { EmptyState, SectionHeading, SkeletonCard } from "@/components/osler/ui-primitives";
import { ExamResultView } from "@/components/osler/exams/exam-result-view";
import { NavigationStack } from "@/components/osler/navigation-stack";
import { ENGINE_META } from "@/lib/osler/content";
import { useOslerRouter } from "@/lib/osler/navigation";
import { AR_DATE_LOCALE } from "@/lib/osler/i18n";
import { formatPercent } from "@/lib/number-format";

type ViewMode = "list" | "result";

/** Account-scoped watermark: newest exam release instant the student has
 *  seen (drives the My-results "new" dot). */
const RESULTS_SEEN_KEY = "exam-results-seen-at";

export interface ExamsViewProps {
  /** Hand a started/resumed attempt to the host studio's quiz engine. */
  onStartExam?: (state: ActiveExamState) => void;
  /** Open a released result in the quiz engine's review view. */
  onReviewExamResult?: (examId: string, attemptId: string) => void;
  /** ?exam=&attempt=&tab=exams deep link (notifications, tracker, the
   *  post-submit handoff) — the released attempt opens in result view. */
  examFocus?: { examId: string | null; attemptId: string | null } | null;
}

function formatWindow(from: number | null, until: number | null, locale: string, alwaysLabel: string): string {
  if (!from && !until) return alwaysLabel;
  const fmt = (ts: number | null) => (ts ? new Date(ts).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : "—");
  if (from && !until) return `${fmt(from)} →`;
  if (!from && until) return `→ ${fmt(until)}`;
  return `${fmt(from)} → ${fmt(until)}`;
}

export function ExamsView({ onStartExam, onReviewExamResult, examFocus = null }: ExamsViewProps) {
  const { t, lang, rtl } = useI18n();
  const { navigate } = useOslerRouter();
  const router = useRouter();
  const session = readCloudSession();
  const [mode, setMode] = React.useState<ViewMode>(examFocus?.examId && examFocus?.attemptId ? "result" : "list");
  const [loading, setLoading] = React.useState(true);
  const [exams, setExams] = React.useState<ExamSummary[]>([]);
  const [results, setResults] = React.useState<ExamResultSummary[]>([]);
  const [folders, setFolders] = React.useState<ExamFolderInfo[]>([]);
  /** Breadcrumb path of exam folders, Content-tab style: the home layer is
   *  the root level and each entry pushes one slide-in subpage. */
  const [selFolders, setSelFolders] = React.useState<ExamFolderInfo[]>([]);
  /** My-results submenu (a NavigationStack layer on top of the stack):
   *  the results list lives off the exam pages, opened via the top-right
   *  button, dismissed by swipe-back or its back row. */
  const [resultsOpen, setResultsOpen] = React.useState(false);
  /** Watermark of the newest release the student has seen. Persisted
   *  account-scoped so the "new results" dot survives restarts. */
  const [resultsSeenAt, setResultsSeenAt] = React.useState<number>(0);
  const [notConfigured, setNotConfigured] = React.useState(false);
  /** A failed pull with no cache behind it is not "no exams yet". */
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [active, setActive] = React.useState<ActiveExamState | null>(null);
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const [startTarget, setStartTarget] = React.useState<ExamSummary | null>(null);
  const [resultTarget, setResultTarget] = React.useState<{ examId: string; attemptId: string } | null>(
    examFocus?.examId && examFocus?.attemptId ? { examId: examFocus.examId, attemptId: examFocus.attemptId } : null,
  );

  /* ── A focus arriving on a mounted view (post-submit handoff) opens the
   *  result; the mount-time focus was already folded into the initial state. ── */
  React.useEffect(() => {
    if (examFocus?.examId && examFocus?.attemptId) {
      setResultTarget({ examId: examFocus.examId, attemptId: examFocus.attemptId });
      setMode("result");
    }
  }, [examFocus?.examId, examFocus?.attemptId]);

  /* ── Leaving the result screen. The back button and the swipe gesture
   *  share one action, and the deep-link focus is stripped from the URL so
   *  tab-switching back and forth can't reopen the same result. ── */
  const closeResult = React.useCallback(() => {
    setMode("list");
    setResultTarget(null);
    router.replace(`${scopePrefix()}/qbank/?tab=exams`, { scroll: false });
  }, [router]);

  /* ── Swipe back: the result screen is a full-screen page, so it takes the
   *  same edge-drag gesture the folder navigation uses — NavigationStack
   *  runs on this very hook, so the two feel identical. ── */
  const resultSwipeProps = useSwipeBackDismiss({
    onDismiss: closeResult,
    direction: "horizontal",
    rtl,
  });

  const cloudOn = session != null;

  /* ── Persisted "newest release seen" watermark loads once on mount ── */
  React.useEffect(() => {
    if (!cloudOn) return;
    let stale = false;
    getAccountScopedSetting(RESULTS_SEEN_KEY)
      .then((raw) => {
        if (!stale && raw) setResultsSeenAt((cur) => Math.max(cur, Number(raw) || 0));
      })
      .catch(() => {});
    return () => { stale = true; };
  }, [cloudOn]);

  /* ── Load: cache first (instant paint), then a network refresh ── */
  const pull = React.useCallback(async () => {
    if (!cloudOn) {
      setLoading(false);
      return;
    }
    await hydrateExamCache();
    const cache = getCachedExamsSync();
    let gotData = !!cache;
    if (cache) {
      setExams(cache.exams);
      setResults(cache.results);
      setFolders(cache.folders ?? []);
      setNotConfigured(!!cache.notConfigured);
      setLoading(false);
    }
    const fresh = await refreshExamsCache();
    if (fresh) {
      gotData = true;
      setExams(fresh.exams);
      setResults(fresh.results);
      setFolders(fresh.folders ?? []);
      setNotConfigured(!!fresh.notConfigured);
    }
    // Only an empty screen with nothing behind it is a failure worth saying
    // out loud; a cached list stays usable and the next poke refreshes it.
    setLoadFailed(!gotData);
    const activeState = await loadActiveExam();
    if (activeState) {
      if (attemptIsResumable(activeState, Date.now(), activeState.clockSkewMs)) {
        setActive(activeState);
      } else {
        void clearActiveExam().then(() => setActive(null));
      }
    }
    setLoading(false);
  }, [cloudOn]);

  React.useEffect(() => {
    void pull();
  }, [pull]);

  /* ── Live refresh (realtime poke / other tabs) ── */
  React.useEffect(() => {
    const onChanged = () => {
      const fresh = getCachedExamsSync();
      if (fresh) {
        setExams(fresh.exams);
        setResults(fresh.results);
        setFolders(fresh.folders ?? []);
      }
    };
    window.addEventListener(EXAMS_EVENT, onChanged);
    return () => window.removeEventListener(EXAMS_EVENT, onChanged);
  }, []);

  /* ── A folder deleted on the server must not strand a stale selection:
   *  keep the deepest prefix that still resolves, else fall back to root —
   *  and refresh the entries' names so a rename reaches an open page. ── */
  React.useEffect(() => {
    if (selFolders.length === 0 || folders.length === 0) return;
    const expected = folderPath(folders, selFolders[selFolders.length - 1].id);
    const same =
      expected.length === selFolders.length &&
      expected.every((f, i) => f.id === selFolders[i].id && f.name === selFolders[i].name);
    if (expected.length === 0 || !same) setSelFolders(expected);
  }, [folders, selFolders]);

  /* ── Entering an attempt ── */
  // Any live local attempt hands off to the quiz engine: embedded via the
  // studio callback, standalone via /qbank?examLaunch=1.
  const enterAttempt = React.useCallback(
    (state: ActiveExamState) => {
      if (onStartExam) {
        onStartExam(state);
        return;
      }
      navigate("qbank", { examLaunch: true });
    },
    [onStartExam, navigate],
  );

  /* ── Start flow ── */
  const beginStart = (exam: ExamSummary) => {
    haptic("selection");
    if (exam.myActiveAttempt) {
      toast({ title: t("exam.errors.inProgressTitle"), description: t("exam.errors.inProgressBody") });
      return;
    }
    setStartTarget(exam);
  };

  /* Resume an in-progress attempt. Local state covers the same-device case;
   * otherwise rebuild from the server (started on another device / storage
   * cleared) — without this the button silently no-ops. */
  const resumeExam = async (exam: ExamSummary) => {
    if (busyRef.current) return;
    haptic("selection");
    if (active && active.examId === exam.id) {
      enterAttempt(active);
      return;
    }
    const attemptId = exam.myActiveAttempt?.id;
    if (!attemptId) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const payload = await fetchExamAttempt(exam.id, attemptId);
      const state = activeExamFromPayload(payload, null);
      await saveActiveExam(state);
      setActive(state);
      enterAttempt(state);
    } catch (error: unknown) {
      // The worker closes an attempt the moment it is submitted (409) or its
      // deadline + grace passes (410). The row we rendered came from the
      // cache, so drop the dead local copy and re-pull: the exam then renders
      // the state it is actually in instead of a button that keeps failing.
      if (error instanceof CloudApiError && (error.status === 409 || error.status === 410)) {
        const expired = error.status === 410;
        haptic("error");
        if (active && active.examId === exam.id) {
          await clearActiveExam();
          setActive(null);
        }
        toast({
          title: t(expired ? "exam.errors.deadlinePassedTitle" : "exam.errors.alreadySubmittedTitle"),
          description: t(expired ? "exam.errors.deadlinePassedBody" : "exam.errors.alreadySubmittedBody"),
        });
        void pull();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      toast({ title: t("exam.errors.startFailedTitle"), description: message, variant: "destructive" });
      haptic("error");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const confirmStart = async () => {
    const exam = startTarget;
    if (!exam || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const payload = await startExamAttempt(exam.id);
      const state = activeExamFromPayload(payload, active);
      await saveActiveExam(state);
      setActive(state);
      setStartTarget(null);
      haptic("success");
      enterAttempt(state);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      toast({ title: t("exam.errors.startFailedTitle"), description: message, variant: "destructive" });
      haptic("error");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  /* ── Render: not signed in ── */
  if (!cloudOn && mode === "list") {
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <EmptyState
            icon={LogIn}
            title={t("exam.hub.signInTitle")}
            description={t("exam.hub.signInBody")}
            actions={
              <Button asChild size="sm">
                <a href="/login/">{t("exam.hub.signInAction")}</a>
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  /* ── Render: one result ── */
  if (mode === "result" && resultTarget) {
    return (
      <Motion.div
        {...resultSwipeProps}
        className="flex min-h-0 flex-1 flex-col bg-background"
      >
        <ExamResultView
          examId={resultTarget.examId}
          attemptId={resultTarget.attemptId}
          onBack={closeResult}
          onReview={onReviewExamResult}
        />
      </Motion.div>
    );
  }

  /* ── Render: list ── */
  const now = Date.now();
  // Folder position (Content-tab style): the deepest selFolders entry is the
  // current folder; the root is the layer above the top-level folders.
  const folderId = selFolders.length > 0 ? selFolders[selFolders.length - 1].id : null;
  const examById = new Map(exams.map((e) => [e.id, e]));
  // My results = submitted/expired tries of released exams. In-progress
  // rows ride the same feed (the tracker shares the cache) but surface in
  // the exam cards' Resume affordance, never as results.
  const scoredResults = results.filter((r) => r.status !== "in_progress" && r.examReleased !== false);
  /* ── One scope per layer. The root lists the exams that belong to no
   *  folder; a folder lists its subtree. A foldered exam shows ONLY inside
   *  its folder — the root already carries the folder card, so listing its
   *  exams there too double-counts them and makes the tree meaningless.
   *
   *  Every layer renders ITS OWN scope. Sharing one scope (the deepest
   *  selected folder) made the root morph into the folder's content the
   *  moment a folder was opened: the home layer sits fixed behind the
   *  sliding page, so the folder's exams flashed in for a split second
   *  before the page covered them. ── */
  const scopeFor = (id: string | null) => {
    if (id == null) {
      return {
        exams: exams.filter((e) => e.folderId == null),
        // The results follow the exam list: the root shows the results of the
        // unfiled exams, a folder the results of its subtree. A released score
        // for a foldered exam is reached by opening that folder — and either
        // way the notification centre announces it.
        results: scoredResults.filter((r) => {
          const exam = examById.get(r.examId);
          return exam == null || exam.folderId == null;
        }),
      };
    }
    const ids = new Set(folderSubtreeIds(folders, id));
    return {
      exams: examsInSubtree(exams, folders, id),
      results: scoredResults.filter((r) => {
        const exam = examById.get(r.examId);
        return exam != null && exam.folderId != null && ids.has(exam.folderId);
      }),
    };
  };
  const currentScope = scopeFor(folderId);
  const releasedResults = currentScope.results;

  const canStart = (e: ExamSummary): boolean => canStartExam(e, now);

  const windowState = (e: ExamSummary): "not-open" | "open" | "closed-window" => {
    if (e.availableFrom != null && now < e.availableFrom) return "not-open";
    if (e.availableUntil != null && now > e.availableUntil) return "closed-window";
    return "open";
  };

  /* ── "New results" watermark: the newest release instant the student has
   *  seen. Opening the submenu marks everything released so far as seen ── */
  const resultsSeenTs = (r: ExamResultSummary): number =>
    examById.get(r.examId)?.releasedAt ?? r.submittedAt ?? 0;
  // The watermark follows the scope: the root marks the releases it shows as
  // seen, a folder the releases of its subtree. Marking the root seen must
  // not swallow the dot of a folder that has a newer release waiting.
  const newestReleasedTs = releasedResults.reduce<number>(
    (max, r) => Math.max(max, resultsSeenTs(r)),
    0,
  );
  const newResultsCount = releasedResults.filter((r) => resultsSeenTs(r) > resultsSeenAt).length;
  const markResultsSeen = () => {
    if (newestReleasedTs <= resultsSeenAt) return;
    setResultsSeenAt(newestReleasedTs);
    void idbSettings.set(accountScopedKey(RESULTS_SEEN_KEY), String(newestReleasedTs));
  };

  /* ── The top-right opener — hidden entirely when there is nothing to
   *  show. Declared before the shared sections that reference it. ── */
  const resultsButton = (
    <Button
      variant="ghost"
      size="icon"
      aria-label={t("exam.hub.results")}
      title={newResultsCount > 0 ? t("exam.hub.resultsNew") : t("exam.hub.results")}
      onClick={() => { haptic("selection"); markResultsSeen(); setResultsOpen(true); }}
      className="relative text-muted-foreground hover:text-foreground"
    >
      <Trophy className="size-4" />
      {newResultsCount > 0 && (
        <span
          aria-hidden
          className="absolute end-0.5 top-0.5 block size-2.5 rounded-full bg-warning ring-2 ring-background"
        />
      )}
    </Button>
  );

  /* ── Content-tab style layering: the home layer is the root level and
   *  every selected folder pushes one slide-in subpage (NavigationStack).
   *  Folder cards mirror the QBank Content tab's folder cards exactly. ── */
  const rootChildren = folderChildren(folders, null);
  const directCounts = folderExamCounts<ExamSummary>(exams);
  const subtreeCount = (id: string) =>
    folderSubtreeIds(folders, id).reduce((n, fid) => n + (directCounts.get(fid) ?? 0), 0);

  /* ── The exam sections of ONE layer: the state-grouped rows of that
   *  layer's own scope. Every layer renders its own — the home layer sits
   *  fixed behind the sliding folder page, so a shared element made the root
   *  morph into the folder's content mid-transition (the folder's exams
   *  flashed in for a split second behind the page). ── */
  const renderExamSections = (
    scope: { exams: ExamSummary[]; results: ExamResultSummary[] },
    layerFolders: ExamFolderInfo[],
    isCurrentLayer: boolean,
  ) => {
    // In progress: regardless of exam state (closing the exam never strands a
    // running attempt — the server resumes it); "converted" can't happen with
    // an attempt in flight (convert refuses while attempts are in progress).
    // Resume is only offered while the worker would still serve the attempt:
    // in progress and inside deadline + grace. Past that the attempt was
    // submitted or graded from its autosaved answers, so it belongs in the
    // awaiting section, not behind a button that answers 409/410.
    const liveAttempt = (e: ExamSummary) => (e.status === "converted" ? null : e.myActiveAttempt);
    const inProgress = scope.exams.filter((e) => {
      const attempt = liveAttempt(e);
      return attempt != null && attemptIsResumable(attempt, now);
    });
    // Attempts the worker has already closed: submitted elsewhere, graded, or
    // graded from autosave after the deadline. Released ones are results and
    // live in My results, so only the still-awaiting ones render here.
    const closedAttempts = scope.exams.filter((e) => {
      const attempt = liveAttempt(e);
      return attempt != null && !attemptIsResumable(attempt, now) && !e.released;
    });
    // Available: active AND startable. Released ≠ finished: an exam whose
    // grades were already released can still be re-takeable while its window
    // is open, so "released" does NOT exclude it here.
    const openExams = scope.exams.filter((e) => !e.myActiveAttempt && e.status === "active");
    const awaiting = scope.exams.filter(
      (e) => e.myAttempts > 0 && !e.myActiveAttempt && !e.released && (e.status === "active" || e.status === "closed"),
    );
    // One list: a just-closed attempt is the freshest thing the student has,
    // so it leads the section.
    const awaitingRows = [...closedAttempts, ...awaiting];
    // The My-results opener belongs to the visible layer only: it opens the
    // results of the CURRENT scope, and a stale copy riding a layer behind
    // the stack would flash the wrong count during the slide.
    const layerResults = isCurrentLayer ? scope.results : [];
    return (
      <>
      {/* ── In progress ── */}
          {inProgress.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <SectionHeading icon={Hourglass}>{t("exam.hub.inProgress")}</SectionHeading>
              {inProgress.map((e) => (
                <ExamRow
                  key={e.id}
                  exam={e}
                  t={t}
                  lang={lang}
                  primaryLabel={t("exam.hub.resume")}
                  primaryIcon={PlayCircle}
                  tone="progress"
                  onPrimary={() => void resumeExam(e)}
                />
              ))}
            </section>
          )}

          {/* ── Available ── */}
          {openExams.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <SectionHeading icon={Lock} actions={layerResults.length > 0 ? resultsButton : undefined}>{t("exam.hub.available")}</SectionHeading>
              {openExams.map((e) => {
                const startable = canStart(e);
                const ws = windowState(e);
                return (
                  <ExamRow
                    key={e.id}
                    exam={e}
                    t={t}
                    lang={lang}
                    tone="available"
                    badge={
                      ws === "not-open" ? (
                        <Badge variant="outline" className="gap-1">
                          <CalendarClock className="size-3" />
                          {t("exam.hub.notOpenYet")}
                        </Badge>
                      ) : ws === "closed-window" ? (
                        <Badge variant="outline" className="gap-1 text-muted-foreground">
                          {t("exam.hub.windowClosed")}
                        </Badge>
                      ) : undefined
                    }
                    meta={formatWindow(e.availableFrom, e.availableUntil, lang === "ar" ? AR_DATE_LOCALE : "en", t("exam.hub.windowAlways"))}
                    attemptsLabel={
                      e.attemptsPolicy === "single"
                        ? t("exam.hub.singleAttempt")
                        : e.maxAttempts != null
                          ? t("exam.hub.multiAttempt", { max: String(e.maxAttempts), used: String(e.myAttempts) })
                          : t("exam.hub.unlimitedAttempts")
                    }
                    primaryDisabled={!startable}
                    primaryLabel={t("exam.hub.start")}
                    primaryIcon={PlayCircle}
                    onPrimary={() => beginStart(e)}
                  />
                );
              })}
            </section>
          )}

          {/* ── Submitted, awaiting results ── */}
          {awaitingRows.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <SectionHeading icon={Hourglass}>{t("exam.hub.awaiting")}</SectionHeading>
              {awaitingRows.map((e) => (
                <ExamRow
                  key={e.id}
                  exam={e}
                  t={t}
                  lang={lang}
                  tone="muted"
                  badge={
                    closedAttempts.includes(e) ? (
                      <Badge variant="outline" className="gap-1">
                        <CalendarClock className="size-3" />
                        {t("exam.hub.deadlinePassed")}
                      </Badge>
                    ) : e.releaseAt != null && e.releaseAt > now ? (
                      <Badge variant="outline" className="gap-1">
                        <CalendarClock className="size-3" />
                        {t("exam.hub.resultsOn", { date: new Date(e.releaseAt).toLocaleString(lang === "ar" ? AR_DATE_LOCALE : "en", { dateStyle: "medium", timeStyle: "short" }) })}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="gap-1"><Hourglass className="size-3" />{t("exam.hub.awaitingBadge")}</Badge>
                    )
                  }
                />
              ))}
              <p className="px-1 text-xs text-muted-foreground">{t("exam.hub.awaitingNote")}</p>
            </section>
          )}

          {/* ── No Available section but graded tries exist: keep the results
               submenu reachable (it normally rides the Available heading). ── */}
          {openExams.length === 0 && layerResults.length > 0 && (
            <div className="flex justify-end">{resultsButton}</div>
          )}

          {/* A layer holding only folders is not empty — the folder cards
              above already show what it contains. */}
          {scope.exams.length === 0 && layerFolders.length === 0 && (
            <div className="mt-6 flex justify-center">
              {loadFailed ? (
                <EmptyState
                  icon={FileBadge}
                  title={t("exam.hub.loadFailedTitle")}
                  description={t("exam.hub.loadFailedBody")}
                  actions={
                    <Button variant="outline" size="sm" onClick={() => { haptic("light"); void pull(); }}>
                      <RefreshCw className="size-3.5" />
                      {t("exam.hub.refresh")}
                    </Button>
                  }
                />
              ) : notConfigured ? (
                <EmptyState icon={FileBadge} title={t("exam.hub.notConfiguredTitle")} description={t("exam.hub.notConfiguredBody")} />
              ) : (
                <EmptyState
                  icon={FileBadge}
                  title={t("exam.hub.emptyTitle")}
                  description={t("exam.hub.emptyBody")}
                  actions={
                    <Button variant="outline" size="sm" onClick={() => { haptic("light"); void pull(); }}>
                      <RefreshCw className="size-3.5" />
                      {t("exam.hub.refresh")}
                    </Button>
                  }
                />
              )}
            </div>
          )}
      </>
    );
  };

  const renderFolderGrid = (children: ExamFolderInfo[]) => (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {children.map((folder, idx) => (
        <ExamFolderCard
          key={folder.id}
          folder={folder}
          index={idx}
          count={subtreeCount(folder.id)}
          onOpen={() => { haptic("selection"); setSelFolders((cur) => [...cur, folder]); }}
        />
      ))}
    </div>
  );

  /* ── My-results submenu: the graded-tries list lives on its own
   *  NavigationStack layer (swipe-back / back row) instead of cluttering
   *  every exam page. The gear-grade rows stay subtree-scoped exactly like
   *  the sections they left. ── */
  const resultsRows = releasedResults.map((r) => {
    const passed = r.passingPercent == null ? null : (r.scorePercent ?? 0) >= r.passingPercent;
    const provisional = r.gradingStatus === "pending";
    return (
      <ExamRow
        key={r.attemptId}
        result={r}
        t={t}
        lang={lang}
        tone="result"
        badge={
          <>
            {provisional && (
              <Badge variant="outline" className="gap-1 text-warning">
                <Hourglass className="size-3" />
                {t("exam.hub.gradingInProgress")}
              </Badge>
            )}
            <Badge variant="outline" className={cn("gap-1", !provisional && passed === true ? "text-success" : !provisional && passed === false ? "text-destructive" : undefined)}>
              <CheckCircle2 className="size-3" />
              {r.scorePercent != null ? formatPercent(lang, Math.round(r.scorePercent * 10) / 10) : "—"}
              {!provisional && passed === true && ` · ${t("exam.hub.passed")}`}
              {!provisional && passed === false && ` · ${t("exam.hub.failed")}`}
            </Badge>
          </>
        }
        primaryLabel={t("exam.hub.viewResult")}
        primaryIcon={RotateCcw}
        onPrimary={() => {
          haptic("selection");
          setResultTarget({ examId: r.examId, attemptId: r.attemptId });
          setMode("result");
        }}
      />
    );
  });

  const homeLayer = (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:px-6 md:py-8 lg:px-8">
      {rootChildren.length > 0 && renderFolderGrid(rootChildren)}
      {renderExamSections(scopeFor(null), rootChildren, selFolders.length === 0)}
    </div>
  );

  /* ── My-results submenu page: slides in above whatever layer holds the
   *  opener (root or a folder), so the results stay subtree-scoped. ── */
  const resultsPage = (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:px-6 md:py-8 lg:px-8">
      <div>
        <button
          onClick={() => { haptic("light"); setResultsOpen(false); }}
          className="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
          {folderId != null ? (folders.find((f) => f.id === folderId)?.name ?? t("exam.hub.folders.all")) : t("exam.hub.folders.all")}
        </button>
        <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
          <FileBadge className="size-3.5" style={{ color: ENGINE_META.exam.color }} />
          <span style={{ color: ENGINE_META.exam.color }}>{t("engine.exam")}</span>
        </div>
        <h1 className="mb-1 text-2xl font-bold tracking-tight md:text-3xl">{t("exam.hub.results")}</h1>
        <p className="text-sm text-muted-foreground">{t("exam.hub.resultsCount", { n: String(releasedResults.length) })}</p>
      </div>
      <section className="flex flex-col gap-2.5">{resultsRows}</section>
    </div>
  );

  const folderPage = (folder: ExamFolderInfo, depth: number) => {
    const children = folderChildren(folders, folder.id);
    const color = ENGINE_META.exam.color;
    // Folder cards mirror the Content tab's folder pages: engine label row,
    // display heading, and a stats line (subtree counts, always three spans
    // so the height never shifts when an exam's window opens).
    const subScoped = examsInSubtree(exams, folders, folder.id);
    const subOpen = subScoped.filter((e) => !e.myActiveAttempt && e.status === "active").length;
    // Folder stat counts only attempts that can still be resumed: a closed one
    // is awaiting results, not work in progress.
    const subWip = subScoped.filter((e) => {
      const attempt = e.status === "converted" ? null : e.myActiveAttempt;
      return attempt != null && attemptIsResumable(attempt, now);
    }).length;
    return (
      <div key={folder.id} className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:px-6 md:py-8 lg:px-8">
        <div>
          <button
            onClick={() => { haptic("light"); setSelFolders((cur) => cur.slice(0, depth)); }}
            className="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
            {depth > 0 ? selFolders[depth - 1].name : t("exam.hub.folders.all")}
          </button>
        </div>
        <div>
          <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
            <FileBadge className="size-3.5" style={{ color }} />
            <span style={{ color }}>{t("engine.exam")}</span>
          </div>
          <h1 className="mb-1 text-2xl font-bold tracking-tight md:text-3xl">{folder.name}</h1>
          <p className="text-sm text-muted-foreground">
            {t("exam.hub.folders.exams", { n: String(subtreeCount(folder.id)) })}
            {" · "}
            {t("exam.hub.folders.availableNow", { n: String(subOpen) })}
            {" · "}
            {t("exam.hub.folders.inProgress", { n: String(subWip) })}
          </p>
        </div>
        {children.length > 0 && renderFolderGrid(children)}
        {renderExamSections(scopeFor(folder.id), children, depth === selFolders.length - 1)}
      </div>
    );
  };

  /* ── Loading mirrors the Content tab's skeleton — same folder-card grid
   *  the real home settles into. A centered spinner read as a different app. ── */
  if (loading) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <SkeletonCard key={i} lines={2} />
            ))}
          </div>
        </div>
      </div>
    );
  }

  /* ── Content-tab style layering: the home layer is the root level and
   *  every selected folder pushes one slide-in subpage (NavigationStack).
   *  Folder cards mirror the QBank Content tab's folder cards exactly. ── */
  if (mode === "list") {
    return (
      <>
        <NavigationStack
          className="flex-1 min-h-0"
          homeClassName="osler-page"
          subpageClassName="osler-page"
          rtl={rtl}
          home={homeLayer}
          subpage={resultsOpen
            ? [...selFolders.map((folder, depth) => folderPage(folder, depth)), resultsPage]
            : selFolders.map((folder, depth) => folderPage(folder, depth))}
          onBack={() => {
            haptic("light");
            if (resultsOpen) setResultsOpen(false);
            else setSelFolders((cur) => cur.slice(0, -1));
          }}
        />

        {/* ── Start confirmation ── */}
        <Dialog open={startTarget != null} onOpenChange={(o) => !o && !busy && setStartTarget(null)}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{startTarget ? t("exam.start.title", { title: startTarget.title }) : ""}</DialogTitle>
              <DialogDescription>{t("exam.start.body")}</DialogDescription>
            </DialogHeader>
            {startTarget && (
              <ul className="flex flex-col gap-2 rounded-lg bg-muted/40 p-3 text-sm">
                <li className="flex items-center gap-2">
                  <Info className="size-3.5 text-primary shrink-0" />
                  {t("exam.start.ruleQuestions", { n: String(startTarget.questionCount) })}
                </li>
                <li className="flex items-center gap-2">
                  <Hourglass className="size-3.5 text-primary shrink-0" />
                  {t("exam.start.ruleDuration", { minutes: String(startTarget.durationMinutes) })}
                </li>
                <li className="flex items-center gap-2">
                  <Users className="size-3.5 text-primary shrink-0" />
                  {startTarget.attemptsPolicy === "single"
                    ? t("exam.start.ruleSingle")
                    : startTarget.maxAttempts != null
                      ? t("exam.start.ruleMulti", { max: String(startTarget.maxAttempts) })
                      : t("exam.start.ruleMultiUnlimited")}
                </li>
                {startTarget.passingPercent != null && (
                  <li className="flex items-center gap-2">
                    <Trophy className="size-3.5 text-primary shrink-0" />
                    {t("exam.start.rulePassMark", { mark: String(startTarget.passingPercent) })}
                  </li>
                )}
                <li className="flex items-start gap-2 text-muted-foreground">
                  <Flag className="mt-0.5 size-3.5 shrink-0" />
                  {t("exam.start.rulesFinePrint")}
                </li>
              </ul>
            )}
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setStartTarget(null)} disabled={busy}>
                {t("common.cancel")}
              </Button>
              <Button size="sm" onClick={() => void confirmStart()} disabled={busy} className="gap-1.5">
                <PlayCircle className="size-3.5" />
                {t("exam.start.confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  return null;
}

/* ── One row in every list section (exam or released result) ───────────── */

interface ExamRowCommonProps {
  t: ReturnType<typeof useI18n>["t"];
  lang: string;
  tone: "progress" | "available" | "muted" | "result";
  badge?: React.ReactNode;
  meta?: string;
  attemptsLabel?: string;
  primaryLabel?: string;
  primaryIcon?: React.ComponentType<{ className?: string }>;
  primaryDisabled?: boolean;
  onPrimary?: () => void;
}

function ExamRow(props: ({ exam: ExamSummary } | { result: ExamResultSummary }) & ExamRowCommonProps) {
  const { t } = props;
  const isResult = "result" in props;
  const title = isResult ? props.result.title : props.exam.title;
  const duration = isResult ? null : props.exam.durationMinutes;
  const questionCount = isResult ? props.result.totalQuestions : props.exam.questionCount;
  const submittedAt = isResult ? props.result.submittedAt : null;
  const auto = isResult ? props.result.autoSubmitted : false;

  return (
    <Motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-xl border p-4",
        props.tone === "progress" && "border-primary/40 bg-primary/5",
        props.tone === "available" && "border-border bg-muted/20",
        props.tone === "muted" && "border-border bg-muted/10",
        props.tone === "result" && "border-border bg-muted/20",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-semibold">{title}</span>
          {props.badge}
          {auto && <Badge variant="outline" className="text-warning">{t("exam.hub.autoSubmitted")}</Badge>}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {duration != null && (
            <span className="inline-flex items-center gap-1">
              <Hourglass className="size-3" />
              {t("exam.hub.rowDuration", { minutes: String(duration) })}
            </span>
          )}
          {questionCount != null && questionCount > 0 && (
            <span>{t("exam.hub.rowQuestions", { n: String(questionCount) })}</span>
          )}
          {submittedAt != null && (
            <span>{new Date(submittedAt).toLocaleDateString(props.lang === "ar" ? AR_DATE_LOCALE : "en")}</span>
          )}
          {props.attemptsLabel && <span>{props.attemptsLabel}</span>}
        </div>
        {props.meta && <div className="mt-1 text-2xs text-muted-foreground">{props.meta}</div>}
      </div>
      {props.onPrimary && props.primaryLabel && (
        <Button
          size="sm"
          variant={props.tone === "progress" ? "default" : "outline"}
          onClick={props.onPrimary}
          disabled={props.primaryDisabled}
          className="gap-1.5"
        >
          {props.primaryIcon && <props.primaryIcon className="size-3.5" />}
          {props.primaryLabel}
          <ChevronRight className="size-3.5 opacity-60 rtl-flip-x" />
        </Button>
      )}
    </Motion.div>
  );
}

/* ── Folder card (Content-tab style) ───────────────────────────────────── */

/**
 * One folder card in the exam grid, mirroring the QBank Content tab's folder
 * cards (icon chip in the engine tint + name + subtree count + chevron).
 * Opening a card pushes a slide-in folder layer in the NavigationStack.
 */
function ExamFolderCard({
  folder,
  count,
  index,
  onOpen,
}: {
  folder: ExamFolderInfo;
  count: number;
  index: number;
  onOpen: () => void;
}) {
  const { t, rtl } = useI18n();
  const color = ENGINE_META.exam.color;
  return (
    <button
      type="button"
      aria-label={folder.name}
      onClick={onOpen}
      className="osler-fade-in flex w-full cursor-pointer flex-col gap-3 rounded-xl border border-border bg-card p-5 text-start transition-[border-color,box-shadow,background-color,transform,width] hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 group"
      style={{ animationDelay: `${Math.min(index, 10) * 0.04}s` }}
    >
      <div className="flex items-center gap-3.5">
        <div
          className="flex size-12 shrink-0 items-center justify-center rounded-xl"
          style={{ backgroundColor: `color-mix(in oklch, ${color} 12%, transparent)`, color }}
        >
          <Folder className="size-6" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold leading-snug text-foreground">{folder.name}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("exam.hub.folders.exams", { n: String(count) })}</p>
        </div>
      </div>
      <div className="flex min-h-7 items-center justify-between gap-3">
        <span className="text-xs text-muted-foreground/50">{t("exam.hub.folders.browse")}</span>
        <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground/40 transition-colors group-hover:text-primary", rtl && "rtl-flip-x")} />
      </div>
    </button>
  );
}

