"use client";

import * as React from "react";
import { motion } from "framer-motion";
import {
  ArrowRight,
  BookOpen,
  ListChecks,
  Layers,
  Bot,
  Clock,
  CheckCircle2,
  Sparkles,
  Activity,
  TrendingUp,
  Award,
  Library as LibraryIcon,
  Flame,
  PlayCircle,
  RotateCcw,
} from "lucide-react";
import {
  loadCategoryTree,
  flattenTree,
  loadNodeContent,
  getEngineMeta,
  getCachedAllCategoryLeaves,
} from "@/lib/osler/content";
import { enabledEngines } from "@/lib/osler/config";
import type { AnyContent, ContentTreeNode } from "@/lib/osler/types";
import {
  storage,
  videoProgress,
  flashcardReview,
  articleHighlights,
  VIDEO_PROGRESS_EVENT,
  type PackProgress,
} from "@/lib/osler/storage";
import { listAllArticles, getCachedAllArticles } from "@/lib/osler/articles";
import { listAllVideos, getCachedVideoCount, type VideoListItem } from "@/lib/osler/videos";
import type { ArticleMeta } from "@/lib/osler/articles";
import type { OslerView } from "./app-shell";
import { useI18n } from "./i18n-provider";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION, fadeUp, staggerContainer, staggerContainerSlow } from "@/lib/osler/motion";
import { FadeIn, Stagger } from "@/components/osler/motion-primitives";
import {
  PageHeader,
  SectionHeading,
  StatTile as SharedStatTile,
  HubSkeleton,
  SkeletonCard,
  type StatTileProps,
} from "./ui-primitives";
import { toast } from "@/hooks/use-toast";
import { useCountUp } from "@/hooks/use-count-up";
import { Button } from "@/components/ui/button";
import { WalkthroughDialog, isWalkthroughCompleted } from "@/components/osler/walkthrough";
import { haptic } from "@/lib/osler/native";

import { StreakCard } from "./streak-card";
import { DashboardToday } from "./dashboard-today";
import { useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { ctxLinkAttrs, routeForContentNode } from "@/lib/osler/deep-link";
import { useOslerSession } from "@/lib/osler/session-context";
import {
  useActiveSession,
  ResumeSessionDialog,
} from "./resume-session-dialog";

interface DashboardProps {
  username?: string;
  onViewChange?: (v: OslerView) => void;
  onOpenPack?: (item: ContentTreeNode, content?: AnyContent) => void;
  onOpenArticle?: (id: string) => void;
}

/** Clock label for video resume positions (`4:32`, `1:02:09`). */
function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m >= 60) {
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }
  return `${m}:${String(sec).padStart(2, "0")}`;
}

/**
 * The single most-recent learning activity across every engine with a
 * recency signal — QBank answers (`packProgress.lastAttempt`), unfinished
 * video positions (`videoProgress.updatedAt`), flashcard reviews
 * (`lastReviewed`), and article highlight touches. The active QBank session
 * still outranks all of these (handled separately above the card).
 */
type ContinueItem =
  | { kind: "pack"; node: ContentTreeNode; progress: PackProgress; at: number }
  | { kind: "video"; video: VideoListItem; position: number; duration?: number; at: number }
  | { kind: "flashcard"; node: ContentTreeNode; reviews: number; at: number }
  | { kind: "article"; article: ArticleMeta; highlights: number; at: number };

