"use client";

import * as React from "react";
import { animate } from "framer-motion";
import { useRouter } from "next/navigation";
import { Flag, X, Clock, Play, RotateCcw, ListChecks, Loader2, Timer, FileText, Trash2, Eye, CheckCircle2, Activity, History, ArrowRight, BarChart3, Target, PlayCircle, FileBadge, Hourglass, CircleAlert, Bookmark } from "lucide-react";
import { loadContentByUid, loadNodeByUid, ENGINE_META } from "@/lib/osler/content";
import { toast } from "@/hooks/use-toast";
import {
  contentToQuestions as poolContentToQuestions,
  filterPoolByProgress,
  recordIsWrong,
  recordIsFlagged,
  type PoolQuestion,
  type OnlyMode,
} from "@/lib/osler/qbank-pool";
import type { ProgressResolution } from "@/lib/osler/types";
import { RetakeResolutionDialog } from "@/components/osler/qbank/retake-resolution-dialog";
import type { AnyContent, EngineType, ContentTreeNode } from "@/lib/osler/types";
import { storage, sessions, quizSettings, type SavedSession, type WrittenDraft, type HighlightItem, type QuestionRecord } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";
import {
  SectionHeading, StatTile, EmptyState, LoadingState, MetricBar, SectionList, SectionItem,
  SegmentedControl, AnimatedDisclosure, Pill, OslerCard,
} from "@/components/osler/ui-primitives";
import { SparkTrend, defaultSparkDelta } from "@/components/osler/analytics-spark";
import { TrackerTree, type TrackerTreeNode } from "@/components/osler/tracker-tree";
import { TrackerPreviewSheet, type TrackerPreviewItem } from "@/components/osler/tracker-preview";
import { generateResultsPdf, generateDashboardPdf, downloadPdf, type FullQuestion } from "@/lib/osler/pdf";
import { type PdfExportOptions } from "@/components/osler/pdf-export-dialog";
import { PdfExportDialog } from "@/components/osler/lazy-tools";
import { Checkbox } from "@/components/ui/checkbox";
import { useExamTries } from "@/components/osler/exams/tracker-exam-results";
import type { ExamResultSummary } from "@/lib/osler/cloud";
import { useOslerSession } from "@/lib/osler/session-context";
import { RECENT_SESSION_PREVIEW_COUNT, TestMode, SessionData, PackEntry, formatTime, formatMs, sessionDurationSec, remapSessionIndexMaps } from "./shared";




































































/** Delta formatters for SparkTrend, hoisted to module scope.
 *
 *  SparkTrend is React.memo'd, and these were inline arrows at each call site,
 *  so every TrackerTab render produced three fresh function identities and the
 *  memo never hit — re-rendering the charts on progress ticks that changed
 *  nothing about them. */
const percentDeltaFormatter = (first: number, last: number) => `${defaultSparkDelta(first, last)}%`;
const durationDeltaFormatter = (first: number, last: number) => {
  const diff = last - first;
  const sign = diff > 0 ? "+" : diff < 0 ? "\u2212" : "";
  return `${sign}${formatMs(Math.abs(diff))}`;
};

