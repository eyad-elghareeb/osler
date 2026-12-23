"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import { ClipboardCheck, SlidersHorizontal, Activity, Grid3x3, FileBadge, Zap, Play, PlayCircle, HelpCircle } from "lucide-react";
import { loadCategoryTree, getCachedCategoryTree, loadContentByUid, flattenTree, ENGINE_META } from "@/lib/osler/content";
import { type PoolQuestion, type OnlyMode } from "@/lib/osler/qbank-pool";
import type { AnyContent, EngineType, ContentTreeNode } from "@/lib/osler/types";
import { storage, sessions, type SavedSession, type WrittenDraft } from "@/lib/osler/storage";
import nextDynamic from "next/dynamic";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { useHideOnScroll } from "@/hooks/use-hide-on-scroll";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { PageHeader, ContentUnavailableState, HubSkeleton, MetricBar } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { ToastAction } from "@/components/ui/toast";
import { haptic } from "@/lib/osler/native";
import { formatPercent } from "@/lib/number-format";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { WalkthroughDialog, isWalkthroughCompleted } from "@/components/osler/walkthrough";
import { TestMode, HomeTab, PackEntry, type SessionData } from "./shared";
import { ContentTab } from "./content-tab";
import { CreateTestTab } from "./create-test-tab";
import { TrackerTab } from "./tracker-tab";
import { ReviewTab, useReviewGate } from "./review-tab";
import { resolveHomeTab, showsReviewTab } from "@/lib/osler/qbank-tabs";
import { decideResume } from "@/lib/osler/qbank/resume";
import { withChunkBoundary } from "@/components/osler/lazy-tools";
import { resilientImport } from "@/lib/osler/dynamic-import";

/** Exams engine loads on tab entry (matching the Videos hub lazy-load
 *  convention): plugin-off instances never fetch its chunk at all. */
