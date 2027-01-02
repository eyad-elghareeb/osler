"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  ArrowRight,
  BookOpen,
  ListChecks,
  Layers,
  Clock,
  CheckCircle2,
  Target,
  Activity,
  Library as LibraryIcon,
  Flame,
  PlayCircle,
  RotateCcw,
  PenLine,
  Stethoscope,
  Check,
  EyeOff,
  GripVertical,
  Plus,
} from "lucide-react";
import {
  loadCategoryTree,
  flattenTree,
  loadNodeContent,
  getEngineMeta,
  getCachedAllCategoryLeaves,
  getCategoryTreeFallback,
  isFolderNotPublished,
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
import { listAllArticles, getCachedAllArticles, clearArticlesCache, loadArticleTree } from "@/lib/osler/articles";
import { listAllVideos, getCachedVideoCount, clearVideosCache, loadVideoTree, type VideoListItem } from "@/lib/osler/videos";
import type { ArticleMeta } from "@/lib/osler/articles";
import type { OslerView } from "./app-shell";
import { useViewAvailable } from "./engine-gate";
import { useI18n } from "./i18n-provider";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION, fadeUp, staggerContainerSlow } from "@/lib/osler/motion";
import { FadeIn, Stagger } from "@/components/osler/motion-primitives";
import {
  PageHeader,
  SectionHeading,
  StatTile,
  HubSkeleton,
  StaleTreeBanner,
} from "./ui-primitives";
import { formatPercent } from "@/lib/number-format";

import { useCountUp } from "@/hooks/use-count-up";
import { Button, buttonVariants } from "@/components/ui/button";
import { WalkthroughDialog, isWalkthroughCompleted } from "@/components/osler/walkthrough";
import { haptic } from "@/lib/osler/native";

import { StreakCard } from "./streak-card";
import { DashboardToday } from "./dashboard-today";
import { DashboardInsights } from "./dashboard-insights";
import {
  DashboardDueCard,
  DashboardExamsCard,
  DashboardNotesCard,
  DashboardWeakTopicsCard,
  DashboardWeeklyCard,
} from "./dashboard-extra-cards";
import { useDashboardLayout } from "./use-dashboard-layout";
import { DASH_SECTIONS, DASH_SIZES, isPluginDashSection, pluginDashSectionId, type DashSection, type DashSize } from "@/lib/osler/dashboard-layout";
import { localizedText, usePluginSurfaces } from "@plugins/_host/surfaces";
import { PluginDashboardCardView } from "@plugins/_host/plugin-dashboard-card";
import { useOslerRouter } from "@/lib/osler/navigation";
import { ctxLinkAttrs, routeForContentNode } from "@/lib/osler/deep-link";
import { useOslerSession } from "@/lib/osler/session-context";
import { dateLocale } from "@/lib/osler/i18n";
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

/** Recent-activity glyph per engine — the chip already carries the engine
 *  colour, so the icon should name the engine too instead of showing the
 *  OSCE activity pulse for a flashcard deck or a video. */
const RECENT_ENGINE_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  quiz: ListChecks,
  bank: ListChecks,
  mixed: ListChecks,
  exam: ListChecks,
  flashcard: Layers,
  written: PenLine,
  osce: Stethoscope,
  library: BookOpen,
  video: PlayCircle,
};