export function TrackerTab({
  data,
  sessions: sessionList,
  onDelete,
  onStartCustomSession,
  onResume,
  onLoadPack,
}: {
  data: { items: PackEntry[]; trees: Record<string, ContentTreeNode[]> } | null;
  sessions: SavedSession[];
  onDelete: (id: string) => void;
  /** Resume the active in-progress session in place. */
  onResume?: () => boolean;
  /** Review a past session (read-only) or retake just its wrong questions.
   *  Both build a pool from the session's questionRefs/sourceUids. */
  onStartCustomSession?: (
    pool: PoolQuestion[],
    meta: {
      title: string;
      engine: EngineType;
      mode?: TestMode;
      dismissAfterCorrect?: boolean;
      isReview?: boolean;
      onlyMode?: OnlyMode;
      progressResolution?: ProgressResolution;
      savedDrafts?: Record<string, WrittenDraft>;
      savedRubricState?: Record<string, boolean[]>;
      savedAnswers?: Record<number, number>;
      savedRevealed?: Record<number, boolean>;
      savedFlagged?: Record<number, boolean>;
      savedRatings?: Record<string, "easy" | "hard" | "unknown">;
      savedQuestionTimes?: Record<string, number>;
      savedHighlights?: Record<number, HighlightItem[]>;
    }
  ) => void;
  /** Lazily fetch a pack's content JSON when it's not yet cached.
   *  Mirrors the prop passed to ContentTab — without this, the tracker
   *  preview can't render question stems/choices for packs the user
   *  hasn't already opened in the Content tab. */
  onLoadPack?: (node: ContentTreeNode) => Promise<AnyContent | null>;
}) {
  const { t, rtl, lang } = useI18n();
  const router = useRouter();
  const { username } = useOslerSession();
  const [, force] = React.useReducer((x) => x + 1, 0);
  React.useEffect(() => {
    const unsub = storage.subscribe(force);
    const unsubHydrated = storage.onHydrated(force);
    return () => {
      unsub();
      unsubHydrated();
    };
  }, []);

  // Selection of question records for the "Start review session" action.
  const [selectedKeys, setSelectedKeys] = React.useState<Set<string>>(new Set());
  // "Keep in tracker" vs "Remove once answered correctly".
  const [dismissAfterCorrect, setDismissAfterCorrect] = React.useState(false);
  // Show dismissed records in the wrong & flagged list (P5-6).
  const [showDismissed, setShowDismissed] = React.useState(false);
  // Pack currently open in the tracker preview sheet.
  const [previewUid, setPreviewUid] = React.useState<string | null>(null);
  // Wrong/Flagged tracker lane + how a newer attempt resolves an older miss.
  // The choice is shared with review sessions launched from here.
  const [lane, setLane] = React.useState<"wrong" | "flagged" | "dismissed">("wrong");
  const [progressResolution, setProgressResolution] = React.useState<ProgressResolution>(
    quizSettings.getSync().progressResolution ?? "override",
  );


  // Active in-progress session (resumable) — reactive across saves/clears so
  // the panel appears the moment work is paused mid-test.
  const [activeSession, setActiveSession] = React.useState<SessionData | null>(null);
  React.useEffect(() => {
    const refresh = () => setActiveSession((sessions.getActive() as SessionData | null));
    refresh();
    const unsubActive = sessions.subscribeActive(refresh);
    const unsubHydrated = storage.onHydrated(refresh);
    return () => {
      unsubActive();
      unsubHydrated();
    };
  }, []);

  const activeAnsweredCount = activeSession ? Object.keys(activeSession.answers ?? {}).length : 0;
  const activeFlaggedCount = activeSession
    ? Object.values(activeSession.flagged ?? {}).filter(Boolean).length
    : 0;
  const activeProgressPct = activeSession && activeSession.questions.length
    ? Math.round((activeAnsweredCount / activeSession.questions.length) * 100)
    : 0;

  // Past-session PDF export + busy/error state for replay actions.
  const [sessionPdfOpen, setSessionPdfOpen] = React.useState(false);
  const [sessionPdfTargetId, setSessionPdfTargetId] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  // Retake resolution popup: the pending session awaiting the user's
  // override/accumulate choice before a wrong-only retake starts.
  const [retakeAsk, setRetakeAsk] = React.useState<SavedSession | null>(null);
  const [retakeResolution, setRetakeResolution] = React.useState<ProgressResolution>(
    quizSettings.getSync().progressResolution ?? "override"
  );
  const [retakeRemember, setRetakeRemember] = React.useState(true);
  const [sessionError, setSessionError] = React.useState<string | null>(null);

  // Build a uid → content map for resolving question text on expand.
  const contentByUid = React.useMemo(() => {
    const map = new Map<string, AnyContent>();
    if (!data) return map;
    for (const { node, content } of data.items) {
      if (content) map.set(node.uid, content);
    }
    return map;
  }, [data]);

  // Build a uid → node map so rebuilt review pools can stamp the origin node
  // (sourcePath/sourceCategory) for question image resolution.
  const nodeByUid = React.useMemo(() => {
    const map = new Map<string, ContentTreeNode>();
    if (!data) return map;
    for (const { node } of data.items) {
      map.set(node.uid, node);
    }
    return map;
  }, [data]);

  // P5-2: overall progress.
  const overall = React.useMemo(() => {
    const all = storage.allProgress();
    let attempted = 0;
    let correct = 0;
    let wrong = 0;
    let flagged = 0;
    for (const p of all) {
      attempted += p.attempted;
      correct += p.correct;
      wrong += p.wrong;
      flagged += p.flagged;
    }
    return { attempted, correct, wrong, flagged, accuracy: attempted > 0 ? Math.round((correct / attempted) * 100) : 0 };
  }, [data, force]);

  // P5-9: per-question pacing + first-try accuracy across every record.
  // avgTime uses each record's latest attempt duration (timeMs) — the truest
  // read of how the user answers *now*. firstTry uses the frozen
  // firstAttemptCorrect flag so repeats never dilute the first-try metric.
  const timingStats = React.useMemo(() => {
    const records = storage.allRecords();
    const timed = records.filter((r) => (r.timeMs ?? 0) > 0);
    const avgTimeMs = timed.length
      ? Math.round(timed.reduce((sum, r) => sum + (r.timeMs ?? 0), 0) / timed.length)
      : 0;
    const withFirstTry = records.filter((r) => r.firstAttemptCorrect != null);
    const firstTryAcc = withFirstTry.length
      ? Math.round((withFirstTry.filter((r) => r.firstAttemptCorrect).length / withFirstTry.length) * 100)
      : 0;
    return { avgTimeMs, firstTryAcc, timedCount: timed.length };
  }, [force]);

  // The last 10 completed sessions with answers, oldest → newest. All three
  // sparklines below filtered, sorted and sliced the same list, so it is
  // derived once here instead of three times over every session a student has.
  // Sorted defensively rather than assuming `sessionList`'s incoming order;
  // `filter` returns a fresh array, so the sort cannot mutate the prop.
  const recentTrendSessions = React.useMemo(
    () => sessionList
      .filter((s) => !!s.completedAt && s.answeredCount > 0)
      .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))
      .slice(-10),
    [sessionList],
  );

  // Per-session accuracy, oldest → newest, for the last 10 completed
  // sessions in this tracker — feeds the accuracy tile's <SparkTrend>.
  const accuracyTrend = React.useMemo(
    () => recentTrendSessions.map((s) => Math.round((s.correctCount / s.answeredCount) * 100)),
    [recentTrendSessions],
  );

  // Per-session average question time (ms), oldest → newest, last 10 —
  // feeds the avg-time tile's <SparkTrend>. Falls back to 0 for sessions
  // with no captured questionTimes (the SparkTrend filters non-finite
  // values, so a 0 just becomes a flat baseline point).
  const avgTimeTrend = React.useMemo(
    () => recentTrendSessions.map((s) => {
      const times = s.questionTimes ? Object.values(s.questionTimes) : [];
      if (times.length === 0) return 0;
      return Math.round(times.reduce((sum, t) => sum + t, 0) / times.length);
    }),
    [recentTrendSessions],
  );

  // Per-session first-try accuracy (%), oldest → newest, last 10 — feeds
  // the first-try tile's <SparkTrend>. A session's first-try rate is the
  // fraction of questions answered correctly on the first reveal (no retry).
  // We approximate it from the session's correctCount vs answeredCount —
  // the true first-try flag lives on the question records, but for a per-
  // session trend this is a good proxy that matches the accuracy tile's
  // computation method.
  //
  // That identity is exact, so this binds the accuracy array rather than
  // re-deriving the same numbers with a second full pass. It stays a separate
  // binding on purpose: it is a different metric that only *happens* to share
  // the proxy today, so switching this tile to the real first-try flag should
  // not require touching the accuracy tile's data.
  const firstTryTrend = accuracyTrend;

  // Recent sessions preview — see recentMerged below: the preview budget is
  // now shared between practice sessions and released exam scores. The full
  // practice list lives on the dedicated /qbank/history page so the tracker
  // tab stays scannable.

  // ── Exam tries (proctored attempts from the cloud) fold into the tracker's
  //  native anatomy — never a mirrored list: actives join In-Progress, released
  //  scores join Recent sessions, and the Overview gains summary tiles. The
  //  full archive stays in the QBank Exams tab. ──
  const examTries = useExamTries();
  const hasExamTries = examTries.actives.length > 0 || examTries.results.length > 0;
  const examAvg = React.useMemo(() => {
    const scored = examTries.results.filter((r) => r.scorePercent != null);
    if (scored.length === 0) return null;
    return Math.round((scored.reduce((sum, r) => sum + (r.scorePercent ?? 0), 0) / scored.length) * 10) / 10;
  }, [examTries.results]);

  type RecentRow =
    | { kind: "session"; time: number; session: SavedSession }
    | { kind: "exam"; time: number; result: ExamResultSummary };
  // Unified recent activity: practice sessions and released exam scores,
  // newest first, sharing the same preview budget. Older exam results and
  // the full exam history live on the Exams tab.
  const recentMerged = React.useMemo<RecentRow[]>(() => {
    const rows: RecentRow[] = [
      ...sessionList.map((s) => ({ kind: "session" as const, time: s.completedAt ?? s.startedAt, session: s })),
      ...examTries.results.map((r) => ({ kind: "exam" as const, time: r.submittedAt ?? 0, result: r })),
    ];
    return rows.sort((a, b) => b.time - a.time).slice(0, RECENT_SESSION_PREVIEW_COUNT);
  }, [sessionList, examTries.results]);

  // P5-4: wrong & flagged question records. We compute across ALL QBank-owned
  // pack uids (not just selected ones). Dismissed records are filtered by
  // default; showDismissed reveals them.
  const allQBankUids = React.useMemo(() => {
    if (!data) return [] as string[];
    return data.items
      .filter((e) => e.node.type === "quiz" || e.node.type === "bank" || e.node.type === "written")
      .map((e) => e.node.uid);
  }, [data]);

  type TrackerRecord = QuestionRecord & { key: string; wrong: boolean; flagged: boolean };
  const wrongAndFlagged = React.useMemo(() => {
    if (allQBankUids.length === 0) return [] as TrackerRecord[];
    // One predicate pair shared with filterPoolByProgress, so the list, its
    // counts and the review pool cannot disagree under "accumulate".
    const raw = storage.recordsForUids(allQBankUids);
    const out: TrackerRecord[] = [];
    for (const r of raw) {
      const wrong = recordIsWrong(r, progressResolution);
      const flagged = recordIsFlagged(r, progressResolution);
      if (!wrong && !flagged) continue;
      out.push({ ...r, key: `${r.uid}:${r.qid}`, wrong, flagged });
    }
    out.sort((a, b) => b.timestamp - a.timestamp);
    return out;
  }, [allQBankUids, data, progressResolution, force]);

  // If showDismissed is on, also pull dismissed records (they're filtered
  // out by wrongOrFlagged). We re-scan storage.recordsForUids and include
  // dismissed ones.
  const dismissedRecords = React.useMemo(() => {
    if (!showDismissed) return [] as TrackerRecord[];
    const all = storage.recordsForUids(allQBankUids);
    return all
      .filter((r) => r.dismissed)
      .map((r) => ({
        ...r,
        key: `${r.uid}:${r.qid}`,
        // Dismissed records are excluded from the predicates by default —
        // pass true so they can still be classified for the "show dismissed"
        // view instead of vanishing from both lanes.
        wrong: recordIsWrong(r, progressResolution, true),
        flagged: recordIsFlagged(r, progressResolution, true),
      }))
      .sort((a, b) => b.timestamp - a.timestamp);
  }, [showDismissed, allQBankUids, data, progressResolution, force]);

  const visibleRecords = showDismissed
    ? [...wrongAndFlagged, ...dismissedRecords]
    : wrongAndFlagged;
  // The active lane narrows what the tree and preview show; totals above it
  // stay global so the admin can see the whole picture at a glance.
  const totalWrong = wrongAndFlagged.filter((r) => r.wrong).length;
  const totalFlagged = wrongAndFlagged.filter((r) => r.flagged).length;
  const laneRecords = React.useMemo(() => {
    // Dismissed records are correct by construction, so they match neither
    // wrong nor flagged predicates — they need their own lane when revealed.
    if (lane === "dismissed") return showDismissed ? dismissedRecords : [];
    return visibleRecords.filter((r) => (lane === "wrong" ? r.wrong : r.flagged));
  }, [visibleRecords, dismissedRecords, lane, showDismissed]);

  // Group visible records by their pack uid so the tree can aggregate counts
  // and only render packs that actually have wrong/flagged questions.
  const recordsByUid = React.useMemo(() => {
    const map = new Map<string, TrackerRecord[]>();
    for (const rec of laneRecords) {
      const list = map.get(rec.uid);
      if (list) list.push(rec);
      else map.set(rec.uid, [rec]);
    }
    return map;
  }, [laneRecords]);

  // A resolution switch can drop the open pack out of the lane. Snapshotting
  // the previous (non-empty) items would otherwise leave a stale, inert sheet.
  React.useEffect(() => {
    if (previewUid && !recordsByUid.has(previewUid)) setPreviewUid(null);
  }, [previewUid, recordsByUid]);

  // Lazily resolve a pack's wrong/flagged records into briefable questions.
  // Cached per uid (keyed on the uid) and cleared whenever the record set
  // or the cached content map changes, so dismissals / new answers / lazy
  // content loads never render stale content.
  //
  // Important: we only cache the result when the pack's content is actually
  // loaded. If we cached entries with `question: null`, a later content load
  // would never be reflected (the cache invalidation effect runs on
  // `contentByUid` reference change, which fires — but defensively skipping
  // the cache for unloaded packs avoids any window where stale null entries
  // could be served).
  const resolveCache = React.useRef(new Map<string, TrackerPreviewItem[]>());
  const resolveItems = React.useCallback(
    (uid: string): TrackerPreviewItem[] => {
      const cached = resolveCache.current.get(uid);
      if (cached) return cached;
      const records = recordsByUid.get(uid) ?? [];
      const items: TrackerPreviewItem[] = records.map((r) => ({
        key: r.key,
        record: r,
        question: null,
        wrong: r.wrong,
        flagged: r.flagged,
      }));
      const content = contentByUid.get(uid);
      if (content && items.length > 0) {
        const pool = poolContentToQuestions(content, uid, content.meta.title, nodeByUid.get(uid));
        const byId = new Map(pool.map((q) => [q.id, q]));
        for (const it of items) it.question = byId.get(it.record.qid) ?? null;
        // Only cache once content has been resolved — otherwise we'd pin a
        // null-question snapshot that the load effect has to remember to
        // evict. Skipping the cache for unloaded packs is safer.
        resolveCache.current.set(uid, items);
      }
      return items;
    },
    [recordsByUid, contentByUid, nodeByUid],
  );

  // Invalidate the resolver cache when the record set OR the cached content
  // map changes. Without `contentByUid` in the deps, items would be cached
  // with `question: null` forever — even after the user opens a pack in the
  // Content tab (which loads its JSON) — and the preview would never show
  // the question stems/choices.
  React.useEffect(() => {
    resolveCache.current.clear();
  }, [laneRecords, contentByUid]);

  // When the user opens a pack in the preview sheet, ensure its content JSON
  // is loaded. Without this, packs the user hasn't already opened in the
  // Content tab have `content: null` in `contentByUid`, so `resolveItems`
  // can't attach question stems/choices — every card renders the
  // "no content" fallback. We also clear the resolver cache entry so the
  // next `resolveItems(previewUid)` call rebuilds items with the freshly
  // loaded content.
  React.useEffect(() => {
    if (!previewUid) return;
    if (!onLoadPack) return;
    if (!data) return;
    if (contentByUid.has(previewUid)) return;
    const entry = data.items.find((e) => e.node.uid === previewUid);
    if (!entry) return;
    let cancelled = false;
    void (async () => {
      try {
        const content = await onLoadPack(entry.node);
        if (cancelled || !content) return;
        // The cache key for this uid is now stale (its previous entry was
        // built with `content: null`). Drop it so the next resolve picks
        // up the new content.
        resolveCache.current.delete(previewUid);
        force();
      } catch (error) {
        console.error(`[tracker] Failed to load pack ${previewUid}:`, error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [previewUid, onLoadPack, data, contentByUid]);

  // Prune the content hierarchy down to branches/packs that have wrong or
  // flagged records, mirroring the real folder structure in the tree.
  const trackerTree = React.useMemo(() => {
    if (!data) return [] as TrackerTreeNode[];
    const qbankTree = data.trees.quiz ?? data.trees.bank ?? data.trees.written ?? [];
    const transform = (nodes: ContentTreeNode[]): TrackerTreeNode[] => {
      const out: TrackerTreeNode[] = [];
      for (const node of nodes) {
        if (node.items.length === 0) {
          const records = recordsByUid.get(node.uid);
          if (!records || records.length === 0) continue;
          out.push({
            uid: node.uid,
            title: node.title,
            type: node.type,
            isPack: true,
            wrong: records.reduce((n, r) => n + (r.wrong ? 1 : 0), 0),
            flagged: records.reduce((n, r) => n + (r.flagged ? 1 : 0), 0),
            children: [],
          });
        } else {
          const children = transform(node.items);
          if (children.length === 0) continue;
          out.push({
            uid: node.uid,
            title: node.title,
            type: node.type,
            isPack: false,
            wrong: children.reduce((n, c) => n + c.wrong, 0),
            flagged: children.reduce((n, c) => n + c.flagged, 0),
            children,
          });
        }
      }
      return out;
    };
    return transform(qbankTree);
  }, [recordsByUid, data]);

  // Preview-sheet data: the resolved pack + its entry in the content list.
  const previewPack = React.useMemo(() => {
    if (!previewUid || !data) return null;
    const entry = data.items.find((e) => e.node.uid === previewUid);
    if (!entry) return null;
    return {
      uid: entry.node.uid,
      title: entry.node.title,
      type: entry.node.type,
      lang: contentByUid.get(entry.node.uid)?.meta.lang,
    };
  }, [previewUid, data, contentByUid]);
  const previewItems = previewUid ? resolveItems(previewUid) : [];

  // Start a brief tutor review of exactly the questions in a pack.
  const handleStartPackReview = React.useCallback(
    (uid: string, onlyKeys?: Set<string>) => {
      if (!onStartCustomSession) return;
      const items = resolveItems(uid);
      const chosen = onlyKeys ? items.filter((it) => onlyKeys.has(it.key)) : items;
      const pool = chosen
        .map((it) => it.question)
        .filter((q): q is PoolQuestion => q !== null);
      if (pool.length === 0) return;
      const entry = data?.items.find((e) => e.node.uid === uid);
      onStartCustomSession(pool, {
        title: `${pool.length} ${t("qbank.tracker.startReview")}`,
        engine: (entry?.node.type as EngineType) ?? pool[0].sourceUid
          ? (contentByUid.get(pool[0].sourceUid!)?.type as EngineType) ?? "quiz"
          : "quiz",
        mode: "tutor",
        dismissAfterCorrect,
        progressResolution,
      });
      setPreviewUid(null);
      setSelectedKeys(new Set());
      haptic("success");
    },
    [onStartCustomSession, resolveItems, data, contentByUid, dismissAfterCorrect, progressResolution, t],
  );

  // Select / deselect every question in the previewed pack.
  const handleTogglePackSelection = React.useCallback(
    (uid: string) => {
      const keys = resolveItems(uid).map((it) => it.key);
      if (keys.length === 0) return;
      setSelectedKeys((prev) => {
        const allSelected = keys.every((k) => prev.has(k));
        const next = new Set(prev);
        for (const k of keys) {
          if (allSelected) next.delete(k);
          else next.add(k);
        }
        return next;
      });
      haptic("selection");
    },
    [resolveItems],
  );

  // P5-5: build a review pool from selected records.
  const handleStartReview = () => {
    if (!onStartCustomSession) return;
    if (selectedKeys.size === 0) return;
    const pool: PoolQuestion[] = [];
    // Group selected keys by sourceUid to minimize content loads.
    const bySource = new Map<string, string[]>();
    for (const key of selectedKeys) {
      const [uid, qid] = key.split(":");
      const list = bySource.get(uid) ?? [];
      list.push(qid);
      bySource.set(uid, list);
    }
    for (const [uid, qids] of bySource.entries()) {
      const content = contentByUid.get(uid);
      if (!content) continue;
      const stamped = poolContentToQuestions(content, uid, content.meta.title, nodeByUid.get(uid));
      const byId = new Map(stamped.map((q) => [q.id, q]));
      for (const qid of qids) {
        const q = byId.get(qid);
        if (q) pool.push(q);
      }
    }
    if (pool.length === 0) return;
    onStartCustomSession(pool, {
      title: `${pool.length} ${t("qbank.tracker.startReview")}`,
      engine: pool[0]?.sourceUid ? (contentByUid.get(pool[0].sourceUid!)?.type as EngineType) ?? "quiz" : "quiz",
      mode: "tutor",
      dismissAfterCorrect,
      progressResolution,
    });
    // Clear selection after starting.
    setSelectedKeys(new Set());
    haptic("success");
  };

  const toggleSelected = (key: string) => {
    haptic("selection");
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllVisible = () => {
    haptic("selection");
    setSelectedKeys((prev) => {
      if (prev.size === laneRecords.length) return new Set();
      return new Set(laneRecords.map((r) => r.key));
    });
  };

  // A resolution or lane switch changes which records are on screen; stale
  // keys would silently ride into the review pool. Prune them on change.
  React.useEffect(() => {
    const visible = new Set(laneRecords.map((r) => r.key));
    setSelectedKeys((prev) => {
      const next = new Set([...prev].filter((k) => visible.has(k)));
      return next.size === prev.size ? prev : next;
    });
  }, [laneRecords]);

  /**
   * Build a PoolQuestion[] for a saved session by loading each distinct
   * sourceUid via loadContentByUid, flattening it into PoolQuestion[] and
   * filtering to just the ids listed in session.questionRefs (in order).
   * If `wrongOnly`, further filter to ids whose stored progress record is
   * incorrect. Falls back gracefully for legacy sessions without questionRefs.
   */
  const buildPoolForSession = React.useCallback(
    async (s: SavedSession, wrongOnly: boolean, resolution: ProgressResolution = "override"): Promise<PoolQuestion[]> => {
      const refs = s.questionRefs;
      const bySource = new Map<string, string[]>();
      if (refs && refs.length > 0) {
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
        try {
          const content = await loadContentByUid(sourceUid);
          // Resolve the originating node so sourcePath/sourceCategory get
          // stamped onto the rebuilt questions — without them, question images
          // can't be resolved when reviewing an old session (no item context).
          let node: ContentTreeNode | undefined;
          try {
            node = await loadNodeByUid(sourceUid, content.type as EngineType);
          } catch {
            node = undefined;
          }
          const stamped = poolContentToQuestions(content, sourceUid, content.meta.title, node);
          if (ids.length === 0) {
            pool.push(...stamped);
          } else {
            const byId = new Map(stamped.map((q) => [q.id, q]));
            for (const id of ids) {
              const q = byId.get(id);
              if (q) pool.push(q);
            }
          }
        } catch (e) {
          console.warn(`Failed to load source ${sourceUid}:`, e);
        }
      }

      if (wrongOnly) {
        return filterPoolByProgress(pool, "wrong", undefined, resolution);
      }
      return pool;
    },
    [],
  );

  const handleReviewSession = React.useCallback(
    async (s: SavedSession) => {
      if (!onStartCustomSession) return;
      setBusy(s.id);
      setSessionError(null);
      try {
        const pool = await buildPoolForSession(s, false);
        if (pool.length === 0) {
          setSessionError(t("qbank.review.noQuestions"));
          return;
        }
        const remapped = remapSessionIndexMaps(s, pool);
        onStartCustomSession(pool, {
          title: s.packTitle,
          engine: s.engine,
          mode: s.mode,
          isReview: true,
          savedDrafts: s.writtenDrafts,
          savedRubricState: s.rubricState,
          savedAnswers: remapped.answers,
          savedRevealed: remapped.revealed,
          savedFlagged: remapped.flagged,
          savedRatings: s.ratings,
          savedQuestionTimes: s.questionTimes,
          // Session-bound highlights replay with the session they belong to.
          savedHighlights: remapped.highlights,
        });
      } finally {
        setBusy(null);
      }
    },
    [buildPoolForSession, onStartCustomSession, t],
  );

  const handleRetakeWrongSession = React.useCallback(
    async (s: SavedSession, resolution: ProgressResolution, rememberDefault: boolean) => {
      if (!onStartCustomSession) return;
      setRetakeAsk(null);
      if (rememberDefault) {
        void quizSettings.save({ progressResolution: resolution });
        setProgressResolution(resolution);
        setRetakeResolution(resolution);
      }
      setBusy(s.id + "-retake");
      setSessionError(null);
      try {
        const pool = await buildPoolForSession(s, true, resolution);
        if (pool.length === 0) {
          setSessionError(t("qbank.review.noQuestions"));
          return;
        }
        onStartCustomSession(pool, {
          title: `${s.packTitle} — ${t("qbank.review.retakeWrong")}`,
          engine: s.engine,
          mode: s.mode,
          onlyMode: "wrong",
          progressResolution: resolution,
          savedDrafts: s.writtenDrafts,
          savedRubricState: s.rubricState,
        });
      } finally {
        setBusy(null);
      }
    },
    [buildPoolForSession, onStartCustomSession, t],
  );

  const handleExportSession = React.useCallback(
    async (s: SavedSession, opts: PdfExportOptions) => {
      try {
        const totalTimeSec = sessionDurationSec(s);
        const avgTimeSec = s.answeredCount ? Math.round(totalTimeSec / s.answeredCount) : 0;
        const pct = s.totalQuestions ? Math.round((s.correctCount / s.totalQuestions) * 100) : 0;
        const pool = await buildPoolForSession(s, false);
        const questions: FullQuestion[] = pool.map((q) => ({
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
          packTitle: s.packTitle,
          mode: s.mode,
          score: {
            pct,
            correct: s.correctCount,
            total: s.totalQuestions,
            answered: s.answeredCount,
            incorrect: s.incorrectCount,
            flagged: s.flaggedCount,
            percentile: Math.min(99, Math.max(1, Math.round(pct * 0.9 + 5))),
            totalTime: formatTime(totalTimeSec),
            avgTime: formatTime(avgTimeSec),
          },
          questions,
          userAnswers: s.answers,
          revealed: s.revealed,
          flagged: s.flagged,
          opts,
        });
        downloadPdf(doc, `${s.packTitle} - ${t("pdf.tpl.results")}`);
        toast({ title: t("pdf.pdfReady"), description: t("pdf.pdfReadyDesc") });
      } catch (err) {
        console.error("[osler/pdf] session export failed:", err);
        toast({ title: t("pdf.exportFailed"), description: String(err), variant: "destructive" });
      }
    },
    [buildPoolForSession, t],
  );

  const [trackerPdfOpen, setTrackerPdfOpen] = React.useState(false);

  const handleExportTrackerPdf = React.useCallback(async (opts: PdfExportOptions) => {
    const doc = await generateDashboardPdf({
      username: username || t("pdf.tpl.report"),
      stats: {
        packs: new Set(sessionList.map((session) => session.packUid)).size,
        attempted: overall.attempted,
        correct: overall.correct,
        accuracy: overall.accuracy,
      },
      recentPacks: sessionList.map((session) => ({
          title: session.packTitle,
          engine: session.engine,
          attempted: session.answeredCount,
          correct: session.correctCount,
          lastAttempt: session.completedAt ?? session.startedAt,
        })),
      opts,
    });
    downloadPdf(doc, t("pdf.exportReport"));
    toast({ title: t("pdf.pdfReady"), description: t("pdf.pdfReadyDesc") });
  }, [overall, sessionList, t, username]);

  if (!data) {
    return <LoadingState label={t("qbank.tracker.loading")} />;
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-foreground">{t("qbank.tracker.title")}</h2>
          <p className="text-sm text-muted-foreground mt-1">{t("qbank.tracker.subtitle")}</p>
        </div>
        {overall.attempted > 0 && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setTrackerPdfOpen(true)}
            className="shrink-0"
          >
            <FileText className="size-4 me-1.5" /> {t("pdf.exportReport")}
          </Button>
        )}
      </div>

      {/* Overview */}
      <div>
        <SectionHeading icon={BarChart3}>{t("qbank.tracker.overview")}</SectionHeading>
        {overall.attempted === 0 ? (
          <EmptyState icon={Activity} title={t("qbank.tracker.noRecords")} />
        ) : (
          <SectionList className="grid grid-cols-2 lg:grid-cols-3 gap-4">
            <SectionItem>
              <StatTile label={t("qbank.tracker.attempted")} value={overall.attempted} icon={ListChecks} color="primary" />
            </SectionItem>
            <SectionItem>
              <StatTile label={t("qbank.tracker.correctLabel")} value={overall.correct} icon={CheckCircle2} color="success" />
            </SectionItem>
            <SectionItem>
              <StatTile label={t("qbank.tracker.wrongLabel")} value={overall.wrong} icon={X} color="destructive" />
            </SectionItem>
            <SectionItem>
              <StatTile
                label={t("qbank.tracker.accuracy")}
                value={`${overall.accuracy}%`}
                icon={Target}
                color="warning"
                trend={
                  accuracyTrend.length >= 2 ? (
                  <SparkTrend
                    data={accuracyTrend}
                    tone="auto"
                    showDelta
                    deltaFormatter={percentDeltaFormatter}
                  />
                ) : undefined
              }
            />
            </SectionItem>
            <SectionItem>
              <StatTile
                label={t("qbank.tracker.avgTime")}
                value={timingStats.avgTimeMs > 0 ? formatMs(timingStats.avgTimeMs) : "—"}
                icon={Timer}
                color="info"
                trend={
                  avgTimeTrend.length >= 2 ? (
                    <SparkTrend
                      data={avgTimeTrend}
                      tone="auto"
                      showDelta
                      deltaFormatter={durationDeltaFormatter}
                    />
                  ) : undefined
                }
              />
            </SectionItem>
            <SectionItem>
              <StatTile
                label={t("qbank.tracker.firstAttempt")}
                value={timingStats.firstTryAcc > 0 ? `${timingStats.firstTryAcc}%` : "—"}
                icon={Target}
                color="info"
                trend={
                  firstTryTrend.length >= 2 ? (
                    <SparkTrend
                      data={firstTryTrend}
                      tone="auto"
                      showDelta
                      deltaFormatter={percentDeltaFormatter}
                    />
                  ) : undefined
                }
              />
            </SectionItem>
          </SectionList>
        )}

        {/* Exam tries — summary tiles only (the rows live natively in the
            In-Progress and Recent-sessions sections). Clicking opens the
            full exams hub. */}
        {hasExamTries && (
          <div className="mt-8">
            <SectionHeading icon={FileBadge}>{t("engine.exam")}</SectionHeading>
            <SectionList className="grid grid-cols-2 lg:grid-cols-3 gap-4">
              <SectionItem>
                <StatTile
                  label={t("exam.tracker.tries")}
                  value={examTries.actives.length + examTries.results.length}
                  icon={FileBadge}
                  color="primary"
                  onClick={() => {
                    haptic("selection");
                    router.push("/qbank/?tab=exams");
                  }}
                />
              </SectionItem>
              <SectionItem>
                <StatTile
                  label={t("qbank.tracker.inProgress")}
                  value={examTries.actives.length}
                  icon={Clock}
                  color="warning"
                  onClick={() => {
                    haptic("selection");
                    router.push("/qbank/?tab=exams");
                  }}
                />
              </SectionItem>
              <SectionItem>
                <StatTile
                  label={t("exam.tracker.average")}
                  value={examAvg != null ? `${examAvg}%` : "—"}
                  icon={Target}
                  color="success"
                  onClick={() => {
                    haptic("selection");
                    router.push("/qbank/?tab=exams");
                  }}
                />
              </SectionItem>
            </SectionList>
          </div>
        )}
      </div>

      {/* In-progress — practice session + exam tries resume here, no need to
          hunt through packs */}
      {(activeSession || examTries.actives.length > 0) && (
        <div>
          <SectionHeading icon={PlayCircle}>{t("qbank.tracker.inProgress")}</SectionHeading>
          <div className="space-y-3">
          {activeSession && (
          <div className="osler-card--default">
            <div className="flex items-center gap-3">
              <div className="size-11 rounded-xl bg-warning/15 text-warning flex items-center justify-center shrink-0">
                <PlayCircle className="size-5" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold truncate">{activeSession.itemTitle}</div>
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground flex-wrap">
                  <Badge variant="secondary" className="text-[11px] capitalize">
                    {ENGINE_META[activeSession.engine]?.label ?? activeSession.engine}
                  </Badge>
                  <Badge variant="outline" className="text-[11px] capitalize">
                    {activeSession.mode === "timed" ? t("qbank.home.timed") : t("qbank.home.tutor")}
                  </Badge>
                  {activeFlaggedCount > 0 && (
                    <Badge variant="outline" className="text-[11px] capitalize text-warning border-warning/30">
                      <Flag className="size-3 me-1" /> {activeFlaggedCount}
                    </Badge>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  variant="default"
                  size="sm"
                  className="rounded-xl"
                  onClick={() => {
                    haptic("selection");
                    if (!onResume?.()) {
                      toast({ title: t("qbank.tracker.noActive") });
                    }
                  }}
                >
                  <Play className="size-4 me-1.5" /> {t("qbank.tracker.continue")}
                </Button>
                <Button
                  variant="ghost"
                  size="iconSm"
                  onClick={() => {
                    haptic("warning");
                    sessions.clearActive();
                  }}
                  className="hover:text-destructive"
                  title={t("qbank.tracker.discardActive")}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </div>
            <div className="flex items-center gap-3 mt-4">
              <MetricBar
                value={activeProgressPct}
                color="warning"
                label={t("qbank.tracker.attempted")}
                className="flex-1"
              />
              <span className="text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                {activeAnsweredCount}/{activeSession.questions.length}{" "}
                {t("qbank.tracker.attempted").toLowerCase()} · {activeProgressPct}%
              </span>
            </div>
          </div>
          )}
          {examTries.actives.map((r) => {
            // deadlineAt is an absolute epoch, so a local toLocaleTimeString
            // is correct; hide a time the sweep hasn't processed yet.
            const overdue = r.deadlineAt != null && r.deadlineAt + 120_000 < Date.now();
            const time = r.deadlineAt != null && !overdue
              ? new Date(r.deadlineAt).toLocaleTimeString(lang === "ar" ? "ar" : "en", { hour: "2-digit", minute: "2-digit" })
              : null;
            return (
              <div key={r.attemptId} dir={rtl ? "rtl" : "ltr"} className="osler-card--default">
                <div className="flex items-center gap-3">
                  <div className="size-11 rounded-xl bg-warning/15 text-warning flex items-center justify-center shrink-0">
                    <Clock className="size-5" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold truncate">{r.title}</div>
                    <div className="flex items-center gap-2 text-[11px] text-muted-foreground flex-wrap">
                      <Badge variant="secondary" className="text-[11px]">
                        {t("engine.exam")}
                      </Badge>
                      {time != null && <span className="tabular-nums">{t("exam.tracker.endsAt", { time })}</span>}
                    </div>
                  </div>
                  <Button
                    variant="default"
                    size="sm"
                    className="rounded-xl shrink-0"
                    onClick={() => {
                      haptic("selection");
                      router.push(`/qbank/?tab=exams&exam=${encodeURIComponent(r.examId)}`);
                    }}
                  >
                    <Play className="size-4 me-1.5" /> {t("exam.tracker.continueExam")}
                  </Button>
                </div>
              </div>
            );
          })}
          </div>
        </div>
      )}

      {/* Recent sessions — merged from the old Previous Tests tab and now
          interleaved with released exam scores (newest first, shared preview
          budget). The full history lives on /qbank/history (practice) and
          the Exams tab (older exam tries). */}
      {(sessionList.length > 0 || hasExamTries) && (
      <div>
        <SectionHeading
          icon={History}
          actions={
            sessionList.length > 0 ? (
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t("qbank.tracker.sessionsCount", { n: sessionList.length })}
                </span>
                {sessionList.length > RECENT_SESSION_PREVIEW_COUNT && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => {
                      haptic("selection");
                      router.push("/qbank/history");
                    }}
                  >
                    {t("qbank.tracker.viewAllSessions")}
                    <ArrowRight className="size-3.5 ms-1 rtl:rotate-180" />
                  </Button>
                )}
              </div>
            ) : undefined
          }
        >
          {t("qbank.tracker.sessions")}
        </SectionHeading>
        {recentMerged.length === 0 ? (
          <EmptyState
            icon={History}
            title={t("qbank.tracker.noSessions")}
            description={t("qbank.tracker.noSessionsDesc")}
          />
        ) : (
          <SectionList className="space-y-3">
            {sessionError && (
              <SectionItem>
                <div className="osler-card--default text-sm text-destructive bg-destructive/5">
                  {sessionError}
                </div>
              </SectionItem>
            )}
            {recentMerged.map((row) => {
              if (row.kind === "exam") {
                const r = row.result;
                const passed = r.passingPercent == null ? null : (r.scorePercent ?? 0) >= r.passingPercent;
                const pending = r.gradingStatus === "pending";
                const pct = r.scorePercent != null ? Math.round(r.scorePercent * 10) / 10 : null;
                return (
                  <div key={r.attemptId} dir={rtl ? "rtl" : "ltr"} className="osler-card--default flex items-center gap-4">
                    <div
                      className={cn(
                        "size-12 rounded-xl flex items-center justify-center shrink-0 text-sm font-bold tabular-nums",
                        pending || passed === null
                          ? "bg-primary/10 text-primary"
                          : passed
                            ? "bg-success/15 text-success"
                            : "bg-destructive/15 text-destructive",
                      )}
                    >
                      {pct != null ? `${pct}%` : <FileBadge className="size-5" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        <span className="text-sm font-semibold truncate">{r.title}</span>
                        <Badge variant="secondary" className="text-[11px]">
                          {t("engine.exam")}
                        </Badge>
                        {pending && (
                          <Badge variant="outline" className="gap-1 text-[11px] text-warning">
                            <Hourglass className="size-3" />
                            {t("exam.tracker.gradingPending")}
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground flex-wrap">
                        {r.correctCount != null && r.totalQuestions != null && (
                          <>
                            <span className="tabular-nums">
                              {r.correctCount}/{r.totalQuestions} {t("qbank.tracker.correctLabel").toLowerCase()}
                            </span>
                            <span aria-hidden>·</span>
                          </>
                        )}
                        {r.autoSubmitted && (
                          <>
                            <span>{t("exam.hub.autoSubmitted")}</span>
                            <span aria-hidden>·</span>
                          </>
                        )}
                        <span>{new Date(row.time).toLocaleDateString(lang === "ar" ? "ar" : "en")}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <Button
                        variant="ghost"
                        size="iconSm"
                        onClick={() => {
                          haptic("selection");
                          router.push(`/qbank/?tab=exams&exam=${encodeURIComponent(r.examId)}&attempt=${encodeURIComponent(r.attemptId)}`);
                        }}
                        title={t("qbank.review.openReview")}
                      >
                        <Eye className="size-4" />
                      </Button>
                    </div>
                  </div>
                );
              }
              const s = row.session;
              const total = s.totalQuestions;
              const pct = total ? Math.round((s.correctCount / total) * 100) : 0;
              const durationSec = sessionDurationSec(s);
              return (
                <div key={s.id} className="osler-card--default flex items-center gap-4">
                  <div
                    className={cn(
                      "size-12 rounded-xl flex items-center justify-center shrink-0 text-sm font-bold tabular-nums",
                      pct >= 70
                        ? "bg-success/15 text-success"
                        : pct >= 50
                          ? "bg-warning/15 text-warning"
                          : "bg-destructive/15 text-destructive",
                    )}
                  >
                    {pct}%
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <span className="text-sm font-semibold truncate">{s.packTitle}</span>
                      <Badge variant="secondary" className="text-[11px] capitalize">
                        {ENGINE_META[s.engine]?.label ?? s.engine}
                      </Badge>
                      <Badge variant="outline" className="text-[11px] capitalize">
                        {s.mode === "timed" ? t("qbank.home.timed") : t("qbank.home.tutor")}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground flex-wrap">
                      <span className="tabular-nums">
                        {s.correctCount}/{total} {t("qbank.tracker.correctLabel").toLowerCase()}
                      </span>
                      <span aria-hidden>·</span>
                      <span className="tabular-nums">{s.answeredCount} {t("qbank.tracker.attempted").toLowerCase()}</span>
                      <span aria-hidden>·</span>
                      <span className="tabular-nums">{s.flaggedCount} {t("qbank.tracker.flaggedLabel").toLowerCase()}</span>
                      <span aria-hidden>·</span>
                      <span className="flex items-center gap-1 tabular-nums">
                        <Clock className="size-3" />
                        {formatTime(durationSec)}
                      </span>
                      <span aria-hidden>·</span>
                      <span>{new Date(s.startedAt).toLocaleDateString()}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {onStartCustomSession && (
                      <Button
                        variant="ghost"
                        size="iconSm"
                        onClick={() => handleReviewSession(s)}
                        disabled={busy !== null}
                        title={t("qbank.review.openReview")}
                      >
                        {busy === s.id ? <Loader2 className="size-4 animate-spin" /> : <Eye className="size-4" />}
                      </Button>
                    )}
                    {onStartCustomSession && (
                      <Button
                        variant="ghost"
                        size="iconSm"
                        onClick={() => setRetakeAsk(s)}
                        disabled={busy !== null || s.incorrectCount === 0}
                        title={t("qbank.review.retakeWrong")}
                      >
                        {busy === s.id + "-retake" ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="iconSm"
                      onClick={() => {
                        setSessionPdfTargetId(s.id);
                        setSessionPdfOpen(true);
                      }}
                      title={t("pdf.exportResults")}
                    >
                      <FileText className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      onClick={() => onDelete(s.id)}
                      className="hover:text-destructive"
                      title={t("qbank.tracker.deleteSession")}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </SectionList>
        )}
      </div>
      )}

      {/* Wrong & Flagged — two lanes, one shared resolution model */}
      <div>
        <SectionHeading
          icon={Flag}
          actions={
            <div className="flex items-center gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  haptic("selection");
                  setShowDismissed((s) => !s);
                  if (lane === "dismissed") setLane("wrong");
                }}
                className="text-xs text-muted-foreground"
              >
                {showDismissed ? t("qbank.tracker.hideDismissed") : t("qbank.tracker.showDismissed")}
              </Button>
              {laneRecords.length > 0 && (
                <Button variant="ghost" size="sm" onClick={toggleAllVisible} className="text-xs text-primary">
                  {t("qbank.tracker.selectAll")}
                </Button>
              )}
            </div>
          }
        >
          {t("qbank.tracker.wrongAndFlagged")}
        </SectionHeading>

        <OslerCard padding="compact" className="mb-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-center">
            <StatTile label={t("qbank.tracker.wrongLabel")} value={totalWrong} icon={CircleAlert} color="destructive" compact />
            <StatTile label={t("qbank.tracker.flaggedLabel")} value={totalFlagged} icon={Bookmark} color="warning" compact />
            <SegmentedControl<"wrong" | "flagged" | "dismissed">
              label={t("qbank.tracker.wrongAndFlagged")}
              value={lane}
              fullWidth
              className="col-span-2 sm:col-span-1 sm:w-72"
              options={[
                { value: "wrong", label: t("qbank.tracker.wrongLabel"), icon: CircleAlert },
                { value: "flagged", label: t("qbank.tracker.flaggedLabel"), icon: Bookmark },
                ...(showDismissed ? [{ value: "dismissed" as const, label: t("qbank.tracker.dismissed"), icon: CheckCircle2 }] : []),
              ]}
              onChange={(next) => { haptic("selection"); setLane(next); setPreviewUid(null); }}
            />
          </div>
          <AnimatedDisclosure label={t("qbank.progressResolution")} icon={History} defaultOpen={false} className="mt-3">
            <p className="mb-2 text-xs text-muted-foreground">{t("qbank.progressResolutionHint")}</p>
            <div className="flex flex-wrap gap-2">
              <Pill
                active={progressResolution === "override"}
                onClick={() => { haptic("selection"); setProgressResolution("override"); }}
                aria-label={t("qbank.progressResolutionOverride")}
              >
                {t("qbank.progressResolutionOverride")}
              </Pill>
              <Pill
                active={progressResolution === "accumulate"}
                onClick={() => { haptic("selection"); setProgressResolution("accumulate"); }}
                aria-label={t("qbank.progressResolutionAccumulate")}
              >
                {t("qbank.progressResolutionAccumulate")}
              </Pill>
            </div>
          </AnimatedDisclosure>
        </OslerCard>

        {laneRecords.length === 0 ? (
          <EmptyState icon={Flag} title={t("qbank.tracker.noRecords")} />
        ) : (
          <>
            {/* Review-session toolbar */}
            <div className="osler-card--default flex flex-wrap items-center gap-3 mb-3">
              <span className="text-xs text-muted-foreground tabular-nums">
                {t("qbank.tracker.selected", { n: selectedKeys.size })}
              </span>
              <label className="flex items-center gap-2 text-xs cursor-pointer">
                <Checkbox
                  checked={dismissAfterCorrect}
                  onCheckedChange={(checked) => { haptic("selection"); setDismissAfterCorrect(checked === true); }}
                  aria-label={t("qbank.tracker.removeOnCorrect")}
                />
                {t("qbank.tracker.removeOnCorrect")}
              </label>
              <Button
                onClick={handleStartReview}
                disabled={selectedKeys.size === 0 || !onStartCustomSession}
                size="sm"
                className="ms-auto"
              >
                {t("qbank.tracker.startReview")}
              </Button>
            </div>

            {/* Lane browser — grouped by the content hierarchy */}
            <TrackerTree
              nodes={trackerTree}
              label={lane === "wrong" ? t("qbank.tracker.wrongLabel") : lane === "flagged" ? t("qbank.tracker.flaggedLabel") : t("qbank.tracker.dismissed")}
              selectedUid={previewUid}
              onOpenPack={(node) => {
                setPreviewUid(node.uid);
                haptic("selection");
              }}
            />

            <TrackerPreviewSheet
              open={previewPack !== null}
              onOpenChange={(open) => {
                if (!open) setPreviewUid(null);
              }}
              pack={previewPack}
              items={previewItems}
              selectedKeys={selectedKeys}
              onToggleRecord={toggleSelected}
              onToggleAll={() => previewUid && handleTogglePackSelection(previewUid)}
              onStartReview={() => previewUid && handleStartPackReview(previewUid, selectedKeys)}
            />
          </>
        )}
      </div>

      <PdfExportDialog
        open={trackerPdfOpen}
        onOpenChange={setTrackerPdfOpen}
        defaultTitle={t("pdf.exportReport")}
        defaultAuthor={username ?? undefined}
        variant="dashboard"
        onExport={handleExportTrackerPdf}
      />

      <PdfExportDialog
        open={sessionPdfOpen}
        onOpenChange={(open) => {
          setSessionPdfOpen(open);
          if (!open) setSessionPdfTargetId(null);
        }}
        defaultTitle={sessionPdfTargetId ? sessionList.find((s) => s.id === sessionPdfTargetId)?.packTitle ?? t("qbank.tracker.title") : t("qbank.tracker.title")}
        defaultAuthor={username ?? undefined}
        contentLang={sessionPdfTargetId ? sessionList.find((s) => s.id === sessionPdfTargetId)?.packLang : undefined}
        variant="results"
        onExport={(opts) => {
          const s = sessionList.find((s) => s.id === sessionPdfTargetId);
          if (s) handleExportSession(s, opts);
        }}
      />

      <RetakeResolutionDialog
        open={!!retakeAsk}
        title={retakeAsk?.packTitle ?? ""}
        resolution={retakeResolution}
        onResolutionChange={setRetakeResolution}
        rememberDefault={retakeRemember}
        onRememberDefaultChange={setRetakeRemember}
        onConfirm={() => { if (retakeAsk) void handleRetakeWrongSession(retakeAsk, retakeResolution, retakeRemember); }}
        onCancel={() => setRetakeAsk(null)}
      />
    </div>
  );
}