const ExamsView = withChunkBoundary(nextDynamic(
  () => resilientImport(() => import("@/components/osler/exams/exams-view").then((m) => ({ default: m.ExamsView }))),
  // The pane host is `flex-1 min-h-0 flex flex-col` (WEBKIT-FLEX-HEIGHT
  // contract in app-shell.tsx) — the fallback must own the same shape or
  // the chunk load reads as a blank page on older WebKit.
  { ssr: false, loading: () => <HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" /> }
));
import { isEngineEnabled } from "@/lib/osler/config";
import type { ActiveExamState } from "@/lib/osler/exams";
import { PackExportDialog } from "./pack-export-dialog";


export function HomeView({
  testMode,
  onTestModeChange,
  onOpenPack,
  homeTab,
  onHomeTabChange,
  onSetQuestionLimit,
  pendingCreateTestSourceUid,
  onPickForCreateTest,
  onClearPendingCreateTestSource,
  onStartCustomSession,
  onStartExam,
  onReviewExamResult,
  onResumeActive,
  folderUid,
  examFocus = null,
}: {
  testMode: TestMode;
  onTestModeChange: (m: TestMode) => void;
  onOpenPack?: (item: ContentTreeNode) => void;
  homeTab: HomeTab;
  onHomeTabChange: (t: HomeTab) => void;
  onSetQuestionLimit?: (n: number) => void;
  /** Uid of the pack the user just clicked in Content tab — pre-checks it in Create Test. */
  pendingCreateTestSourceUid?: string | null;
  /** Called when a leaf pack is clicked in Content tab (P1-2). */
  onPickForCreateTest?: (node: ContentTreeNode) => void;
  /** Clear the pending pre-selection after Create Test has consumed it. */
  onClearPendingCreateTestSource?: () => void;
  /** Start a custom session from a built question pool (P2-4 / P3-2 / P5-5). */
  onStartCustomSession?: (
    pool: PoolQuestion[],
    meta: {
      title: string;
      engine: EngineType;
      mode?: TestMode;
      timerMinutes?: number;
      dismissAfterCorrect?: boolean;
      tagsFilter?: string[];
      onlyMode?: OnlyMode;
      isReview?: boolean;
      savedDrafts?: Record<string, WrittenDraft>;
      savedRubricState?: Record<string, boolean[]>;
      savedAnswers?: Record<number, number>;
      savedRevealed?: Record<number, boolean>;
      savedFlagged?: Record<number, boolean>;
      savedRatings?: Record<string, "easy" | "hard" | "unknown">;
      savedQuestionTimes?: Record<string, number>;
    }
  ) => void;
  /** Resume the active in-progress session in place (Tracker / in-session). */
  onResumeActive?: () => boolean;
  /** Launch a restored exam attempt through the studio's quiz engine. */
  onStartExam?: (state: ActiveExamState) => void;
  /** Open a released exam result in QuizView review mode. */
  onReviewExamResult?: (examId: string, attemptId: string) => void;
  /** Deep-linked folder (?folder=<uid>) — passed straight to the Content tab. */
  folderUid?: string | null;
  /** ?exam=&attempt=&tab=exams handoff — passed straight to the Exams tab so
   *  a released attempt opens directly in result view. */
  examFocus?: { examId: string | null; attemptId: string | null } | null;
}) {
  const [data, setData] = React.useState<{
    items: PackEntry[];
    trees: Record<string, ContentTreeNode[]>;
  } | null>(() => {
    const cachedTree = getCachedCategoryTree("quiz");
    if (!cachedTree) return null;
    const leaves = flattenTree(cachedTree).filter(
      (node) => node.type === "quiz" || node.type === "bank" || node.type === "written",
    );
    return {
      items: leaves.map((node) => ({ node, content: null })),
      trees: { quiz: cachedTree, bank: cachedTree, written: cachedTree },
    };
  });
  const [, force] = React.useReducer((x) => x + 1, 0);
  const [treeError, setTreeError] = React.useState(false);
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [savedSessions, setSavedSessions] = React.useState<SavedSession[]>([]);
  const [exportDialogOpen, setExportDialogOpen] = React.useState(false);
  const [contextMenuNode, setContextMenuNode] = React.useState<ContentTreeNode | null>(null);
  const [walkthroughOpen, setWalkthroughOpen] = React.useState(false);

  // First-time interactive tour for new users — delayed so the hub
  // entrance settles before the spotlight appears (same recipe as the
  // dashboard tour); navigating away first cancels it.
  React.useEffect(() => {
    if (!isWalkthroughCompleted("qbank-hub")) {
      const t = setTimeout(() => setWalkthroughOpen(true), 1200);
      return () => clearTimeout(t);
    }
  }, []);

  // Pack export moved into the app-wide context menu: the menu sees
  // [data-ctx-export] on a pack/folder card and asks for the dialog via
  // this event (the dialog needs the tree + loader that live here).
  React.useEffect(() => {
    const open = (e: Event) => {
      const uid = (e as CustomEvent<{ uid?: string }>).detail?.uid;
      if (!uid) return;
      const node = (data?.items ?? []).find((entry) => entry.node.uid === uid)?.node
        ?? Object.values(data?.trees ?? {}).flatMap((root) => flattenTree(root)).find((n) => n.uid === uid);
      if (!node) return;
      setContextMenuNode(node);
      setExportDialogOpen(true);
    };
    window.addEventListener("osler-pack-export-request", open);
    return () => window.removeEventListener("osler-pack-export-request", open);
  }, [data]);

  // Hide-on-scroll / collapsible app bar — shared hysteresis hook (re-runs
  // its container lookup per tab). Mobile only: when scrolled down, the
  // header unmounts entirely so the lean tab strip is all that remains.
  // reservePx covers this header (~95px) PLUS the app shell's scroll-away
  // bar (54px) — both collapse on the same down-scroll, so the hook needs
  // the combined reclaim to avoid collapsing pages into unscrollability.
  const isMobileHome = useIsMobile();
  const scrolledDown = useHideOnScroll(homeTab, { reservePx: 150 });
  const headerCollapsed = isMobileHome && scrolledDown;

  // Exams tab is a plugin (engines.exam, default off) that additionally
  // needs the worker's dedicated EXAMS_DB — without it the view itself
  // shows a "not configured" state (see ExamsView).
  const examsEnabled = isEngineEnabled("exam");
  // Review is gated on the instance having a weighted file: an unconfigured
  // Review is worse than none, so the tab does not exist until an admin has
  // said which material matters. Same shape as the exam plugin's gate.
  const reviewGate = useReviewGate();
  // A cold deep link to ?tab=review used to paint Content for a frame, because
  // "the gate has not answered yet" and "the gate said no" were the same
  // boolean. The rule lives in qbank-tabs.ts so the pending case is pinned by a
  // test rather than by this comment.
  const activeTab = resolveHomeTab(homeTab, { examsEnabled, reviewGate });

  const loadTreeData = React.useCallback(() => {
    setTreeError(false);
    loadCategoryTree("quiz")
      .then((tree) => {
        const leaves = flattenTree(tree).filter(
          (node) => node.type === "quiz" || node.type === "bank" || node.type === "written",
        );
        setData({
          items: leaves.map((node) => ({ node, content: null })),
          trees: { quiz: tree, bank: tree, written: tree },
        });
      })
      .catch((err) => {
        // Previously swallowed: `data` stayed null and the hub rendered its
        // empty state, so a failed manifest was indistinguishable from an
        // instance with no packs — the reported "empty page".
        console.error("Failed to load QBank manifest:", err);
        setTreeError(true);
      });
  }, []);

  React.useEffect(() => {
    loadTreeData();
    const handler = () => loadTreeData();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadTreeData]);

  // Ref mirror of the loaded pack bodies, so loadPack below doesn't depend on
  // `data` itself: with `data` in its dep array, opening any one pack gave
  // every memo'd PackCard a new onLoadPack and re-rendered the whole grid
  // (each doing a full progress-cache scan). The ref keeps the lookup without
  // the identity churn.
  const loadedContentRef = React.useRef<Map<string, AnyContent | null>>(new Map());
  React.useEffect(() => {
    loadedContentRef.current = new Map((data?.items ?? []).map((entry) => [entry.node.uid, entry.content]));
  }, [data]);

  const loadPack = React.useCallback(async (node: ContentTreeNode): Promise<AnyContent | null> => {
    const cached = loadedContentRef.current.get(node.uid);
    if (cached) return cached;
    try {
      const content = await loadContentByUid(node.uid, node.type as EngineType);
      setData((current) => current && {
        ...current,
        items: current.items.map((entry) => entry.node.uid === node.uid ? { ...entry, content } : entry),
      });
      return content;
    } catch (error) {
      console.error(`Failed to load ${node.path}:`, error);
      // A failed pack load used to be silent, and the only hint — a "download
      // this pack" toast — was gated on `navigator.onLine`. That boolean
      // reports false on iPadOS after sleep and network switches, so the user
      // either saw a download prompt for a pack that is merely unreachable, or
      // nothing at all when a genuine offline tap happened online. Report the
      // failure either way and let the copy stay honest: one title, one body.
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        toast({ title: t("qbank.home.offlinePackTitle"), description: t("qbank.home.offlinePackBody") });
      } else {
        toast({
          title: t("qbank.home.loadFailedTitle"),
          description: t("qbank.home.loadFailedBody"),
          action: (
            <ToastAction altText={t("common.retry")} onClick={() => { haptic("light"); void loadPack(node); }}>
              {t("common.retry")}
            </ToastAction>
          ),
        });
      }
      return null;
    }
  }, [t, toast]);

  React.useEffect(() => {
    const update = () => setSavedSessions(sessions.list());
    update();
    const unsub = sessions.subscribe(update);
    const unsubHydrated = storage.onHydrated(update);
    return () => {
      unsub();
      unsubHydrated();
    };
  }, []);

  // The in-progress session, read the same way Tracker reads it, so the
  // landing pane can offer resume instead of greeting a returning student
  // with a catalogue (critique F1). Reactive across save/clear/hydration.
  const [activeSession, setActiveSession] = React.useState<SessionData | null>(null);
  React.useEffect(() => {
    const refresh = () => setActiveSession(sessions.getActive() as SessionData | null);
    refresh();
    const unsubActive = sessions.subscribeActive(refresh);
    const unsubHydrated = storage.onHydrated(refresh);
    return () => {
      unsubActive();
      unsubHydrated();
    };
  }, []);
  // Same gate the runner applies on Continue: a completed, review, or
  // week-old record is not resumable, so the strip must not promise it.
  const resumable = decideResume(activeSession).resume;
  const activeTotal = activeSession?.questions?.length ?? 0;
  const activeAnswered = activeSession ? Object.keys(activeSession.answers ?? {}).length : 0;
  const activePct = activeTotal > 0 ? Math.min(100, Math.round((activeAnswered / activeTotal) * 100)) : 0;
  const showResume = resumable && !!activeSession && activeTotal > 0 && activeTab !== "tracker" && activeTab !== "exams";

  React.useEffect(() => storage.subscribe(force), []);

  // Failed manifest, nothing cached to fall back on: name the failure instead
  // of rendering the empty pack list a blank hub used to look like.
  if (treeError && !data) {
    return (
      // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0` instead of `h-full` — this root
      // is a direct child of the `overflow: visible` `.osler-vt-content`, which
      // is INDEFINITE for resolving a child's percentage height per CSS Flexbox
      // 9.9.4, so `h-full` collapses to 0 on Safari <= 17.x.
      <div className="flex flex-1 min-h-0 overflow-hidden bg-background">
        <div className="flex-1 min-w-0 overflow-y-auto">
          <div className="osler-page__inner">
            <ContentUnavailableState onRetry={loadTreeData} />
          </div>
        </div>
      </div>
    );
  }

  return (
    // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0` instead of `h-full` — this root
    // is a direct child of the `overflow: visible` `.osler-vt-content`, which
    // is INDEFINITE for resolving a child's percentage height per CSS Flexbox
    // 9.9.4, so `h-full` collapses to 0 on Safari <= 17.x.
    <div className="flex flex-1 min-h-0 overflow-hidden bg-background">
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {/* Page header — mobile: animates away on scroll-down exactly like
            the app scroll-away bar (height + staggered opacity via the
            collapseBar preset), leaving only the tab strip: three base tabs
            plus Review and Exams when their gates are on. Desktop: static. */}
        <Motion.div
          initial={false}
          animate={{
            height: headerCollapsed ? 0 : "auto",
            opacity: headerCollapsed ? 0 : 1,
          }}
          transition={MOTION_TRANSITION.collapseBar}
          className={cn(
            "overflow-hidden shrink-0",
            // Same containment + hit-test skip as the app scroll-away bar.
            "[contain:layout_paint]",
            headerCollapsed && "pointer-events-none",
          )}
        >
          {/* pt: below the floating phone bar. The bar is absolute and 53px
              tall at <md, and this hub scrolls inside itself rather than on
              .osler-page, so the reserve .osler-page gets does not reach it -
              at 390 the title sat at y=12 under a bar ending at 53 and the
              subtitle's first line was cut by its edge. */}
          <div className="px-4 md:px-6 lg:px-8 w-full max-w-5xl mx-auto pt-[calc(var(--osler-mobile-header-h,53px)+0.75rem)] md:pt-4 pb-2">
            <PageHeader
              inline
              inlineIcon={activeTab === "exams" ? FileBadge : ClipboardCheck}
              inlineIconColor={activeTab === "exams" ? ENGINE_META.exam.color : undefined}
              title={activeTab === "exams" ? t("exam.hub.title") : t("qbank.home.title")}
              actions={(
                <button
                  type="button"
                  aria-label={t("qbank.home.replayGuide")}
                  title={t("qbank.home.replayGuide")}
                  onClick={() => { haptic("selection"); setWalkthroughOpen(true); }}
                  className="flex size-9 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
                >
                  <HelpCircle className="size-5" />
                </button>
              )}
              subtitle={t(
                activeTab === "exams" ? "exam.hub.subtitle"
                : activeTab === "create" ? "qbank.home.subtitleCreate"
                : activeTab === "tracker" ? "qbank.home.subtitleTracker"
                : activeTab === "review" ? "qbank.home.subtitleReview"
                : "qbank.home.subtitleContent"
              )}
            />
          </div>
        </Motion.div>
        {/* Tab bar — in-flow sibling above the scroller (nothing renders
            behind it), so it stays opaque; no backdrop blur to pay for on
            every frame of the collapse. Shadow flips instantly rather than
            transitioning — an animating box-shadow repaints the full-width
            strip every frame and competes with the height tween. */}
        <div className={cn(
          "[container-type:inline-size] shrink-0 border-b border-border w-full max-w-5xl mx-auto px-4 md:px-6 lg:px-8 bg-background z-20",
          headerCollapsed ? "shadow-e1" : "shadow-xs"
        )}>
          {/* 3-col grid: [spacer | centered tabs | filter]
              The 1fr cols balance each other so the auto center is always
              geometrically centred. items-end aligns the border-b-2 underline
              of active tabs flush with the container's border-b.
              NARROW-WIDTH COLLAPSE: the strip is a CSS container and inactive
              tabs shed their labels below @36rem (four icon+label tabs stop
              fitting at ~576px) — the nav never scrolls or clips; icons keep
              every tab reachable, `title` keeps them named. The @min- form is
              the docs-canonical arbitrary container query — the bare @[36rem]
              shape parses but Tailwind's source extractor skips it. */}
          <div className="-mb-px grid grid-cols-[1fr_auto_1fr]">
            <div />
            {/* min-w-0 + overflow-x-auto + nowrap: the strip has three base
                tabs and up to two conditional ones, and at the narrowest
                phones five of them run a few pixels past the container. The
                guard makes that case scroll instead of wrapping a label into a
                two-line bar, which would break the scroll-away reserve below. */}
            <nav
              role="tablist"
              aria-label={t("qbank.home.title")}
              className="flex min-w-0 whitespace-nowrap osler-scroll-x"
              data-walkthrough="qbank-tabs"
              onKeyDown={(e) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
                const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
                if (idx < 0) return;
                e.preventDefault();
                // In RTL the visual order flips, so Left/Right swap meaning.
                const rtlNav = document.documentElement.dir === "rtl";
                const delta = e.key === "Home" ? -idx
                  : e.key === "End" ? tabs.length - 1 - idx
                  : (e.key === "ArrowRight") !== rtlNav ? 1 : -1;
                const next = tabs[(idx + delta + tabs.length) % tabs.length];
                next.focus();
                next.click();
              }}
            >
              {[
                { id: "content" as const, label: t("qbank.home.tabContent"), icon: Grid3x3 },
                { id: "create" as const, label: t("qbank.home.tabCreate"), icon: SlidersHorizontal },
                { id: "tracker" as const, label: t("qbank.home.tabTracker"), icon: Activity, badge: resumable && activeTotal > 0 ? 1 : 0 },
                ...(showsReviewTab(homeTab, reviewGate) ? [{ id: "review" as const, label: t("qbank.home.tabReview"), icon: Zap }] : []),
                ...(examsEnabled ? [{ id: "exams" as const, label: t("qbank.home.tabExams"), icon: FileBadge }] : []),
              ].map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    id={`qbank-tab-${tab.id}`}
                    aria-selected={active}
                    aria-controls={`qbank-panel-${tab.id}`}
                    aria-label={"badge" in tab && (tab.badge ?? 0) > 0
                      ? `${tab.label} — ${t("qbank.home.inProgressBadge", { n: tab.badge ?? 0 })}`
                      : tab.label}
                    tabIndex={active ? 0 : -1}
                    data-walkthrough={`qbank-${tab.id}-tab-btn`}
                    onClick={() => { haptic("selection"); onHomeTabChange(tab.id); }}
                    title={tab.label}
                    className={cn(
                      "flex items-center gap-2 px-4 py-3 text-sm font-medium transition-colors",
                      active
                        ? "border-b-2 border-primary text-primary"
                        : "border-b-2 border-transparent text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Icon className="size-4" />
                    <span className={cn(!active && "hidden @min-[36rem]:inline")}>{tab.label}</span>
                    {"badge" in tab && (tab.badge ?? 0) > 0 && (
                      <span
                        aria-label={t("qbank.home.inProgressBadge", { n: tab.badge ?? 0 })}
                        className="inline-flex min-w-5 items-center justify-center rounded-full bg-warning/15 px-1 text-2xs font-semibold tabular-nums text-warning"
                      >
                        {tab.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>
        </div>

        {/* Resume strip (critique F1) — the next action, above the
            catalogue. Hidden on Tracker (it owns the full in-progress
            card) and Exams (a different session kind). */}
        {showResume && activeSession && (
          <div className="shrink-0 border-b border-border bg-background">
            <div className="mx-auto w-full max-w-5xl px-4 md:px-6 lg:px-8 py-3">
              <div className="flex items-center gap-3 rounded-xl border border-warning/30 bg-warning/5 px-3.5 py-3">
                <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning">
                  <PlayCircle className="size-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-2xs font-semibold uppercase tracking-wider text-warning">
                    {t("qbank.tracker.inProgress")}
                  </p>
                  <p className="truncate text-sm font-semibold text-foreground" title={activeSession.itemTitle}>
                    {activeSession.itemTitle}
                  </p>
                  <div className="mt-1.5 flex items-center gap-2.5">
                    <MetricBar
                      value={activePct}
                      color="warning"
                      label={t("qbank.tracker.attempted")}
                      className="flex-1"
                    />
                    <span className="whitespace-nowrap text-2xs tabular-nums text-muted-foreground">
                      {activeAnswered}/{activeTotal} {t("qbank.tracker.attempted").toLowerCase()} · {formatPercent(lang, activePct)}
                    </span>
                  </div>
                </div>
                <Button
                  size="sm"
                  className="shrink-0 rounded-xl active:scale-[0.97]"
                  onClick={() => {
                    haptic("selection");
                    if (!onResumeActive?.()) {
                      toast({ title: t("qbank.tracker.noActive") });
                    }
                  }}
                >
                  <Play className="me-1.5 size-4" /> {t("qbank.tracker.continue")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Content zone — fills remaining height; each tab owns its own
            padding and scroll so we don't double-apply horizontal padding.
            Keyed Motion.div gives an enter-only fade on tab switch — no exit
            animation, which blanked the pane between tabs. */}
        <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
          {/* WEBKIT-FLEX-HEIGHT FIX: flex sizing (no `h-full` percentage chain)
              down to the tab content — older WebKit treats flexed heights as
              indefinite for percentage children, collapsing the pane. */}
          <Motion.div
            key={activeTab}
            role="tabpanel"
            id={`qbank-panel-${activeTab}`}
            aria-labelledby={`qbank-tab-${activeTab}`}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={MOTION_TRANSITION.quick}
            className="flex-1 min-h-0 flex flex-col"
          >
              {activeTab === "content" && (
                <div data-walkthrough="qbank-packs" className="flex-1 min-h-0 flex flex-col">
                  <ContentTab
                    data={data}
                    onLoadPack={loadPack}
                    onOpenPack={onOpenPack}
                    onPickForCreateTest={onPickForCreateTest}
                    folderUid={folderUid}
                  />
                </div>
              )}
              {activeTab === "create" && (
                <div className="osler-page flex-1 min-h-0" data-walkthrough="qbank-create">
                  <div className="osler-page__inner">
                    <CreateTestTab
                      data={data}
                      onLoadPack={loadPack}
                      testMode={testMode}
                      onTestModeChange={onTestModeChange}
                      onOpenPack={onOpenPack}
                      onSetQuestionLimit={onSetQuestionLimit}
                      initialSourceUid={pendingCreateTestSourceUid}
                      onConsumeInitialSource={onClearPendingCreateTestSource}
                      onStartCustomSession={onStartCustomSession}
                    />
                  </div>
                </div>
              )}
              {activeTab === "tracker" && (
                <div className="osler-page flex-1 min-h-0" data-walkthrough="qbank-tracker">
                  <div className="osler-page__inner">
                    <TrackerTab
                      data={data}
                      sessions={savedSessions}
                      onDelete={(id) => sessions.delete(id)}
                      onStartCustomSession={onStartCustomSession}
                      onResume={onResumeActive}
                      onLoadPack={loadPack}
                    />
                  </div>
                </div>
              )}
              {activeTab === "review" && (
                <div className="flex-1 min-h-0 flex flex-col" data-walkthrough="qbank-review">
                  <ReviewTab />
                </div>
              )}
              {activeTab === "exams" && (
                <div data-walkthrough="qbank-exams" className="flex-1 min-h-0 flex flex-col">
                  <ExamsView onStartExam={onStartExam} onReviewExamResult={onReviewExamResult} examFocus={examFocus} />
                </div>
              )}
          </Motion.div>
        </div>
      </div>

      {/* Right-click export dialog for content packs */}
      {exportDialogOpen && contextMenuNode && (
        <PackExportDialog
          open={exportDialogOpen}
          onOpenChange={setExportDialogOpen}
          node={contextMenuNode}
          items={data?.items ?? []}
          onLoadPack={loadPack}
        />
      )}

      {/* Interactive Walkthrough */}
      <WalkthroughDialog
        tour="qbank-hub"
        open={walkthroughOpen}
        onOpenChange={setWalkthroughOpen}
        onAction={(action) => {
          if (action === "content" || action === "create" || action === "tracker") {
            onHomeTabChange(action);
          } else if (action === "open-launch-dialog") {
            // Tour reached the launch-dialog steps without a pack click —
            // open the first pack so the dialog section can play out.
            const first = data?.items[0]?.node;
            if (first) onOpenPack?.(first);
          }
        }}
      />
    </div>
  );
}