export function Dashboard({
  username: propUsername,
  onViewChange: propOnViewChange,
  onOpenPack: propOnOpenPack,
  onOpenArticle: propOnOpenArticle,
}: DashboardProps) {
  const { t, rtl } = useI18n();
  const session = useOslerSession();
  const { navigate, prefetch } = useOslerRouter();

  const rawUsername = propUsername || session.username || "User";
  const username = rawUsername.charAt(0).toUpperCase() + rawUsername.slice(1);
  const onViewChange = propOnViewChange || navigate;
  const onOpenArticle = propOnOpenArticle || ((id: string) => navigate("library", { article: id }));
  const onOpenPack = propOnOpenPack || ((node: ContentTreeNode) => {
    if (node.type === "osce") navigate("osce", { uid: node.uid });
    else if (node.type === "flashcard") navigate("flashcards", { uid: node.uid });
    else navigate("qbank", { uid: node.uid });
  });

  // Manifest-only content tree — loaded from category manifests (fast, no
  // pack JSON fetched). Recent packs + continue card need node metadata, so
  // the dashboard no longer waits for every pack's data files to hydrate.
  const [leaves, setLeaves] = React.useState<ContentTreeNode[] | null>(() => getCachedAllCategoryLeaves());

  const loadLeavesData = React.useCallback(() => {
    const types = enabledEngines().filter((t) => t !== "library");
    const folders = [...new Set(types)];
    Promise.all(
      folders.map((type) => loadCategoryTree(type).catch(() => [] as ContentTreeNode[]))
    )
      .then((trees) => {
        const byUid = new Map(
          trees.flatMap((tree) => flattenTree(tree)).map((n) => [n.uid, n]),
        );
        setLeaves([...byUid.values()]);
      })
      .catch(() => setLeaves([]));
  }, []);

  React.useEffect(() => {
    loadLeavesData();
    const handler = () => loadLeavesData();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadLeavesData]);

  const [stats, setStats] = React.useState(() => {
    const all = storage.allProgress();
    return {
      attempted: all.reduce((a, b) => a + b.attempted, 0),
      correct: all.reduce((a, b) => a + b.correct, 0),
      packs: all.length,
    };
  });
  const [hydrated, setHydrated] = React.useState(storage.isHydrated());
  // Monotonic revision bumped on every progress event. recentPacks below must
  // recompute on progress changes, but keying it on the `stats` object (a new
  // identity per event) is what forced the recompute through object identity
  // rather than intent — a number says what it means.
  const [progressRev, setProgressRev] = React.useState(0);

  React.useEffect(() => {
    const unsubHydrated = storage.onHydrated(() => setHydrated(true));
    return unsubHydrated;
  }, []);

  React.useEffect(() => {
    const update = () => {
      const all = storage.allProgress();
      setStats({
        attempted: all.reduce((a, b) => a + b.attempted, 0),
        correct: all.reduce((a, b) => a + b.correct, 0),
        packs: all.length,
      });
      setProgressRev((r) => r + 1);
    };
    update();
    const unsub = storage.subscribe(update);
    const unsubHydrated = storage.onHydrated(update);
    return () => {
      unsub();
      unsubHydrated();
    };
  }, []);

  // Active (in-progress) QBank session — drives the "Continue learning"
  // hero card. When the card is clicked, it opens the shared
  // ResumeSessionDialog (same modal used on every other page via the
  // AppShell auto-pop). The dashboard itself does NOT auto-pop the modal.
  const activeSession = useActiveSession();
  const [resumeDialogOpen, setResumeDialogOpen] = React.useState(false);
  const [walkthroughOpen, setWalkthroughOpen] = React.useState(false);

  // First-run guided tour for genuinely new users only (dashboard AND
  // qbank tours both unseen) — finishing it opens the QBank tab, where
  // the qbank-hub tour auto-opens for the full experience. Existing
  // users never auto-see it; replay lives in Settings → Guides.
  React.useEffect(() => {
    if (leaves === null || !hydrated || walkthroughOpen) return;
    if (!isWalkthroughCompleted("dashboard") && !isWalkthroughCompleted("qbank-hub")) {
      // Let the dashboard entrance settle before the spotlight slams over
      // it — starting the tour the same frame content paints reads as a
      // flash, and navigating away first cancels it entirely.
      const t = setTimeout(() => setWalkthroughOpen(true), 1200);
      return () => clearTimeout(t);
    }
  }, [leaves, hydrated, walkthroughOpen]);

  // Full content lists for continue-card joins (counts above derive from
  // these; declared here so the continue memo below can read them).
  const [videos, setVideos] = React.useState<VideoListItem[]>([]);
  const [allArticles, setAllArticles] = React.useState<ArticleMeta[]>([]);

  const recentPacks = React.useMemo(() => {
    if (!leaves) return [];
    // One cache pass for every leaf. packProgress walks the whole hydrated
    // cache, so mapping it per leaf made this O(leaves x cacheSize) — and the
    // memo is keyed on the progress revision, so it recomputes exactly when
    // progress changes and never on unrelated renders.
    const progress = storage.packProgressForUids(leaves.map((n) => n.uid));
    return leaves
      .map((node) => ({ node, progress: progress.get(node.uid)! }))
      .filter((x) => x.progress.attempted > 0)
      .sort(
        (a, b) =>
          (b.progress.lastAttempt ?? 0) - (a.progress.lastAttempt ?? 0)
      )
      .slice(0, 4);
  }, [leaves, progressRev]);

  const recentTopPack = recentPacks[0];

  // Cross-engine activity tick — video positions, flashcard reviews, and
  // article highlights dispatch their own events (not osler-progress-changed),
  // so the continue card below re-evaluates when any of them land.
  const [activityTick, setActivityTick] = React.useState(0);
  React.useEffect(() => {
    const bump = () => setActivityTick((n) => n + 1);
    window.addEventListener(VIDEO_PROGRESS_EVENT, bump);
    window.addEventListener("osler-flashcard-changed", bump);
    window.addEventListener("osler-article-highlights-changed", bump);
    return () => {
      window.removeEventListener(VIDEO_PROGRESS_EVENT, bump);
      window.removeEventListener("osler-flashcard-changed", bump);
      window.removeEventListener("osler-article-highlights-changed", bump);
    };
  }, []);

  // Most-recent activity across engines. QBank packs come from the existing
  // recentPacks above; videos/flashcards/articles join their own progress
  // stores against loaded content so renamed/deleted content can't surface
  // a ghost entry.
  const continueItem: ContinueItem | undefined = React.useMemo(() => {
    const candidates: ContinueItem[] = [];
    if (recentTopPack?.progress.lastAttempt) {
      candidates.push({
        kind: "pack",
        node: recentTopPack.node,
        progress: recentTopPack.progress,
        at: recentTopPack.progress.lastAttempt,
      });
    }
    // Videos: most recently touched unfinished position.
    if (videos.length > 0) {
      const byId = new Map<string, VideoListItem>();
      for (const v of videos) {
        byId.set(v.id, v);
        if (v.rawId && v.rawId !== v.id && !byId.has(v.rawId)) byId.set(v.rawId, v);
      }
      let best: { video: VideoListItem; position: number; duration?: number; at: number } | null = null;
      for (const [id, e] of Object.entries(videoProgress.all())) {
        if (!(e.t > 0)) continue;
        const video = byId.get(id);
        if (!video) continue;
        if (!best || e.updatedAt > best.at) {
          best = {
            video,
            position: e.t,
            ...(typeof e.d === "number" && e.d > 0 ? { duration: e.d } : {}),
            at: e.updatedAt,
          };
        }
      }
      if (best) {
        candidates.push({ kind: "video", video: best.video, position: best.position, duration: best.duration, at: best.at });
      }
    }
    // Flashcards: latest SM-2 review per deck (records are keyed
    // `<deckUid>:<cardId>`; longest uid wins so `deck` never shadows `deck-2`).
    if (leaves) {
      const deckUids = leaves
        .filter((n) => n.type === "flashcard")
        .map((n) => n.uid)
        .sort((a, b) => b.length - a.length);
      if (deckUids.length > 0) {
        const decks = new Map(leaves.filter((n) => n.type === "flashcard").map((n) => [n.uid, n]));
        const latest = new Map<string, { at: number; reviews: number }>();
        for (const [key, r] of Object.entries(flashcardReview.getAll())) {
          if (r.deletedAt) continue;
          const uid = deckUids.find((u) => key === u || key.startsWith(`${u}:`));
          if (!uid) continue;
          const cur = latest.get(uid) ?? { at: 0, reviews: 0 };
          cur.at = Math.max(cur.at, r.lastReviewed ?? 0);
          cur.reviews += r.reviewCount ?? 0;
          latest.set(uid, cur);
        }
        for (const [uid, info] of latest) {
          const node = decks.get(uid);
          if (node && info.at > 0) {
            candidates.push({ kind: "flashcard", node, reviews: info.reviews, at: info.at });
          }
        }
      }
    }
    // Articles: latest highlight touch per article (highlighting = active
    // reading; highlights are keyed by article file path).
    if (allArticles.length > 0) {
      let best: { article: ArticleMeta; highlights: number; at: number } | null = null;
      for (const a of allArticles) {
        const items = articleHighlights.get(a.file);
        if (items.length === 0) continue;
        let at = 0;
        for (const h of items) {
          const raw = h.updatedAt ?? h.createdAt;
          const ts = typeof raw === "number" ? raw : Date.parse(String(raw ?? ""));
          if (Number.isFinite(ts) && (ts as number) > at) at = ts as number;
        }
        if (at > 0 && (!best || at > best.at)) best = { article: a, highlights: items.length, at };
      }
      if (best) {
        candidates.push({ kind: "article", article: best.article, highlights: best.highlights, at: best.at });
      }
    }
    candidates.sort((a, b) => b.at - a.at);
    return candidates[0];
  }, [recentTopPack, videos, leaves, allArticles, activityTick]);

  // Lazily load just the continue pack's data so the hero card can show its
  // description without forcing the whole tree's JSON to hydrate. Only the
  // QBank-pack kind needs leaf content (videos/flashcards/articles carry
  // everything the card shows in their metadata + progress stores).
  const continuePack = continueItem?.kind === "pack" ? continueItem : null;
  const [continueContent, setContinueContent] = React.useState<AnyContent | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    if (!continuePack) {
      setContinueContent(null);
      return;
    }
    loadNodeContent(continuePack.node)
      .then((content) => {
        if (!cancelled) setContinueContent(content);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [continuePack?.node.uid]);
  const accuracy = stats.attempted
    ? Math.round((stats.correct / stats.attempted) * 100)
    : 0;
  // Stat values count up on first arrival per page load (reduced-motion
  // safe) — revisits and background sync updates snap instead of visibly
  // resetting to zero and ticking again mid-read.
  const packsCount = useCountUp(stats.packs ?? 0, { onceKey: "dash-packs" });
  const attemptedCount = useCountUp(stats.attempted ?? 0, { onceKey: "dash-attempted" });
  const correctCount = useCountUp(stats.correct ?? 0, { onceKey: "dash-correct" });
  const accuracyCount = useCountUp(accuracy, { suffix: "%", onceKey: "dash-accuracy" });

  const [featuredArticles, setFeaturedArticles] = React.useState<ArticleMeta[]>([]);
  const [articleCount, setArticleCount] = React.useState(() => getCachedAllArticles()?.length ?? 0);
  const [videoCount, setVideoCount] = React.useState(() => getCachedVideoCount() ?? 0);
  const [featuredLoading, setFeaturedLoading] = React.useState(true);

  const loadArticlesData = React.useCallback(() => {
    (async () => {
      try {
        const all = await listAllArticles();
        setArticleCount(all.length);
        setAllArticles(all);
        // Featured cards are metadata-only previews — no HTML/sidecar fetch,
        // so the dashboard never fires the {.meta.json} lookup that otherwise
        // spams the console with 404s for articles without a sidecar.
        setFeaturedArticles(all.slice(0, 3));
      } catch {}
      setFeaturedLoading(false);
    })();
  }, []);

  React.useEffect(() => {
    loadArticlesData();
    const handler = () => loadArticlesData();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadArticlesData]);

  const loadVideosData = React.useCallback(() => {
    listAllVideos()
      .then((list) => {
        setVideos(list);
        setVideoCount(list.length);
      })
      .catch(() => {});
  }, []);

  React.useEffect(() => {
    loadVideosData();
    const handler = () => loadVideosData();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadVideosData]);

  const timeAgo = (ts: number) => {
    const diff = Date.now() - ts;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return t("dash.timeAgo.justNow");
    if (mins < 60) return t("dash.timeAgo.minutes", { n: mins });
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return t("dash.timeAgo.hours", { n: hrs });
    return t("dash.timeAgo.days", { n: Math.floor(hrs / 24) });
  };

  const greeting = (() => {
    const h = new Date().getHours();
    if (h < 12) return t("dash.greetingMorning");
    if (h < 18) return t("dash.greetingAfternoon");
    return t("dash.greetingEvening");
  })();

  // Wait for both the content tree (leaves) and the storage cache hydration
  // before first paint, so stats / hero / recent packs render with real data
  // instead of flashing zeros and popping in.
  if (leaves === null || !hydrated) {
    return <HubSkeleton hero statCount={4} cardCount={3} />;
  }

  return (
    // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0`, not the `h-full` that
    // `.osler-page` carries. This root is a direct child of `.osler-vt-content`,
    // which is `overflow: visible` — per CSS Flexbox 9.9.4 that makes it
    // INDEFINITE for resolving a child's percentage height on Safari <= 17.x,
    // so `h-full` collapses to 0. `flex-basis: 0%` wins over `height: 100%` for
    // a flex item, so the `h-full` is inert and this box is immune.
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner--wide">
        {/* Hero — uses shared FadeIn so the same rhythm as every other page header */}
        <FadeIn y={8} preset="slow" data-walkthrough="dash-header">
          <PageHeader
            eyebrow={greeting}
            eyebrowIcon={Flame}
            title={t("dash.welcomeBack", { name: username })}
            subtitle={t("dash.intro")}
            actions={undefined}
          />
        </FadeIn>

        {/* Resume session dialog — controlled by the "Continue learning"
            card below. The dashboard does NOT auto-pop this modal (the
            AppShell handles auto-pop on every other page). */}
        <ResumeSessionDialog
          open={resumeDialogOpen}
          onOpenChange={setResumeDialogOpen}
        />
        <WalkthroughDialog
          tour="dashboard"
          open={walkthroughOpen}
          onOpenChange={setWalkthroughOpen}
          onFinish={() => {
            haptic("selection");
            onViewChange("qbank");
          }}
        />

        {/* Continue card — shows the active in-progress QBank session when
            one exists. Clicking the card opens the resume dialog (same modal
            used everywhere else) so the user can resume, dismiss, or discard.
            Falls back to the most-recently-studied pack when there's no
            active session, so the hero card is never empty. */}
        {activeSession ? (
          <motion.button
            type="button"
            data-walkthrough="dash-continue"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ ...MOTION_TRANSITION.slow, delay: 0.05 }}
            onClick={() => { haptic("selection"); setResumeDialogOpen(true); }}
            whileTap={{ scale: 0.99 }}
            className="osler-surface-hero mb-6 p-5 md:p-6 text-start w-full hover:shadow-e2 transition-shadow"
          >
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="flex-1 min-w-0">
                <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium flex items-center gap-1.5">
                  <Activity className="size-3" />
                  {t("dash.continueLearning")}
                </span>
                <h2 className="text-lg md:text-xl font-semibold tracking-tight mt-1 mb-1">
                  {activeSession.itemTitle}
                </h2>
                <div className="flex items-center gap-3 text-xs flex-wrap">
                  <span className="text-muted-foreground tabular-nums">
                    {t("dash.sessionProgress", {
                      n: activeSession.current + 1,
                      total: activeSession.total,
                    })}
                  </span>
                  <span className="text-muted-foreground">·</span>
                  <span className="capitalize text-muted-foreground">
                    {activeSession.mode}
                  </span>
                  <span className="text-muted-foreground">·</span>
                  <span className="flex items-center gap-1 text-muted-foreground">
                    <Clock className="size-3" />
                    {timeAgo(activeSession.startedAt)}
                  </span>
                </div>
                {/* Progress bar */}
                <div className="mt-3 flex items-center gap-3">
                  <div className="flex-1 h-1.5 rounded-full bg-muted/60 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-primary transition-all duration-200"
                      style={{
                        width: `${activeSession.total > 0 ? Math.round(((activeSession.current + 1) / activeSession.total) * 100) : 0}%`,
                      }}
                    />
                  </div>
                  <span className="text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                    {activeSession.total > 0
                      ? Math.round(((activeSession.current + 1) / activeSession.total) * 100)
                      : 0}
                    %
                  </span>
                </div>
              </div>
              <Button
                size="lg"
                className="shrink-0 pointer-events-none"
                tabIndex={-1}
              >
                <RotateCcw className={cn("size-4", rtl && "rtl-flip-x")} />
                {t("common.resume")}
              </Button>
            </div>
          </motion.button>
        ) : continueItem ? (
          <ContinueHeroCard
            item={continueItem}
            content={continueContent}
            timeAgo={timeAgo}
            onOpenPack={onOpenPack}
            onOpenArticle={onOpenArticle}
            onOpenVideo={(id) => navigate("videos", { video: id })}
          />
        ) : (
          <motion.div
            data-walkthrough="dash-continue"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ ...MOTION_TRANSITION.slow, delay: 0.05 }}
            className="osler-surface-hero mb-6 p-5 md:p-6"
          >
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="flex-1 min-w-0">
                <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium flex items-center gap-1.5">
                  <Sparkles className="size-3" />
                  {t("dash.continueLearning")}
                </span>
                <h2 className="text-lg md:text-xl font-semibold tracking-tight mt-1 mb-1">
                  {t("dash.empty.title")}
                </h2>
                <p className="text-xs text-muted-foreground mb-3 line-clamp-2" dir="auto">
                  {t("dash.empty.subtitle")}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <Button
                  size="lg"
                  variant="outline"
                  onClick={() => {
                    haptic("selection");
                    onViewChange("library");
                  }}
                >
                  <BookOpen className="size-4" />
                  {t("dash.empty.library")}
                </Button>
                <Button
                  size="lg"
                  onClick={() => {
                    haptic("selection");
                    onViewChange("qbank");
                  }}
                >
                  {t("dash.empty.qbank")}
                  <ArrowRight className={cn("size-4", rtl && "rtl-flip-x")} />
                </Button>
              </div>
            </div>
          </motion.div>
        )}

        {/* Stat cards */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6" data-walkthrough="dash-stats">
          <StatTile
            label={t("dash.packsStarted")}
            value={packsCount.display}
            icon={LibraryIcon}
            color="primary"
            playOnceKey="dash-tile-packs"
            onClick={() => onViewChange("qbank")}
          />
          <StatTile
            label={t("dash.attemptedLabel")}
            value={attemptedCount.display}
            icon={Activity}
            color="primary"
            playOnceKey="dash-tile-attempted"
            onClick={() => onViewChange("profile")}
          />
          <StatTile
            label={t("dash.correctLabel")}
            value={correctCount.display}
            icon={CheckCircle2}
            color="success"
            playOnceKey="dash-tile-correct"
            onClick={() => onViewChange("profile")}
          />
          <StatTile
            label={t("dash.accuracy")}
            value={accuracyCount.display}
            icon={Sparkles}
            color="warning"
            playOnceKey="dash-tile-accuracy"
            onClick={() => onViewChange("profile")}
          />
        </div>

        {/* Streak + Today — the two most glanceable cards share one row on
            wide screens and stack on phones. Both stay lightweight. */}
        <div className="mb-6 grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
          <StreakCard />
          <DashboardToday progressRev={progressRev} />
        </div>

        {/* Quick actions — Stagger so the whole grid sweeps in as one rhythm.
            The variant lives on each card (not a wrapper div) so the buttons
            stay the direct grid children and keep equal-height stretching. */}
        <SectionHeading>{t("dash.quickActions")}</SectionHeading>
        {/* Profile is one tap away in the tab bar / avatar menu — the quick
            action duplicated chrome navigation and left an orphan card. */}
        <Stagger className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-8" data-walkthrough="dash-quickActions">
          <QuickAction
            icon={ListChecks}
            title={t("dash.qa.qbank.title")}
            subtitle={t("dash.qa.qbank.sub")}
            walkthrough="dash-qa-qbank"
            onPrefetch={() => prefetch("qbank")}
            onClick={() => onViewChange("qbank")}
          />
          <QuickAction
            icon={Layers}
            title={t("dash.qa.flashcards.title")}
            subtitle={t("dash.qa.flashcards.sub")}
            onPrefetch={() => prefetch("flashcards")}
            onClick={() => onViewChange("flashcards")}
          />
          <QuickAction
            icon={BookOpen}
            title={t("dash.qa.library.title")}
            subtitle={t("dash.qa.library.sub", { n: articleCount || "…" })}
            onPrefetch={() => prefetch("library")}
            onClick={() => onViewChange("library")}
          />
          <QuickAction
            icon={PlayCircle}
            title={t("dash.qa.videos.title")}
            subtitle={t("dash.qa.videos.sub", { n: videoCount || "…" })}
            onPrefetch={() => prefetch("videos")}
            onClick={() => onViewChange("videos")}
          />
        </Stagger>

        {/* Featured articles */}
        <SectionHeading
          actions={
            <Button
              variant="link"
              size="sm"
              onClick={() => onViewChange("library")}
              className="text-xs h-auto p-0"
            >
              {t("common.viewAll")}
              <ArrowRight className={cn("size-3", rtl && "rtl-flip-x")} />
            </Button>
          }
        >
          {t("dash.featuredArticles")}
        </SectionHeading>
        {/* Featured articles — the loading skeleton sits OUTSIDE the stagger
            container so placeholders never animate in/out; when previews
            arrive they mount into their own container and stagger up exactly
            once (swapping children inside an animated container re-ran the
            entrance on every article, reading as a double flash). */}
        {featuredLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-8">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="osler-card--default">
                <SkeletonCard lines={3} />
              </div>
            ))}
          </div>
        ) : featuredArticles.length > 0 ? (
          <motion.div
            variants={staggerContainer}
            initial="hidden"
            animate="visible"
            className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-8"
          >
            {featuredArticles.map((a) => (
              <motion.button
                key={a.file}
                type="button"
                variants={fadeUp}
                whileHover={{ y: -2 }}
                whileTap={{ scale: 0.99 }}
                onClick={() => onOpenArticle?.(a.file)}
                {...ctxLinkAttrs(routeFor("library", { article: a.file }), a.title)}
                className="text-start osler-card--default osler-motion-card group hover:border-primary/40 hover:shadow-e2"
              >
                <div className="flex items-center gap-2 mb-2 text-xs text-muted-foreground">
                  <BookOpen className="size-3.5" />
                  <span>{a.specialty}</span>
                  <span>·</span>
                  <span className="flex items-center gap-1">
                    <Clock className="size-3" />
                    {a.readTimeMin} min
                  </span>
                </div>
                <h3 className="text-sm font-semibold mb-1 line-clamp-2 group-hover:text-primary-bright transition-colors">
                  {a.title}
                </h3>
                <p className="text-xs text-muted-foreground line-clamp-2">
                  {a.system ?? a.specialty ?? ""}
                </p>
              </motion.button>
            ))}
          </motion.div>
        ) : null}

        {/* Recent packs */}
        {recentPacks.length > 0 ? (
          <>
            <SectionHeading>{t("dash.recentActivity")}</SectionHeading>
            <motion.div
              variants={staggerContainerSlow}
              initial="hidden"
              animate="visible"
              className="grid grid-cols-1 md:grid-cols-2 gap-3"
            >
              {recentPacks.map(({ node, progress }) => (
                <motion.button
                  key={node.uid}
                  type="button"
                  variants={fadeUp}
                  whileHover={{ y: -2 }}
                  whileTap={{ scale: 0.99 }}
                  onClick={() => onOpenPack?.(node)}
                  {...ctxLinkAttrs(routeForContentNode(node), node.title)}
                  className="text-start osler-card--default osler-motion-card group hover:border-primary/40 hover:shadow-e2"
                >
                  <div className="flex items-start gap-3">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                      style={{
                        background: `color-mix(in oklch, ${getEngineMeta(node.type).color} 15%, transparent)`,
                        color: getEngineMeta(node.type).color,
                      }}
                    >
                      <Activity className="size-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="text-sm font-semibold truncate">
                        {node.title}
                      </h3>
                      <p className="text-xs text-muted-foreground mb-1.5">
                        {t(`engine.${node.type}` as any)}
                      </p>
                      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        <span>{t("dash.attempted", { n: progress.attempted })}</span>
                        <span className="text-success">
                          {t("dash.correct", { n: progress.correct })}
                        </span>
                        {progress.lastAttempt ? (
                          <span className="flex items-center gap-1">
                            <Clock className="size-2.5" />
                            {timeAgo(progress.lastAttempt)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </motion.button>
              ))}
            </motion.div>
          </>
        ) : null}
      </div>

    </div>
  );
}

/**
 * Hero "continue" card for one cross-engine activity item. The QBank-pack
 * branch keeps the previous card's content (description + attempted /
 * correct + date) with the engine label added so every kind reads the same;
 * video / flashcard / article branches reuse the same shell with their own
 * icon, subtitle, and resume target. The player / hub owns resuming (the
 * videos hub seeks from the saved position on open).
 */
function ContinueHeroCard({
  item,
  content,
  timeAgo,
  onOpenPack,
  onOpenArticle,
  onOpenVideo,
}: {
  item: ContinueItem;
  content: AnyContent | null;
  timeAgo: (ts: number) => string;
  onOpenPack: (node: ContentTreeNode, content?: AnyContent) => void;
  onOpenArticle: (id: string) => void;
  onOpenVideo: (id: string) => void;
}) {
  const { t, rtl } = useI18n();
  const Icon =
    item.kind === "video"
      ? PlayCircle
      : item.kind === "flashcard"
        ? Layers
        : item.kind === "article"
          ? BookOpen
          : Activity;
  const engineKey =
    item.kind === "pack"
      ? item.node.type
      : item.kind === "article"
        ? "library"
        : item.kind;
  const title =
    item.kind === "pack" || item.kind === "flashcard"
      ? item.node.title
      : item.kind === "video"
        ? item.video.title
        : item.article.title;
  // Authored duration stands in when the player hasn't recorded the real one yet.
  const videoTotal =
    item.kind === "video" ? (item.duration && item.duration > 0 ? item.duration : item.video.duration) : undefined;
  const subtitle =
    item.kind === "pack"
      ? content?.meta.description
      : item.kind === "video"
        ? `${t("dash.resumeAt", { time: formatClock(item.position) })}${videoTotal && videoTotal > 0 ? ` / ${formatClock(videoTotal)}` : ""}`
        : item.kind === "flashcard"
          ? t("dash.reviews", { n: item.reviews })
          : t("dash.highlights", { n: item.highlights });
  const videoPct =
    item.kind === "video" && videoTotal && videoTotal > 0
      ? Math.min(100, Math.round((item.position / videoTotal) * 100))
      : null;
  const handleResume =
    item.kind === "pack"
      ? () => onOpenPack(item.node, content ?? undefined)
      : item.kind === "video"
        ? () => onOpenVideo(item.video.id)
        : item.kind === "flashcard"
          ? () => onOpenPack(item.node)
          : () => onOpenArticle(item.article.file);

  return (
    <motion.div
      data-walkthrough="dash-continue"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ ...MOTION_TRANSITION.slow, delay: 0.05 }}
      className="osler-surface-hero mb-6 p-5 md:p-6"
    >
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex-1 min-w-0">
          <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium flex items-center gap-1.5">
            <Icon className="size-3" />
            {t("dash.continueLearning")}
          </span>
          <h2 className="text-lg md:text-xl font-semibold tracking-tight mt-1 mb-1">
            {title}
          </h2>
          {/* Subtitle slot is always reserved at one line. Pack descriptions
              arrive with continueContent a beat after first paint (see the
              effect above), and growing the card here pushes the stat grid
              below it down — a counted layout shift on every dashboard visit
              for pack users. An empty slot keeps the line box with a nbsp. */}
          <p
            className="text-xs text-muted-foreground mb-3 line-clamp-1 min-h-4"
            dir="auto"
            {...(subtitle ? {} : { "aria-hidden": true })}
          >
            {subtitle ?? " "}
          </p>
          {item.kind === "pack" ? (
            <div className="flex items-center gap-3 text-xs flex-wrap">
              <span className="text-muted-foreground">
                {t("dash.attempted", { n: item.progress.attempted })}
              </span>
              <span className="text-success">
                {t("dash.correct", { n: item.progress.correct })}
              </span>
              <span className="text-muted-foreground">·</span>
              <span className="text-muted-foreground">{t(`engine.${item.node.type}` as any)}</span>
              <span className="text-muted-foreground">·</span>
              <span className="flex items-center gap-1 text-muted-foreground">
                <Clock className="size-3" />
                {item.progress.lastAttempt
                  ? new Date(item.progress.lastAttempt).toLocaleDateString()
                  : ""}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-3 text-xs flex-wrap">
              <span className="text-muted-foreground">{t(`engine.${engineKey}` as any)}</span>
              <span className="text-muted-foreground">·</span>
              <span className="flex items-center gap-1 text-muted-foreground">
                <Clock className="size-3" />
                {timeAgo(item.at)}
              </span>
            </div>
          )}
          {videoPct !== null && (
            <div className="mt-3 flex items-center gap-3">
              <div className="flex-1 h-1.5 rounded-full bg-muted/60 overflow-hidden">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-200"
                  style={{ width: `${videoPct}%` }}
                />
              </div>
              <span className="text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                {videoPct}%
              </span>
            </div>
          )}
        </div>
        <Button size="lg" onClick={handleResume} className="shrink-0">
          {t("common.resume")}
          <ArrowRight className={cn("size-4", rtl && "rtl-flip-x")} />
        </Button>
      </div>
    </motion.div>
  );
}