export function Dashboard({
  username: propUsername,
  onViewChange: propOnViewChange,
  onOpenPack: propOnOpenPack,
  onOpenArticle: propOnOpenArticle,
}: DashboardProps) {
  const { t, rtl, lang } = useI18n();
  const session = useOslerSession();
  const { navigate, prefetch } = useOslerRouter();
  // Quick actions mirror the surfaces this instance actually has. The gate hook
  // re-reads the live config once it lands, so a toggle applies without a
  // reload.
  const qbankAvailable = useViewAvailable("qbank");
  const flashcardsAvailable = useViewAvailable("flashcards");
  const libraryAvailable = useViewAvailable("library");
  const videosAvailable = useViewAvailable("videos");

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
  // Set when no category could be read at all. The dashboard's empty state is
  // "you have no packs", which must never be shown because a read failed.
  const [leavesFailed, setLeavesFailed] = React.useState(false);
  // The aggregates below (pack joins, article/video counts, continue card)
  // read the same category manifests as the hubs. When refreshing one fails
  // and the loader serves this device's local manifest, the numbers are the
  // local catalogue's — named by the same stale notice the hubs show, never
  // passed as fresh. Seeded from the loader so a warm revisit paints it
  // immediately instead of after the first failed round-trip.
  const aggregatesStale = React.useCallback(
    () =>
      enabledEngines().some((type) => getCategoryTreeFallback(type) !== null) ||
      getCategoryTreeFallback("library") !== null,
    [],
  );
  const [staleAggregates, setStaleAggregates] = React.useState(aggregatesStale);
  const [retryingAggregates, setRetryingAggregates] = React.useState(false);
  // Monotonic: the article/video loaders resolving after the pack trees must
  // not clear a notice the trees already earned. Only a leaves reload or the
  // retry below recomputes the flag outright.
  const refreshStaleAggregates = React.useCallback(() => {
    setStaleAggregates((prev) => prev || aggregatesStale());
  }, [aggregatesStale]);

  const leavesRef = React.useRef<ContentTreeNode[] | null>(null);
  const loadLeavesData = React.useCallback((forceRefresh = false) => {
    const types = enabledEngines().filter((t) => t !== "library");
    const folders = [...new Set(types)];
    return Promise.all(
      folders.map((type) =>
        loadCategoryTree(type, { force: forceRefresh })
          .then((tree) => ({ ok: true, tree, error: null as unknown }))
          .catch((error: unknown) => ({ ok: false, tree: [] as ContentTreeNode[], error })),
      ),
    )
      .then((results) => {
        const byUid = new Map(
          results.flatMap((r) => flattenTree(r.tree)).map((n) => [n.uid, n]),
        );
        const next = [...byUid.values()];
        // A refresh that fails over aggregates already on screen keeps them
        // and names them stale; replacing them with the partial result would
        // silently shrink every count. Only a cold total miss is the error
        // surface below.
        const anyRealFailure = results.some((r) => !r.ok && !isFolderNotPublished(r.error));
        if (forceRefresh && anyRealFailure && leavesRef.current && leavesRef.current.length > 0) {
          setStaleAggregates(true);
          return;
        }
        leavesRef.current = next;
        setLeaves(next);
        // Partial failure still renders what loaded; only a total miss is a
        // failure the student has to see as an error. A partial real failure
        // (or a local-manifest substitution) is the stale notice instead:
        // the aggregates are usable, but they are not the server's numbers.
        setLeavesFailed(results.length > 0 && !results.some((r) => r.ok));
        if (anyRealFailure && next.length > 0) setStaleAggregates(true);
        else setStaleAggregates(aggregatesStale());
      })
      .catch(() => {
        setLeaves([]);
        setLeavesFailed(true);
      });
  }, [aggregatesStale]);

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

  // Dashboard layout: section order + hidden sections, edited in
  // Settings → Dashboard and saved on the account. The dashboard only
  // renders it — there is no Customize button here anymore.
  const {
    order: dashOrder, hidden: dashHidden, sizes: dashSizes,
    toggleSection, reorderSections, setSectionSize, moveSection,
  } = useDashboardLayout();
  const pluginSurfaces = usePluginSurfaces();

  // Interactive edit mode (right-click / long-press → "Edit this
  // dashboard" in the app context menu): cards wiggle, drag to reorder
  // with live reflow, S/M/L sizes, hide, and an add tray. Every change
  // autosaves through useDashboardLayout — Done only exits the mode.
  const [editingDash, setEditingDash] = React.useState(false);
  const [dragDashId, setDragDashId] = React.useState<DashSection | null>(null);
  const visibleDashOrderRef = React.useRef<DashSection[]>([]);
  React.useEffect(() => {
    const enter = () => { haptic("selection"); setEditingDash(true); };
    window.addEventListener("osler-dashboard-edit", enter);
    return () => window.removeEventListener("osler-dashboard-edit", enter);
  }, []);
  React.useEffect(() => {
    if (!editingDash) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setEditingDash(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingDash]);

  const onDashDragMove = (e: React.PointerEvent) => {
    if (!dragDashId) return;
    const over = document.elementFromPoint(e.clientX, e.clientY)
      ?.closest?.("[data-dash-section]")?.getAttribute("data-dash-section") as DashSection | null;
    if (!over || over === dragDashId) return;
    const order = visibleDashOrderRef.current;
    const from = order.indexOf(dragDashId);
    const to = order.indexOf(over);
    if (from < 0 || to < 0) return;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, dragDashId);
    visibleDashOrderRef.current = next;
    reorderSections(next);
  };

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
    // The Today/Insights widgets also read tracker items and saved sessions;
    // those stores emit their own events and would otherwise stay stale while
    // the dashboard is mounted.
    const bump = () => setProgressRev((r) => r + 1);
    const events = ["osler-tracker-changed", "osler-sessions-changed", "osler-flashcard-changed"];
    for (const name of events) window.addEventListener(name, bump);
    return () => {
      unsub();
      unsubHydrated();
      for (const name of events) window.removeEventListener(name, bump);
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
        const deckUidSet = new Set(deckUids);
        for (const [key, r] of Object.entries(flashcardReview.getAll())) {
          if (r.deletedAt) continue;
          // Progressive colon-prefix lookup instead of O(reviews x decks).
          let uid: string | undefined;
          let cut = key.length;
          while (cut > 0) {
            const candidate = key.slice(0, cut);
            if (deckUidSet.has(candidate)) { uid = candidate; break; }
            cut = key.lastIndexOf(":", cut - 1);
          }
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
  const accuracyCount = useCountUp(accuracy, { ...(lang === "ar" ? { prefix: "٪" } : { suffix: "%" }), onceKey: "dash-accuracy" });

  const [articleCount, setArticleCount] = React.useState(() => getCachedAllArticles()?.length ?? 0);
  const [videoCount, setVideoCount] = React.useState(() => getCachedVideoCount() ?? 0);

  const loadArticlesData = React.useCallback(() => {
    return (async () => {
      try {
        const all = await listAllArticles();
        setArticleCount(all.length);
        setAllArticles(all);
        refreshStaleAggregates();
      } catch {
        // The count on screen (if any) is the local catalogue's now.
        if (getCategoryTreeFallback("library") !== null) setStaleAggregates(true);
      }
    })();
  }, [refreshStaleAggregates]);

  React.useEffect(() => {
    loadArticlesData();
    const handler = () => loadArticlesData();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadArticlesData]);

  const loadVideosData = React.useCallback(() => {
    return listAllVideos()
      .then((list) => {
        setVideos(list);
        setVideoCount(list.length);
        refreshStaleAggregates();
      })
      .catch(() => {
        if (getCategoryTreeFallback("video") !== null) setStaleAggregates(true);
      });
  }, [refreshStaleAggregates]);

  // The stale notice's retry: force every manifest the aggregates read past
  // the session caches. A source that answers again drops the metadata
  // walked from its local tree, so the rebuilt counts come from the fresh
  // catalogue; a source that still fails keeps the aggregates on screen and
  // the notice with them (the loaders never evict the local tree).
  const retryAggregates = React.useCallback(() => {
    setRetryingAggregates(true);
    const types = enabledEngines().filter((t) => t !== "library");
    Promise.allSettled([
      loadLeavesData(true),
      loadArticleTree({ force: true }),
      loadVideoTree({ force: true }),
    ])
      .then(async () => {
        if (getCategoryTreeFallback("library") === null) {
          clearArticlesCache();
          await loadArticlesData();
        }
        if (getCategoryTreeFallback("video") === null) {
          clearVideosCache();
          await loadVideosData();
        }
        // Leaves already recomputed the flag; a still-failing article/video
        // source must keep the notice even when the pack trees recovered.
        if (
          getCategoryTreeFallback("library") !== null ||
          getCategoryTreeFallback("video") !== null ||
          types.some((type) => getCategoryTreeFallback(type) !== null)
        ) {
          setStaleAggregates(true);
        } else {
          setStaleAggregates(false);
        }
      })
      .finally(() => setRetryingAggregates(false));
  }, [loadLeavesData, loadArticlesData, loadVideosData]);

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

  if (leavesFailed) {
    return (
      <div className="osler-page flex-1 min-h-0">
        <div className="osler-page__inner--wide">
          <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
            <p className="text-sm font-medium">{t("dash.contentLoadFailed")}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setLeaves(null);
                setLeavesFailed(false);
                loadLeavesData();
              }}
            >
              {t("common.retry")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // Sections render in the student's chosen order in the DOM itself, so
  // keyboard and screen-reader order match the visual order.
  const dashSections: Partial<Record<DashSection, React.ReactNode>> = {
    // Continue card — shows the active in-progress QBank session when one
    // exists. Clicking the card opens the resume dialog (same modal used
    // everywhere else) so the user can resume, dismiss, or discard. Falls
    // back to the most-recently-studied pack when there's no active
    // session, so the hero card is never empty.
    continue: activeSession ? (
          <Motion.button
            type="button"
            data-walkthrough="dash-continue"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ ...MOTION_TRANSITION.slow, delay: 0.05 }}
            onClick={() => { haptic("selection"); setResumeDialogOpen(true); }}
            whileTap={{ scale: 0.99 }}
            className="osler-surface-hero mb-6 p-4 @[24rem]:p-5 text-start w-full hover:shadow-e2 transition-shadow"
          >
            {/* Phone: text over buttons. The old row let `flex-1` shrink the
             * text column to ~90px while the shrink-0 button group stayed on
             * the same line, so the title stacked under the buttons and the
             * subtitle collapsed to a couple of glyphs at 360-430px. From `sm`
             * up the original side-by-side row is unchanged. */}
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="flex-1 min-w-0">
                <span className="text-2xs uppercase tracking-wider text-muted-foreground font-medium flex items-center gap-1.5">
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
                      className="h-full rounded-full bg-primary transition-[border-color,box-shadow,background-color,transform,width] duration-200"
                      style={{
                        width: `${activeSession.total > 0 ? Math.round(((activeSession.current + 1) / activeSession.total) * 100) : 0}%`,
                      }}
                    />
                  </div>
                  <span className="text-2xs text-muted-foreground tabular-nums whitespace-nowrap">
                    {formatPercent(
                      lang,
                      activeSession.total > 0
                        ? Math.round(((activeSession.current + 1) / activeSession.total) * 100)
                        : 0,
                    )}
                  </span>
                </div>
              </div>
              {/* Decorative affordance — the whole card above is the button,
                  so a real <button> here would nest and break hydration. */}
              <span className={cn(buttonVariants({ size: "lg" }), "shrink-0 pointer-events-none")}>
                <RotateCcw className={cn("size-4", rtl && "rtl-flip-x")} />
                {t("common.resume")}
              </span>
            </div>
          </Motion.button>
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
          <Motion.div
            data-walkthrough="dash-continue"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ ...MOTION_TRANSITION.slow, delay: 0.05 }}
            className="osler-surface-hero mb-6 p-4 @[24rem]:p-5"
          >
            {/* Phone: text over full-width buttons. `flex-1` used to let the
             * text column shrink to ~90px while the shrink-0 button group
             * stayed on the same line, so at 360-430px the title stacked under
             * the buttons and the subtitle collapsed to stray glyphs (measured
             * on the production build, e90f7db0). From `sm` up the original
             * side-by-side row is unchanged. */}
            <div className="flex flex-col gap-4 @[28rem]:flex-row @[28rem]:items-start @[28rem]:justify-between">
              <div className="min-w-0 @[28rem]:flex-1">
                <h2 className="text-base @[20rem]:text-lg md:text-xl font-semibold tracking-tight mb-1">
                  {t("dash.empty.title")}
                </h2>
                <p className="text-xs text-muted-foreground mb-3 line-clamp-2 @max-[11rem]:hidden" dir="auto">
                  {t("dash.empty.subtitle")}
                </p>
              </div>
              <div className="flex flex-col gap-2 @[28rem]:flex-row @[28rem]:items-center @[28rem]:shrink-0">
                <Button
                  className="w-full min-w-0 px-2 @max-[11rem]:hidden @[28rem]:w-auto @[28rem]:px-4"
                  size="lg"
                  variant="outline"
                  onClick={() => {
                    haptic("selection");
                    onViewChange("library");
                  }}
                >
                  <BookOpen className="size-4 shrink-0 @max-[11rem]:hidden" />
                  <span className="min-w-0 leading-tight">{t("dash.empty.library")}</span>
                </Button>
                <Button
                  className="w-full min-w-0 px-2 text-center @max-[11rem]:h-auto @max-[11rem]:py-2 @max-[11rem]:whitespace-normal @[28rem]:w-auto @[28rem]:px-4"
                  size="lg"
                  onClick={() => {
                    haptic("selection");
                    onViewChange("qbank");
                  }}
                >
                  <span className="min-w-0 leading-tight">{t("dash.empty.qbank")}</span>
                  <ArrowRight className={cn("size-4 shrink-0 @max-[11rem]:hidden", rtl && "rtl-flip-x")} />
                </Button>
              </div>
            </div>
          </Motion.div>
        ),
    stats: (
        <div className="grid grid-cols-1 @[11rem]:grid-cols-2 @[40rem]:grid-cols-4 gap-2 @[24rem]:gap-3 mb-6" data-walkthrough="dash-stats">
          <StatTile
            label={t("dash.packsStarted")}
            value={packsCount.display}
            icon={LibraryIcon}
            color="primary"
            playOnceKey="dash-packs"
            onClick={() => onViewChange("qbank")}
          />
          <StatTile
            label={t("dash.attemptedLabel")}
            value={attemptedCount.display}
            icon={Activity}
            color="primary"
            playOnceKey="dash-attempted"
            onClick={() => onViewChange("profile")}
          />
          <StatTile
            label={t("dash.correctLabel")}
            value={correctCount.display}
            icon={CheckCircle2}
            color="success"
            playOnceKey="dash-correct"
            onClick={() => onViewChange("profile")}
          />
          <StatTile
            label={t("dash.accuracy")}
            value={accuracyCount.display}
            icon={Target}
            color="warning"
            playOnceKey="dash-accuracy"
            onClick={() => onViewChange("profile")}
          />
        </div>
    ),
    streak: (
        <div className="mb-6 grid grid-cols-1 items-start gap-4 @[56rem]:grid-cols-[minmax(0,1fr)_20rem]">
          <StreakCard />
          <DashboardToday progressRev={progressRev} />
        </div>
    ),
    insights: (
<DashboardInsights progressRev={progressRev} />
    ),
    quick: (
        <div>
        <SectionHeading>{t("dash.quickActions")}</SectionHeading>
        {/* Profile is one tap away in the tab bar / avatar menu — the quick
            action duplicated chrome navigation and left an orphan card. */}
        <Stagger className="grid grid-cols-1 @[30rem]:grid-cols-2 gap-3 mb-8" data-walkthrough="dash-quickActions">
          <QuickAction
            icon={ListChecks}
            title={t("dash.qa.qbank.title")}
            subtitle={t("dash.qa.qbank.sub")}
            walkthrough="dash-qa-qbank"
            onPrefetch={() => prefetch("qbank")}
            onClick={() => onViewChange("qbank")}
            hidden={!qbankAvailable}
          />
          <QuickAction
            icon={Layers}
            title={t("dash.qa.flashcards.title")}
            subtitle={t("dash.qa.flashcards.sub")}
            onPrefetch={() => prefetch("flashcards")}
            onClick={() => onViewChange("flashcards")}
            hidden={!flashcardsAvailable}
          />
          <QuickAction
            icon={BookOpen}
            title={t("dash.qa.library.title")}
            subtitle={t("dash.qa.library.sub", { n: articleCount || "…" })}
            onPrefetch={() => prefetch("library")}
            onClick={() => onViewChange("library")}
            hidden={!libraryAvailable}
          />
          <QuickAction
            icon={PlayCircle}
            title={t("dash.qa.videos.title")}
            subtitle={t("dash.qa.videos.sub", { n: videoCount || "…" })}
            onPrefetch={() => prefetch("videos")}
            onClick={() => onViewChange("videos")}
            hidden={!videosAvailable}
          />
        </Stagger>
        </div>
    ),
    due: <DashboardDueCard progressRev={progressRev} />,
    weak: <DashboardWeakTopicsCard progressRev={progressRev} />,
    exams: <DashboardExamsCard />,
    notes: <DashboardNotesCard />,
    weekly: <DashboardWeeklyCard progressRev={progressRev} />,
    recent: recentPacks.length > 0 ? (
          <div className="mb-6">
            <SectionHeading>{t("dash.recentActivity")}</SectionHeading>
            <Motion.div
              variants={staggerContainerSlow}
              initial="hidden"
              animate="visible"
              className="grid grid-cols-1 @[30rem]:grid-cols-2 gap-3"
            >
              {recentPacks.map(({ node, progress }) => {
                const EngineIcon = RECENT_ENGINE_ICON[node.type] ?? Activity;
                return (
                <Motion.button
                  key={node.uid}
                  type="button"
                  variants={fadeUp}
                  whileHover={{ y: -2 }}
                  whileTap={{ scale: 0.99 }}
                  onClick={() => onOpenPack?.(node)}
                  {...ctxLinkAttrs(routeForContentNode(node), node.title)}
                  className="text-start osler-card--default osler-motion-card group hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <div className="flex items-start gap-3">
                    <div
                      className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                      style={{
                        background: `color-mix(in oklch, ${getEngineMeta(node.type).color} 15%, transparent)`,
                        color: getEngineMeta(node.type).color,
                      }}
                    >
                      <EngineIcon className="size-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="truncate text-sm font-semibold" title={node.title}>
                        {node.title}
                      </h3>
                      <p className="text-xs text-muted-foreground mb-1.5">
                        {t(`engine.${node.type}` as any)}
                      </p>
                      <div className="flex items-center gap-2 text-2xs text-muted-foreground">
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
                </Motion.button>
                );
              })}
            </Motion.div>
          </div>
        ) : null,
  };

  return (
    // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0`, not the `h-full` that
    // `.osler-page` carries. This root is a direct child of `.osler-vt-content`,
    // which is `overflow: visible` — per CSS Flexbox 9.9.4 that makes it
    // INDEFINITE for resolving a child's percentage height on Safari <= 17.x,
    // so `h-full` collapses to 0. `flex-basis: 0%` wins over `height: 100%` for
    // a flex item, so the `h-full` is inert and this box is immune.
    <div className="osler-page flex-1 min-h-0" data-dash-editable>
      <div className="osler-page__inner--wide flex flex-col">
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

        {staleAggregates ? (
          <StaleTreeBanner
            testId="dashboard-stale-banner"
            className="mb-4"
            retrying={retryingAggregates}
            onRetry={retryAggregates}
          />
        ) : null}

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

        {(() => {
          const pluginCardFor = (id: DashSection) => isPluginDashSection(id)
            ? pluginSurfaces.dashboardCards.find(
                (c) => c.pluginId && pluginDashSectionId(c.pluginId, c.id) === id)
            : undefined;
          const sectionName = (id: DashSection) => {
            const card = pluginCardFor(id);
            return card ? localizedText(card.title, lang) : t(`dash.section.${id}` as never);
          };
          const nodeFor = (id: DashSection): React.ReactNode => {
            if (isPluginDashSection(id)) {
              const card = pluginCardFor(id);
              if (!card) return null;
              const action = pluginSurfaces.actions.find(
                (a) => a.pluginId === card.pluginId && a.id === card.actionId,
              );
              return <PluginDashboardCardView card={card} action={action} />;
            }
            return dashSections[id] ?? null;
          };
          const visible = dashOrder.filter(
            (id) => !dashHidden.has(id) && (nodeFor(id) !== null || editingDash),
          );
          visibleDashOrderRef.current = visible;
          // 12-column grid. On phones S is 5/12 and M is 7/12 so an S and
          // an M pack into one row and neither is a squeezed third; from lg
          // S is a third and M a half. L is always the full row.
          const spanClass: Record<DashSize, string> = {
            s: "col-span-5 lg:col-span-4", m: "col-span-7 lg:col-span-6", l: "col-span-12",
          };
          const addable: DashSection[] = [
            ...DASH_SECTIONS.filter((id) => dashHidden.has(id)),
            ...pluginSurfaces.dashboardCards
              .filter((c) => c.pluginId)
              .map((c) => pluginDashSectionId(c.pluginId!, c.id))
              .filter((id) => dashHidden.has(id) || !dashOrder.includes(id)),
          ];
          return (
            <>
              {editingDash ? (
                <div
                  data-dash-edit-bar
                  className="sticky top-2 z-30 mb-4 flex items-center gap-3 rounded-2xl border border-border bg-popover/95 p-2 ps-4 shadow-e2 backdrop-blur"
                >
                  <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t("dash.editHint")}</p>
                  <Button
                    size="sm"
                    className="h-10 shrink-0 rounded-full px-5"
                    onClick={() => { haptic("selection"); setEditingDash(false); }}
                  >
                    <Check className="size-4" />
                    {t("dash.editDone")}
                  </Button>
                </div>
              ) : null}
              <div className="grid grid-cols-12 items-start gap-x-3 [grid-auto-flow:dense] sm:gap-x-4">
                {visible.map((id, idx) => {
                  const size = dashSizes[id] ?? "l";
                  const node = nodeFor(id);
                  return (
                    <Motion.div
                      key={id}
                      layout
                      data-dash-section={id}
                      data-dash-size={size}
                      className={cn("@container relative min-w-0", spanClass[size], dragDashId === id && "z-10 opacity-80")}
                      style={editingDash ? { touchAction: "none" } : undefined}
                      onPointerDown={editingDash ? (e) => {
                        if ((e.target as HTMLElement).closest("[data-dash-control]")) return;
                        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                        setDragDashId(id);
                        haptic("light");
                      } : undefined}
                      onPointerMove={editingDash ? onDashDragMove : undefined}
                      onPointerUp={editingDash ? () => setDragDashId(null) : undefined}
                      onPointerCancel={editingDash ? () => setDragDashId(null) : undefined}
                    >
                      <div
                        className={cn("flex flex-col-reverse", editingDash && dragDashId !== id && "osler-dash-wiggle")}
                        style={editingDash ? { animationDelay: `${(idx % 4) * 60}ms` } : undefined}
                      >
                        <div className={cn(editingDash && "pointer-events-none select-none")}>
                          {node ?? (
                            <div className="mb-6 rounded-xl border border-dashed border-border bg-card p-4 text-sm text-muted-foreground">
                              {sectionName(id)}
                            </div>
                          )}
                        </div>
                        {editingDash ? (
                          <div
                            data-dash-control
                            className="relative z-20 mx-auto mb-2 flex w-fit items-center gap-0.5 rounded-full border border-border bg-popover p-0.5 shadow-e2 sm:mx-0 sm:ms-auto sm:gap-1 sm:p-1"
                            onPointerDown={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              aria-label={t("dash.editDrag", { name: sectionName(id) })}
                              className="flex size-8 cursor-grab items-center justify-center rounded-full text-muted-foreground hover:bg-muted @[200px]:size-9"
                              onKeyDown={(e) => {
                                if (e.key === "ArrowUp") { e.preventDefault(); moveSection(id, -1); }
                                if (e.key === "ArrowDown") { e.preventDefault(); moveSection(id, 1); }
                              }}
                            >
                              <GripVertical className="size-4" />
                            </button>
                            <div role="group" aria-label={t("dash.editSize", { name: sectionName(id) })} className="flex items-center">
                              {DASH_SIZES.map((s) => (
                                <button
                                  key={s}
                                  type="button"
                                  aria-pressed={size === s}
                                  onClick={() => setSectionSize(id, s)}
                                  className={cn(
                                    "flex size-8 items-center justify-center rounded-full text-xs font-semibold @[200px]:size-9",
                                    size === s ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted",
                                  )}
                                >
                                  {/* Literal capitals, not the `uppercase` class:
                                      Arabic disables text-transform globally
                                      (globals.css), which left these Latin
                                      size letters rendering s/m/l in Arabic. */}
                                  {s.toUpperCase()}
                                </button>
                              ))}
                            </div>
                            <button
                              type="button"
                              aria-label={t("dash.hideSection", { name: sectionName(id) })}
                              onClick={() => toggleSection(id)}
                              className="flex size-8 items-center justify-center rounded-full text-muted-foreground hover:bg-muted @[200px]:size-9"
                            >
                              <EyeOff className="size-4" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    </Motion.div>
                  );
                })}
              </div>
              {editingDash && addable.length > 0 ? (
                <div className="mb-8 rounded-xl border border-dashed border-border bg-card/60 p-3">
                  <SectionHeading>{t("dash.editAdd")}</SectionHeading>
                  <div className="flex flex-wrap gap-2">
                    {addable.map((id) => (
                      <Button
                        key={id}
                        size="sm"
                        variant="outline"
                        aria-label={t("dash.editAddCard", { name: sectionName(id) })}
                        onClick={() => toggleSection(id)}
                      >
                        <Plus className="size-4" />
                        {sectionName(id)}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          );
        })()}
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
  const { t, rtl, lang } = useI18n();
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
    <Motion.div
      data-walkthrough="dash-continue"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ ...MOTION_TRANSITION.slow, delay: 0.05 }}
      className="osler-surface-hero mb-6 p-4 @[24rem]:p-5"
    >
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex-1 min-w-0">
          <span className="text-2xs uppercase tracking-wider text-muted-foreground font-medium flex items-center gap-1.5">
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
                  ? new Date(item.progress.lastAttempt).toLocaleDateString(dateLocale(lang))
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
                  className="h-full rounded-full bg-primary transition-[border-color,box-shadow,background-color,transform,width] duration-200"
                  style={{ width: `${videoPct}%` }}
                />
              </div>
              <span className="text-2xs text-muted-foreground tabular-nums whitespace-nowrap">
                {formatPercent(lang, videoPct)}
              </span>
            </div>
          )}
        </div>
        <Button size="lg" onClick={handleResume} className="shrink-0">
          {t("common.resume")}
          <ArrowRight className={cn("size-4", rtl && "rtl-flip-x")} />
        </Button>
      </div>
    </Motion.div>
  );
}

function QuickAction({
  icon: Icon,
  title,
  subtitle,
  onClick,
  onPrefetch,
  walkthrough,
  hidden,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  subtitle: string;
  onClick: () => void;
  onPrefetch?: () => void;
  walkthrough?: string;
  /** The engine behind this action is switched off for this instance. */
  hidden?: boolean;
}) {
  const { rtl } = useI18n();
  if (hidden) return null;
  return (
    <Motion.button
      type="button"
      data-walkthrough={walkthrough}
      onClick={onClick}
      onPointerEnter={onPrefetch}
      onTouchStart={onPrefetch}
      onFocus={onPrefetch}
      variants={fadeUp}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.99 }}
      className="text-start osler-card--default osler-motion-card group flex items-center gap-3 hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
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
          "size-4 text-muted-foreground shrink-0 transition-transform duration-200 group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5",
          rtl && "rtl-flip-x",
        )}
      />
    </Motion.button>
  );
}

