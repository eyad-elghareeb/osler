"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  PlayCircle,
  Play,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ArrowLeft,
  Clock,
  Tag,
  Folder,
  Video as VideoIcon,
  ListVideo,
  BookOpen,
  ExternalLink,
  ArrowDownUp,
  Check,
  CheckCircle2,
  Minus,
  Plus,
  RotateCcw,
} from "lucide-react";
import "plyr/dist/plyr.css";
import {
  loadVideoTree,
  loadNodeVideos,
  listAllVideos,
  resolveThumbnail,
  resolveVideoUrl,
  videoStreamKind,
  formatDuration,
  withVideoNode,
  isVideoWatched,
  type VideoListItem,
} from "@/lib/osler/videos";
import { ENGINE_META, findNodeByUid, getCachedCategoryTree, getCategoryTreeFallback } from "@/lib/osler/content";
import { storage, videoProgress, videoWatch, VIDEO_PROGRESS_EVENT } from "@/lib/osler/storage";
import { NextActionStrip } from "@/components/osler/next-action-strip";
import { useVideoWatch } from "@/hooks/use-video-watch";
import type { VideoResource, ContentTreeNode } from "@/lib/osler/types";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { setImmersiveMode } from "../immersive-mode";
import { useToast } from "@/hooks/use-toast";
import { useI18n } from "../i18n-provider";
import { HubSkeleton, EmptyState, InstanceEmptyState, PageHeader, SectionHeading, MetricBar, ContentUnavailableState, StaleTreeBanner } from "../ui-primitives";
import { NavigationStack } from "../navigation-stack";
import {
  haptic,
  acquireWakeLock,
  releaseWakeLock,
} from "@/lib/osler/native";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { staggerContainer, staggerContainerFlat, fadeUp } from "@/lib/osler/motion";
import {
  DEFAULT_SPEED,
  FINISH_MARGIN_S,
  RESUME_MIN_S,
  SPEED_MAX,
  SPEED_MIN,
  clampRate,
  fmtRate,
  fmtTime,
  parseStoredRate,
  resumeFromEntry,
} from "@/lib/osler/videos/playback";
import { useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { ctxLinkAttrs, syncUrlParam } from "@/lib/osler/deep-link";
import { VideoThumb } from "./video-thumb";
import { VideoPlayerView } from "./player-view";
import { collectLeaves, ensureYouTubeApiLoaded } from "./helpers";

const VIDEO_COLOR = ENGINE_META.video.color;

interface VideosStudioProps {
  /** Pre-selected video (used for deep links) — the video's stable id. */
  initialVideoId?: string;
  /** Pre-selected video PACK (deep link `?uid=`) — opens the pack's first
   *  video. A pack is what the content tree and the tracker attach, so it
   *  has to resolve to something. */
  initialPackUid?: string;
  /** Optional callback to open a library article. */
  onOpenArticle?: (id: string) => void;
  /** Called when the user swipes back to navigate to the Learn hub. */
  onNavigateBack?: () => void;
}

export function VideosStudio({
  initialVideoId,
  initialPackUid,
  onOpenArticle: propOnOpenArticle,
  onNavigateBack: propOnNavigateBack,
}: VideosStudioProps = {}) {
  const { t, contentFilter, rtl } = useI18n();
  const { navigate } = useOslerRouter();

  const onNavigateBack = propOnNavigateBack || (() => navigate("learn"));
  const onOpenArticle = propOnOpenArticle || ((id: string) => navigate("library", { article: id }));

  const [tree, setTree] = React.useState<ContentTreeNode[]>(() => getCachedCategoryTree("video") ?? []);
  // Tracks the initial tree/video-list fetch only (not per-folder loads,
  // which already have their own `folderLoading` shimmer grid) — without
  // this the hub previously rendered as if it were genuinely empty for a
  // frame before data arrived. Seeded from the sync manifest cache so a
  // warm revisit paints instantly instead of flashing the skeleton.
  // See design-library-roadmap.md.
  const [treeLoading, setTreeLoading] = React.useState(() => getCachedCategoryTree("video") === null);
  // Folder drill-down path (root → … → current), stored as uids so a tree
  // reload re-resolves fresh node objects. [] = root folder grid. Supports
  // arbitrary nesting depth, like the QBank Content tab.
  const [folderUidPath, setFolderUidPath] = React.useState<string[]>([]);
  const [folderVideos, setFolderVideos] = React.useState<VideoListItem[]>([]);
  const [folderLoading, setFolderLoading] = React.useState(false);
  // True when the last tree fetch failed — the hub must read as "load
  // failed" (toast + retry) rather than "no content".
  const [treeError, setTreeError] = React.useState(false);
  // The folder list on screen is the device's local copy because refreshing
  // it from the server failed — named by the banner, never passed as fresh.
  const [staleTree, setStaleTree] = React.useState(() => getCategoryTreeFallback("video") !== null);
  const [retryingTree, setRetryingTree] = React.useState(false);
  // Mirrors whether the hub has any tree to show. Background refreshes
  // (an admin publish fires osler-content-invalidated → loadTreeData)
  // must stay silent when the hub is already populated — see below.
  // Seeded from the same cache as `tree` so a warm revisit starts honest.
  const treeEmptyRef = React.useRef((getCachedCategoryTree("video") ?? []).length === 0);
  const { toast } = useToast();
  // Sort ("more options" layer). Content search lives in the global
  // search bar (AppShell → GlobalSearchPanel), not per-view.
  const [sortMode, setSortMode] = React.useState<"default" | "longest" | "shortest" | "title">("default");
  // Watch-history filter — backed by the synced videoWatch store so viewed /
  // unviewed state follows the user across devices.
  const [watchFilter, setWatchFilter] = React.useState<"all" | "watched" | "unwatched">("all");
  const watchedIds = useVideoWatch();

  // Next-action strip: the most recently watched unfinished video, from
  // the saved resume positions. The same gate the player applies on open
  // (`resumeFromEntry`: past the intro, not inside the finish margin), so
  // the strip never promises a resume the player would not perform. The
  // full video list is only fetched when a resumable position exists —
  // the hub otherwise stays manifest-only. Reactive across position
  // writes (closing the player), hydration, and sync pulls.
  const [resumeVideo, setResumeVideo] = React.useState<{
    video: VideoListItem;
    position: number;
    duration?: number;
  } | null>(null);
  const [progressTick, setProgressTick] = React.useState(0);
  React.useEffect(() => {
    const bump = () => setProgressTick((n) => n + 1);
    window.addEventListener(VIDEO_PROGRESS_EVENT, bump);
    const unsubHydrated = storage.onHydrated(bump);
    return () => {
      window.removeEventListener(VIDEO_PROGRESS_EVENT, bump);
      unsubHydrated();
    };
  }, []);
  React.useEffect(() => {
    void progressTick;
    const entries = Object.entries(videoProgress.all())
      .filter(([, e]) => resumeFromEntry(e) !== undefined)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    if (entries.length === 0) {
      setResumeVideo(null);
      return;
    }
    let cancelled = false;
    listAllVideos()
      .then((all) => {
        if (cancelled) return;
        const byId = new Map<string, VideoListItem>();
        for (const v of all) {
          byId.set(v.id, v);
          if (v.rawId && v.rawId !== v.id && !byId.has(v.rawId)) byId.set(v.rawId, v);
        }
        // Newest first; a position whose video was removed falls through
        // to the next one instead of surfacing a ghost entry.
        for (const [id, e] of entries) {
          const video = byId.get(id);
          if (!video) continue;
          setResumeVideo({
            video,
            position: e.t,
            ...(typeof e.d === "number" && e.d > 0 ? { duration: e.d } : {}),
          });
          return;
        }
        setResumeVideo(null);
      })
      .catch(() => {
        if (!cancelled) setResumeVideo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [progressTick]);

  // The active video being played (or null = hub view).
  const [activeVideo, setActiveVideo] = React.useState<VideoListItem | null>(null);
  // Playlist: list of other videos in the same folder (for "up next").
  const [playlist, setPlaylist] = React.useState<VideoListItem[]>([]);

  // Swipe-back gesture to navigate to Learn hub — disabled while watching
  // a video or while a folder subpage is open (the NavigationStack owns the
  // drag there and pops one level per swipe).
  const swipeDismissProps = useSwipeBackDismiss({
    onDismiss: () => {
      if (activeVideo) closeVideo();
      else onNavigateBack?.();
    },
    direction: "horizontal",
    rtl,
    disabled: !!activeVideo || folderUidPath.length > 0,
  });

  /* ── Load tree (manifest) only — folder videos load on demand ── */
  const loadTreeData = React.useCallback((forceRefresh = false) => {
    setTreeLoading(true);
    setTreeError(false);
    if (forceRefresh) setRetryingTree(true);
    (async () => {
      try {
        const treeData = await loadVideoTree({ force: forceRefresh });
        setTree(treeData);
        treeEmptyRef.current = treeData.length === 0;
        // Resolved is not the same as fresh: the loader may have served the
        // bundled manifest after the remote one failed. Say so.
        setStaleTree(getCategoryTreeFallback("video") !== null);
        // Drop drill-down levels whose nodes vanished (admin removed a folder).
        setFolderUidPath((curr) => {
          const pruned = curr.filter((uid) => findNodeByUid(treeData, uid) !== null);
          return pruned.length === curr.length ? curr : pruned;
        });
        // No background warm of every leaf here: with dozens of packs that
        // is a 60+ request burst fighting the folder the user actually
        // opens for connections. Leaves load on folder open (cached) and
        // on folder-card hover (see warmFolderLeaves below) instead.
      } catch (e) {
        console.error("Failed to load videos tree:", e);
        // With a catalogue already on screen, a failed refresh is a stale
        // notice over usable content — and still no error toast over a
        // playing video. Only a cold failure earns the error surface.
        if (treeEmptyRef.current) {
          setTreeError(true);
          toast({ title: t("videos.loadFailed"), variant: "destructive" });
        } else {
          setStaleTree(true);
        }
      } finally {
        setTreeLoading(false);
        setRetryingTree(false);
      }
    })();
  }, [toast, t]);

  React.useEffect(() => {
    loadTreeData();
    // Start the YouTube API download while the user is still browsing the
    // hub, so the first player open usually boots instantly. Fire-and-forget:
    // the player boot re-checks YT.Player and waits if needed.
    void ensureYouTubeApiLoaded();
    const handler = () => loadTreeData();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadTreeData]);

  // The current drill-down folder (last path entry). Uids re-resolve
  // against the latest tree so reloads never serve stale node objects.
  const pathNodes = React.useMemo(
    () =>
      folderUidPath
        .map((uid) => findNodeByUid(tree, uid))
        .filter((n): n is ContentTreeNode => n !== null),
    [folderUidPath, tree],
  );
  const currentUid = pathNodes.at(-1)?.uid ?? null;

  // Load videos in the current folder. Only leaf folders fetch: branch
  // layers render subfolder cards (counts come from the manifest), so
  // fetching every descendant leaf on open is pure waste — leaves fetch
  // on open and on card hover (warmFolderLeaves) instead. Each video is
  // stamped with its leaf's uid/path so the player can rebuild the
  // playlist for "Up next". Stale responses are dropped so rapid folder
  // switches can't overwrite the grid with the wrong folder's videos.
  // At the root ([] path) no videos load — the root shows folder cards only.
  const folderReqRef = React.useRef(0);
  // Last folder uid whose videos loaded successfully. A failed *background*
  // refresh (admin publish, offline blip) for the already-open folder keeps
  // the stale grid instead of wiping it to an empty state; a folder that
  // never loaded still clears so a new folder never shows another's videos.
  const loadedFolderRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!currentUid) {
      setFolderVideos([]);
      return;
    }
    const node = findNodeByUid(tree, currentUid);
    if (!node) {
      setFolderVideos([]);
      return;
    }
    // Branch layers show subfolder cards only — don't fetch descendant
    // videos the grid never renders (opening Awwad used to fire 24 leaf
    // fetches for cards nobody sees).
    if (node.items.length > 0) {
      folderReqRef.current += 1;
      loadedFolderRef.current = currentUid;
      setFolderVideos([]);
      setFolderLoading(false);
      return;
    }
    folderReqRef.current += 1;
    const req = folderReqRef.current;
    setFolderLoading(true);
    const leaves = collectLeaves(node);
    Promise.all(leaves.map(loadNodeVideos))
      .then((arrays) => {
        if (folderReqRef.current !== req) return;
        // Stamp each video with its own leaf's manifest uid — the stable id
        // is derived per leaf, so same-slug videos in sibling packs stay distinct.
        const all = arrays.flatMap((vids, i) => vids.map((v) => withVideoNode(v, leaves[i])));
        if (contentFilter !== "all") {
          setFolderVideos(all.filter((v) => v.lang === contentFilter));
        } else {
          setFolderVideos(all);
        }
        loadedFolderRef.current = currentUid;
      })
      .catch((e) => {
        if (folderReqRef.current !== req) return;
        console.error("Failed to load folder videos:", e);
        if (loadedFolderRef.current !== currentUid) setFolderVideos([]);
      })
      .finally(() => {
        if (folderReqRef.current !== req) return;
        setFolderLoading(false);
      });
  }, [currentUid, tree, contentFilter]);

  // Open initial video if provided — resolve it from the folder lists on
  // demand (the hub itself never fetches every video up front). Matches the
  // stable id first, then the pre-fix authored id / YouTube id so old shared
  // links keep resolving.
  React.useEffect(() => {
    if (!initialVideoId) return;
    let cancelled = false;
    listAllVideos()
      .then((all) => {
        if (cancelled) return;
        const found = all.find(
          (v) => v.id === initialVideoId || v.rawId === initialVideoId || v.source?.id === initialVideoId,
        );
        if (found) openVideo(found);
        // The link was meant to open one video. Landing on the hub with
        // nothing said reads as "the link was wrong"; say what happened.
        else toast({ title: t("videos.linkNotFound"), variant: "destructive" });
      })
      .catch(() => {
        if (!cancelled) toast({ title: t("videos.linkNotFound"), variant: "destructive" });
      });
    return () => {
      cancelled = true;
    };
  }, [initialVideoId]);

  // Open a video PACK (`?uid=`) — the id the content tree, the tracker and
  // the curriculum attach. A pack holds one or more videos; the first one is
  // the pack's entry point (the same rule the library hub uses for an
  // article pack). Without this the pack link landed on the hub grid and
  // the shared link opened nothing.
  React.useEffect(() => {
    if (!initialPackUid) return;
    let cancelled = false;
    listAllVideos()
      .then((all) => {
        if (cancelled) return;
        const inPack = all.filter((v) => v.nodeUid === initialPackUid);
        if (inPack[0]) openVideo(inPack[0]);
        else toast({ title: t("videos.linkNotFound"), variant: "destructive" });
      })
      .catch(() => {
        if (!cancelled) toast({ title: t("videos.linkNotFound"), variant: "destructive" });
      });
    return () => {
      cancelled = true;
    };
  }, [initialPackUid]);

  // Hide the global mobile tab bar while a video is playing.
  React.useEffect(() => {
    setImmersiveMode(!!activeVideo);
    return () => setImmersiveMode(false);
  }, [activeVideo]);

  // Keep the screen awake while the player is open. The wrapper re-acquires
  // on visibility change and no-ops on unsupported browsers.
  React.useEffect(() => {
    if (!activeVideo) return;
    let cancelled = false;
    void acquireWakeLock(() => !cancelled && !!activeVideo)
      .then((handle) => { if (cancelled) void handle?.release(); })
      .catch((err) => console.warn("[videos] wake lock acquisition failed", err));
    return () => {
      cancelled = true;
      void releaseWakeLock();
    };
  }, [activeVideo]);

  /* ── Actions ── */
  function openVideo(video: VideoListItem | (VideoResource & { nodeUid?: string; nodePath?: string; rawId?: string })) {
    const item: VideoListItem = {
      ...video,
      rawId: video.rawId ?? video.id,
      nodeUid: video.nodeUid ?? "",
      nodePath: video.nodePath ?? "",
    };
    setActiveVideo(item);
    // Keep the URL on the open video: the address bar is what "Copy link"
    // shares, and a reload must reopen the same video. The pack param is
    // dropped — the item id is the stronger, exact form.
    syncUrlParam("video", item.id);
    syncUrlParam("uid", null);
    // Keep the API preload in flight for deep-link opens that skipped the
    // hub mount preload (single-flight — free when already loaded).
    void ensureYouTubeApiLoaded();
    // Build playlist: videos in the same folder as `video`. Each entry is
    // stamped with its own leaf, so same-slug videos in sibling packs stay
    // distinct (and r2 sources resolve against the right pack folder).
    if (folderVideos.some((v) => v.id === item.id)) {
      // Opened from the current folder grid — its videos are already loaded;
      // reuse them instead of refetching every leaf JSON for the playlist.
      setPlaylist(folderVideos);
    } else if (item.nodeUid) {
      const nodeUid = item.nodeUid;
      const node = findNodeByUid(tree, nodeUid);
      if (node) {
        const leaves = collectLeaves(node);
        Promise.all(leaves.map(loadNodeVideos)).then((arrays) => {
          setPlaylist(arrays.flatMap((vids, i) => vids.map((v) => withVideoNode(v, leaves[i]))));
        });
      } else {
        // Deep link opened before the hub tree resolved — same folder via the
        // cached video list instead of an empty playlist.
        void listAllVideos().then((all) => {
          setPlaylist(all.filter((v) => v.nodeUid === nodeUid));
        });
      }
    }
  }

  function closeVideo() {
    setActiveVideo(null);
    setPlaylist([]);
    // The address bar is the share target — leaving `?video=` behind would
    // make "Copy link" point at a video that is no longer on screen.
    syncUrlParam("video", null);
  }

  function playNext() {
    if (!activeVideo || playlist.length === 0) return;
    const idx = playlist.findIndex((v) => v.id === activeVideo.id);
    if (idx < 0 || idx >= playlist.length - 1) return;
    openVideo(playlist[idx + 1]);
  }

  function playPrev() {
    if (!activeVideo || playlist.length === 0) return;
    const idx = playlist.findIndex((v) => v.id === activeVideo.id);
    if (idx <= 0) return;
    openVideo(playlist[idx - 1]);
  }

  // Sorted + watch-filtered view of the current folder's videos (hooks stay
  // above the player/skeleton early returns).
  const displayVideos = React.useMemo(() => {
    const filtered = watchFilter === "all"
      ? [...folderVideos]
      : folderVideos.filter((v) => (watchFilter === "watched") === isVideoWatched(watchedIds, v));
    if (sortMode === "longest") filtered.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));
    else if (sortMode === "shortest") filtered.sort((a, b) => (a.duration ?? Infinity) - (b.duration ?? Infinity));
    else if (sortMode === "title") filtered.sort((a, b) => a.title.localeCompare(b.title));
    return filtered;
  }, [folderVideos, sortMode, watchFilter, watchedIds]);

  const watchedInFolder = React.useMemo(
    () => folderVideos.filter((v) => isVideoWatched(watchedIds, v)).length,
    [folderVideos, watchedIds],
  );

  const selectWatchFilter = React.useCallback((f: "all" | "watched" | "unwatched") => {
    haptic("selection");
    setWatchFilter(f);
  }, []);

  // Warm thumbnail bytes for the above-fold cards as soon as the folder's
  // videos resolve so they paint from cache. Capped: prewarming the whole
  // list (100+ on big folders) defeats the cards' own lazy loading and
  // fires a thumbnail avalanche on every folder open.
  React.useEffect(() => {
    if (typeof Image === "undefined") return;
    for (const v of displayVideos.slice(0, 8)) {
      const t = resolveThumbnail(v);
      if (t) {
        const im = new Image();
        im.decoding = "async";
        im.src = t;
      }
    }
  }, [displayVideos]);

  // Root nodes visible under the content-language filter. Branches stay
  // intact so the user can always drill in; leaf packs filter by lang.
  const filteredRoots = React.useMemo(() => {
    if (contentFilter === "all") return tree;
    return tree.filter((node) => node.items.length > 0 || (node.lang ?? "en") === contentFilter);
  }, [tree, contentFilter]);

  const visibleChildren = React.useCallback(
    (node: ContentTreeNode): ContentTreeNode[] => {
      if (contentFilter === "all") return node.items;
      return node.items.filter((child) => child.items.length > 0 || (child.lang ?? "en") === contentFilter);
    },
    [contentFilter],
  );

  // Prefetch a folder's leaf videos on hover/focus so opening it usually
  // reads from cache. Single-flight via loadNodeVideos' inflight map —
  // repeat hovers and races with the folder-open fetch cost nothing.
  const warmFolderLeaves = React.useCallback((node: ContentTreeNode) => {
    if (typeof window === "undefined") return;
    try {
      void Promise.all(collectLeaves(node).map((leaf) => loadNodeVideos(leaf))).catch(() => {});
    } catch {
      /* best-effort only */
    }
  }, []);

  const pushFolder = React.useCallback((node: ContentTreeNode) => {
    haptic("selection");
    setFolderUidPath((p) => (p[p.length - 1] === node.uid ? p : [...p, node.uid]));
  }, []);

  const popFolder = React.useCallback((depth?: number) => {
    haptic("selection");
    setFolderUidPath((p) => p.slice(0, depth ?? -1));
  }, []);

  const totalVideos = React.useCallback(
    (node: ContentTreeNode): number => node.itemCount ?? node.questionCount ?? collectLeaves(node).length,
    [],
  );

  /* ── Render: Hub loading skeleton (initial tree fetch only) ── */
  // Never for a background refresh or while watching: the player overlay
  // is part of this component's tree, so a skeleton early-return would
  // destroy the YouTube/Plyr instance and restart the video whenever an
  // admin publishes mid-watch. While watching, the hub behind the overlay
  // refreshes silently; while browsing, the populated grid stays put.
  if (treeLoading && tree.length === 0 && !activeVideo) {
    // WEBKIT-FLEX-HEIGHT FIX: HubSkeleton's `.osler-page` root mounts
    // directly in the `overflow: visible` `.osler-vt-content` (contract in
    // app-shell.tsx) — without `flex-1 min-h-0` its `h-full` collapses to 0
    // on older WebKit and the load reads as an empty page.
    return <HubSkeleton statCount={0} cardCount={6} className="flex flex-col flex-1 min-h-0" />;
  }
  // A toast disappears and leaves the user staring at an empty grid, so the
  // failed first load also gets a persistent surface with a retry.
  if (treeError && tree.length === 0 && !activeVideo) {
    return (
      // WEBKIT-FLEX-HEIGHT FIX: same contract as above — a bare `.osler-page`
      // here collapses on older WebKit, hiding the retry surface entirely.
      <div className="osler-page flex flex-1 min-h-0">
        <div className="osler-page__inner">
          <ContentUnavailableState onRetry={() => loadTreeData()} />
        </div>
      </div>
    );
  }

  // Sort control for a folder level header. Videos stream online only — the
  // pack JSON precache would only store links, never video bytes, so no
  // offline download button here (it promised more than it could deliver).
  // Content search lives in the global search bar, not here.
  const renderLevelActions = (node: ContentTreeNode) => (
    <div className="flex items-center gap-2 shrink-0">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5" aria-label={t("videos.sort")}>
            <ArrowDownUp className="size-3.5" />
            <span className="hidden sm:inline">
              {sortMode === "default"
                ? t("videos.sortDefault")
                : sortMode === "longest"
                  ? t("videos.sortLongest")
                  : sortMode === "shortest"
                    ? t("videos.sortShortest")
                    : t("videos.sortTitle")}
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {([
            ["default", t("videos.sortDefault")],
            ["longest", t("videos.sortLongest")],
            ["shortest", t("videos.sortShortest")],
            ["title", t("videos.sortTitle")],
          ] as const).map(([mode, label]) => (
            <DropdownMenuItem
              key={mode}
              onClick={() => {
                haptic("selection");
                setSortMode(mode);
              }}
            >
              {label}
              {sortMode === mode && <Check className="size-3.5 ms-auto" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  // One folder card — branches drill deeper, leaf packs open their videos.
  // Same canonical card recipe as the QBank Content tab.
  const renderFolderCard = (node: ContentTreeNode, idx: number) => {
    const isBranch = node.items.length > 0;
    const videoCount = totalVideos(node);
    return (
      <button
        key={node.uid}
        type="button"
        onClick={() => pushFolder(node)}
        onMouseEnter={() => warmFolderLeaves(node)}
        onFocus={() => warmFolderLeaves(node)}
        aria-label={node.title}
        className="osler-fade-in text-start bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 transition-[border-color,box-shadow,background-color,transform,width] group flex flex-col gap-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 w-full"
        style={{ animationDelay: `${Math.min(idx, 10) * 0.04}s` }}
      >
        <div className="flex items-center gap-3.5">
          <div
            className="size-12 rounded-xl flex items-center justify-center shrink-0"
            style={{ backgroundColor: `color-mix(in oklch, ${VIDEO_COLOR} 12%, transparent)`, color: VIDEO_COLOR }}
          >
            {isBranch ? <Folder className="size-6" /> : <VideoIcon className="size-6" />}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold text-sm truncate text-foreground leading-snug">{node.title}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              {isBranch ? (
                <>
                  {node.items.length === 1 ? t("videos.oneSubfolder") : t("videos.subfolders", { n: node.items.length })}
                  {" · "}
                  {videoCount === 1 ? t("videos.oneVideo") : t("videos.videosCount", { n: videoCount })}
                </>
              ) : (
                videoCount === 1 ? t("videos.oneVideo") : t("videos.videosCount", { n: videoCount })
              )}
            </p>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground/50">
            {t("videos.openFolder")}
          </span>
          <ChevronRight className={cn("size-4 text-muted-foreground/40 group-hover:text-primary transition-colors shrink-0", rtl && "rtl-flip-x")} />
        </div>
      </button>
    );
  };

  // Video grid for the current folder — while a new folder loads, keep
  // showing the previous folder's cards instead of flashing the skeleton;
  // the skeleton only shows on a genuinely empty grid.
  const renderVideoGrid = () => {
    if (folderLoading && folderVideos.length === 0) {
      return (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="osler-card--default">
              <Skeleton className="aspect-video w-full rounded-lg mb-3" />
              <Skeleton className="h-4 w-3/4 mb-2" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          ))}
        </div>
      );
    }
    if (displayVideos.length === 0) {
      // Filter-aware empty states: the history filters explain themselves
      // instead of looking like missing content.
      if (watchFilter === "watched") {
        return <EmptyState icon={CheckCircle2} title={t("videos.watched")} description={t("videos.noWatchedYet")} />;
      }
      if (watchFilter === "unwatched") {
        return <EmptyState icon={CheckCircle2} title={t("videos.unwatched")} description={t("videos.allWatched")} />;
      }
      return <InstanceEmptyState icon={VideoIcon} title={t("videos.empty")} />;
    }
    // Large folders hold 100+ videos: a per-card stagger makes the tail
    // start seconds late and reads as "still loading", so big grids paint
    // in one sweep instead (same fadeUp, zero stagger).
    const staggerGrid = displayVideos.length <= 24;
    return (
      // Same card animation as the dashboard grids: a shared stagger
      // container orchestrates per-card fadeUp entrances (no hand-rolled
      // per-card delays), with a subtle hover lift + tap scale.
      <Motion.div
        variants={staggerGrid ? staggerContainer : staggerContainerFlat}
        initial="hidden"
        animate="visible"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
      >
        {displayVideos.map((video, idx) => {
          const lang = video.lang ?? "en";
          return (
            <Motion.button
              key={video.id}
              type="button"
              variants={fadeUp}
              whileHover={{ y: -2 }}
              whileTap={{ scale: 0.99 }}
              onClick={() => { haptic("light"); openVideo(video); }}
              {...ctxLinkAttrs(routeFor("videos", { video: video.id }), video.title)}
              // Chrome follows the UI direction (see qbank PackCard);
              // title/instructor/tags carry the video language below.
              className="text-start group bg-card border border-border rounded-xl overflow-hidden hover:border-primary/40 hover:shadow-e2 osler-motion-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {/* Thumbnail */}
              <div className="relative aspect-video bg-muted overflow-hidden">
                <VideoThumb video={video} eager={idx < 6} alt={video.title} />
                {/* Play overlay */}
                <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent opacity-90" />
                <div className="absolute inset-0 flex items-center justify-center">
                  <div
                    className="size-12 rounded-full flex items-center justify-center backdrop-blur-sm bg-black/60 border border-white/30 text-white group-hover:scale-110 transition-[border-color,box-shadow,background-color,transform,width]"
                  >
                    <Play className="size-5 ms-0.5" fill="currentColor" />
                  </div>
                </div>
                {/* Duration badge */}
                {video.duration != null && (
                  <div className="absolute bottom-2 end-2 px-1.5 py-0.5 rounded-xs text-2xs font-medium tabular-nums bg-black/70 text-white">
                    {formatDuration(video.duration)}
                  </div>
                )}
                {/* Specialty badge */}
                {video.specialty && (
                  <div className="absolute top-2 start-2 px-2 py-0.5 rounded-full text-2xs font-medium bg-black/60 text-white backdrop-blur-sm">
                    {video.specialty}
                  </div>
                )}
                {/* Watched badge — state-only (the card root is already a
                    button, so this must not be interactive). */}
                {isVideoWatched(watchedIds, video) && (
                  <div className="absolute top-2 end-2 flex items-center gap-1 px-2 py-0.5 rounded-full text-2xs font-medium bg-black/60 text-white backdrop-blur-sm">
                    <CheckCircle2 className="size-3" />
                    {t("videos.watched")}
                  </div>
                )}
              </div>

              {/* Meta */}
              <div className="p-3">
                <h2 dir="auto" lang={lang} className={cn("text-sm font-semibold line-clamp-2 mb-1 group-hover:text-primary transition-colors text-start", lang === "ar" && "osler-ar-text")}>
                  {video.title}
                </h2>
                {video.instructor && (
                  <p dir="auto" lang={lang} className={cn("text-xs text-muted-foreground line-clamp-1 mb-1.5 text-start", lang === "ar" && "osler-ar-text")}>
                    {video.instructor}
                  </p>
                )}
                {video.tags && video.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {video.tags.slice(0, 3).map((tag) => (
                      <span
                        key={tag}
                        dir="auto"
                        className="inline-flex items-center gap-0.5 text-2xs font-medium px-1.5 py-0.5 rounded-full bg-muted/60 text-muted-foreground border border-border"
                      >
                        <Tag className="size-2" />
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </Motion.button>
          );
        })}
      </Motion.div>
    );
  };

  // Root level — folder cards only (videos appear once inside a folder),
  // matching the QBank / Flashcards hub pattern.
  const homeView = (
    <div className="osler-page__inner--wide">
      <PageHeader
        inline
        inlineIcon={PlayCircle}
        inlineIconColor={VIDEO_COLOR}
        title={t("videos.title")}
        subtitle={t("videos.subtitle")}
      />
      {staleTree ? (
        <StaleTreeBanner
          testId="videos-stale-banner"
          className="mt-4"
          retrying={retryingTree}
          onRetry={() => loadTreeData(true)}
        />
      ) : null}
      <div className="mt-4">
        {tree.length === 0 ? (
          treeError ? (
            <EmptyState
              icon={VideoIcon}
              title={t("videos.loadFailed")}
              description={t("videos.loadFailedDesc")}
              actions={
                <Button variant="outline" onClick={() => { haptic("selection"); loadTreeData(); }}>
                  <RotateCcw className="size-4 me-1.5" />
                  {t("common.retry")}
                </Button>
              }
            />
          ) : (
            <InstanceEmptyState icon={VideoIcon} title={t("videos.empty")} />
          )
        ) : filteredRoots.length === 0 ? (
          <EmptyState icon={Folder} title={t("videos.empty")} description={t("videos.emptyDesc")} />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredRoots.map((node, idx) => renderFolderCard(node, idx))}
          </div>
        )}
      </div>
      {/* Next action last, under the folder grid. */}
      {resumeVideo && resumeVideo.video.id !== activeVideo?.id && (() => {
        const total =
          resumeVideo.duration && resumeVideo.duration > 0
            ? resumeVideo.duration
            : resumeVideo.video.duration;
        const pct =
          total && total > 0
            ? Math.min(100, Math.round((resumeVideo.position / total) * 100))
            : undefined;
        return (
          <NextActionStrip
            className="mt-4"
            icon={PlayCircle}
            eyebrow={t("videos.resume.inProgress")}
            title={resumeVideo.video.title}
            // With a percent the resume point rides beside the bar; without
            // a duration there is no bar, so it is the description line.
            description={
              pct === undefined
                ? t("videos.resume.at", { time: fmtTime(resumeVideo.position) })
                : undefined
            }
            descriptionClassName="text-2xs"
            progress={
              pct !== undefined
                ? {
                    value: pct,
                    label: t("videos.resume.percent", { n: pct }),
                    detail: t("videos.resume.atOf", {
                      time: fmtTime(resumeVideo.position),
                      total: fmtTime(total ?? 0),
                    }),
                  }
                : undefined
            }
            actionLabel={t("common.resume")}
            actionAriaLabel={t("videos.resume.aria", {
              title: resumeVideo.video.title,
              time: fmtTime(resumeVideo.position),
            })}
            actionIcon={Play}
            onAction={() => openVideo(resumeVideo.video)}
          />
        );
      })()}
    </div>
  );

  // ── FOLDER PAGES (one NavigationStack layer per folder depth) ──
  // Mirrors the QBank Content tab: each drilled folder renders its own keyed
  // layer (key = folder uid), so drilling deeper pushes a new slide-in layer
  // and swiping back pops exactly one level, revealing the parent folder
  // underneath. (A single slot tracking only the current folder would
  // hot-swap content with no push animation and reveal the root grid
  // mid-drag instead of the parent.)
  // Videos load for the current (deepest) folder only; ancestor layers show
  // their child-folder grid, which needs no per-folder state. An ancestor
  // with no visible children is reachable only via a mid-drill content-filter
  // change — it shows a shimmer until it becomes current and loads.
  const renderFolderPage = (folder: ContentTreeNode, depth: number) => {
    const isCurrent = depth === pathNodes.length - 1;
    const children = visibleChildren(folder);
    const isBranch = folder.items.length > 0;
    const backLabel =
      depth > 0 ? (pathNodes[depth - 1]?.title ?? t("videos.allFolders")) : t("videos.allFolders");
    return (
      <div key={folder.uid} className="osler-page__inner--wide">
        <button
          type="button"
          onClick={() => popFolder(depth)}
          className="flex min-h-9 items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors mb-2 -mt-1.5"
        >
          <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
          {backLabel}
        </button>
        <div className="flex items-start justify-between gap-3 mb-1">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="size-12 rounded-xl flex items-center justify-center shrink-0"
              style={{ backgroundColor: `color-mix(in oklch, ${VIDEO_COLOR} 12%, transparent)`, color: VIDEO_COLOR }}
            >
              {isBranch ? <Folder className="size-6" /> : <VideoIcon className="size-6" />}
            </div>
            <div className="min-w-0">
              <h1 className="text-2xl md:text-3xl font-bold tracking-tight truncate">{folder.title}</h1>
              <p className="text-sm text-muted-foreground">
                {isBranch ? (
                  <>
                    {children.length === 1 ? t("videos.oneSubfolder") : t("videos.subfolders", { n: children.length })}
                    {" · "}
                    {totalVideos(folder) === 1 ? t("videos.oneVideo") : t("videos.videosCount", { n: totalVideos(folder) })}
                  </>
                ) : (
                  totalVideos(folder) === 1 ? t("videos.oneVideo") : t("videos.videosCount", { n: totalVideos(folder) })
                )}
              </p>
            </div>
          </div>
          {renderLevelActions(folder)}
        </div>
        {/* Folder layer covers the hub home: name the local list here. */}
        {staleTree ? (
          <StaleTreeBanner
            testId="videos-folder-stale-banner"
            className="mt-4"
            retrying={retryingTree}
            onRetry={() => loadTreeData(true)}
          />
        ) : null}
        {children.length > 0 && (
          <div className="mt-6">
            <SectionHeading icon={Folder}>{t("videos.folders")}</SectionHeading>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {children.map((node, idx) => renderFolderCard(node, idx))}
            </div>
          </div>
        )}
        {children.length === 0 && isCurrent && (
          <div className="mt-6">
            <SectionHeading icon={VideoIcon}>{t("videos.allVideos")}</SectionHeading>
            {folderVideos.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 mb-3">
                {/* Folder watch progress */}
                <div className="flex items-center gap-2 flex-1 min-w-44">
                  <MetricBar
                    value={watchedInFolder}
                    max={folderVideos.length}
                    color="success"
                    label={t("videos.watchedCount", { watched: watchedInFolder, total: folderVideos.length })}
                    className="flex-1"
                  />
                  <span className="text-xs text-muted-foreground tabular-nums whitespace-nowrap">
                    {t("videos.watchedCount", { watched: watchedInFolder, total: folderVideos.length })}
                  </span>
                </div>
                {/* Watch-history filter pills */}
                <div className="flex items-center gap-2" role="group" aria-label={t("videos.allVideos")}>
                  {([
                    ["all", t("videos.all")],
                    ["unwatched", t("videos.unwatched")],
                    ["watched", t("videos.watched")],
                  ] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={watchFilter === mode}
                      onClick={() => selectWatchFilter(mode)}
                      className={cn(
                        "min-h-8 px-3 py-1.5 rounded-full text-xs font-medium transition-colors",
                        watchFilter === mode
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted/60 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {renderVideoGrid()}
          </div>
        )}
        {children.length === 0 && !isCurrent && (
          <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="osler-card--default">
                <Skeleton className="aspect-video w-full rounded-lg mb-3" />
                <Skeleton className="h-4 w-3/4 mb-2" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  // The player renders as an overlay above the hub (its root is
  // `fixed inset-0 z-50`) so the hub stays mounted while watching —
  // unmounting/remounting it on every open/close replays every card
  // entrance animation (flicker).
  return (
    <>
      {/* WEBKIT-FLEX-HEIGHT FIX: flex sizing (not a `h-full` percentage chain)
          down to the NavigationStack — older WebKit collapses the percentage
          chain inside a flexed parent and the whole hub renders invisible. */}
      <Motion.div {...swipeDismissProps} className="flex-1 min-h-0 flex flex-col w-full">
        <NavigationStack
          className="flex-1 min-h-0"
          homeClassName="osler-page"
          subpageClassName="osler-page"
          rtl={rtl}
          home={homeView}
          subpage={pathNodes.map((folder, depth) => renderFolderPage(folder, depth))}
          onBack={() => setFolderUidPath((p) => p.slice(0, -1))}
        />
      </Motion.div>

      {activeVideo && (
        <VideoPlayerView
          video={activeVideo}
          playlist={playlist}
          onExit={closeVideo}
          onNext={playNext}
          onPrev={playPrev}
          onSelectFromPlaylist={(v) => openVideo(v)}
          onOpenArticle={onOpenArticle}
        />
      )}
    </>
  );
}