function StatTile({
  label,
  value,
  icon: Icon,
  color = "primary",
  onClick,
  playOnceKey,
}: {
  label: string;
  value: string | number;
  icon: React.ComponentType<{ className?: string }>;
  color?: StatTileProps["color"];
  onClick?: () => void;
  playOnceKey?: string;
}) {
  // Local wrapper kept for backwards-compat with the rest of this file —
  // delegates to the shared primitive so visual style stays in sync.
  return (
    <SharedStatTile
      label={label}
      value={value}
      icon={Icon as any}
      color={color}
      onClick={onClick}
      playOnceKey={playOnceKey}
    />
  );
}

function QuickAction({
  icon: Icon,
  title,
  subtitle,
  onClick,
  onPrefetch,
  walkthrough,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  subtitle: string;
  onClick: () => void;
  onPrefetch?: () => void;
  walkthrough?: string;
}) {
  const { rtl } = useI18n();
  return (
    <motion.button
      type="button"
      data-walkthrough={walkthrough}
      onClick={onClick}
      onPointerEnter={onPrefetch}
      onTouchStart={onPrefetch}
      onFocus={onPrefetch}
      variants={fadeUp}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.99 }}
      className="text-start osler-card--default osler-motion-card group flex items-center gap-3 hover:border-primary/40 hover:shadow-e2"
    >
      <div className="w-10 h-10 rounded-lg bg-primary-soft text-primary flex items-center justify-center shrink-0 transition-transform duration-200 group-hover:scale-105">
        <Icon className="size-5" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold">{title}</div>
        <div className="text-xs text-muted-foreground">{subtitle}</div>
      </div>
      <ArrowRight
        className={cn(
          "size-4 text-muted-foreground shrink-0 transition-transform duration-200 group-hover:translate-x-0.5",
          rtl && "rtl-flip-x",
        )}
      />
    </motion.button>
  );
}

function timeAgo(ts: number, t: (k: any, p?: any) => string): string {
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return t("dash.timeAgo.justNow");
  if (m < 60) return t("dash.timeAgo.minutes", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t("dash.timeAgo.hours", { n: h });
  const d = Math.floor(h / 24);
  return t("dash.timeAgo.days", { n: d });
}
