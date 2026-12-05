"use client";

import * as React from "react";
import { ChevronRight, ListChecks, Folder, Grid3x3, Search, ArrowLeft, History } from "lucide-react";
import { ENGINE_META, nodeUrls, collectLeafUids } from "@/lib/osler/content";
import type { AnyContent, EngineType, ContentTreeNode } from "@/lib/osler/types";
import { storage, sessions } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { ContentCacheButton } from "@/components/osler/content-cache-button";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";
import { NavigationStack } from "@/components/osler/navigation-stack";
import { EmptyState, ComingSoonState, SkeletonCard, MetricBar } from "@/components/osler/ui-primitives";
import { PackEntry, ENGINE_ICONS, countQuestions, setLastFolderUid } from "./shared";
import { useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { Button } from "@/components/ui/button";
import { ctxLinkAttrs } from "@/lib/osler/deep-link";




































































export const PackCard = React.memo(function PackCard({
  node,
  content,
  index,
  onLoadPack,
  onOpenPack,
}: {
  node: ContentTreeNode;
  content: AnyContent | null | undefined;
  index: number;
  onLoadPack: (node: ContentTreeNode) => Promise<AnyContent | null>;
  onOpenPack?: (item: ContentTreeNode) => void;
}) {
  const { t, rtl } = useI18n();
  const { navigate } = useOslerRouter();
  const meta = ENGINE_META[node.type as EngineType];
  const Icon = ENGINE_ICONS[node.type as EngineType] ?? ListChecks;
  const count = content ? countQuestions(content) : node.questionCount ?? 0;
  const packProgress = storage.packProgress(node.uid);
  // A finished session for this pack can be replayed read-only from here.
  // Use the same ?review= deep link the Tracker and Session History use so
  // answer remapping, image paths and displaced-session archiving all stay
  // in one code path.
  const reviewSession = React.useMemo(
    () => sessions.list().find((s) => s.packUid === node.uid && s.completedAt) ?? null,
    [node.uid],
  );
  const isAr = (content?.meta.lang ?? node.lang) === "ar";

  const packUrls = React.useMemo(() => nodeUrls(node), [node]);

  const handleCardClick = async () => {
    haptic("light");
    if (content || await onLoadPack(node)) onOpenPack?.(node);
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handleCardClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleCardClick();
        }
      }}
      // The global context menu reads these: deep link for share/copy-link,
      // export uid for "Export as PDF" (see content-context-menu.tsx).
      data-ctx-export={node.uid}
      {...ctxLinkAttrs(routeFor("qbank", { uid: node.uid }), node.title)}
      className={cn(
        "text-start bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 transition-[border-color,box-shadow,background-color,transform] active:scale-[0.98] group flex flex-col gap-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        isAr && "osler-content-ar",
      )}
      dir={isAr ? "rtl" : undefined}
      lang={isAr ? "ar" : undefined}
      
    >
      {/* Top row: icon + title + cache button */}
      <div className="flex items-center gap-3.5">
        <div
          className="size-12 rounded-xl flex items-center justify-center shrink-0"
          style={{ backgroundColor: `color-mix(in oklch, ${meta.color} 12%, transparent)`, color: meta.color }}
        >
          <Icon className="size-6" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold text-sm truncate text-foreground leading-snug">{node.title}</h3>
            {isAr && (
              <span className="text-[11px] px-1.5 py-0.5 rounded bg-primary/15 text-primary font-semibold shrink-0">
                {t("lang.badge.ar")}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">{t("qbank.home.questions", { n: count })}</p>
        </div>
        <ContentCacheButton packId={node.uid} urls={packUrls} />
      </div>

      {/* Description — always reserve two lines so late leaf-content
          hydration never grows the card and shifts the grid (CLS). */}
      <p className={cn(
        "text-xs leading-relaxed line-clamp-2 min-h-8",
        (content?.meta.description ?? node.description)
          ? "text-muted-foreground/80"
          : "invisible",
      )} aria-hidden={!(content?.meta.description ?? node.description)}>
        {(content?.meta.description ?? node.description) ?? " "}
      </p>

      {/* Footer: completion bar or start prompt. min-h reserves the taller
          progress branch so hydrating progress post-paint never grows the
          card (storage rehydration lands after first paint). */}
      <div className="flex items-center justify-between gap-3 min-h-7">
        {packProgress.attempted > 0 ? (
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="text-muted-foreground">{t("osce.home.progress")}</span>
              <span className="text-primary font-semibold tabular-nums">
                {Math.round((packProgress.attempted / count) * 100)}%
              </span>
            </div>
            <MetricBar
              value={packProgress.attempted}
              max={count}
              color="primary"
              label={t("osce.home.progress")}
            />
          </div>
        ) : (
          <span className="text-xs text-muted-foreground/50">{t("qbank.home.start")}</span>
        )}
        {reviewSession && (
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            className="shrink-0"
            aria-label={t("qbank.review.title")}
            title={t("qbank.review.title")}
            onClick={(e) => {
              e.stopPropagation();
              haptic("selection");
              navigate("qbank", { review: reviewSession.id });
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <History className="size-4" />
          </Button>
        )}
        <ChevronRight className={cn("size-4 text-muted-foreground/40 group-hover:text-primary transition-colors shrink-0", rtl && "rtl-flip-x")} />
      </div>
    </div>
  );
});

/**
 * Walk the tree and return the ancestor chain (root → target) for a node uid.
 * Returns null when no node matches.
 */
function findFolderChain(nodes: ContentTreeNode[], uid: string, trail: ContentTreeNode[] = []): ContentTreeNode[] | null {
  for (const node of nodes) {
    if (node.uid === uid) return [...trail, node];
    if (node.items?.length) {
      const found = findFolderChain(node.items, uid, [...trail, node]);
      if (found) return found;
    }
  }
  return null;
}

export function ContentTab({
  data,
  onLoadPack,
  onOpenPack,
  onPickForCreateTest,
  folderUid,
}: {
  data: { items: PackEntry[]; trees: Record<string, ContentTreeNode[]> } | null;
  onLoadPack: (node: ContentTreeNode) => Promise<AnyContent | null>;
  onOpenPack?: (item: ContentTreeNode) => void;
  /** P1-2: leaf pack click hands off to Create Test instead of starting a quiz. */
  onPickForCreateTest?: (node: ContentTreeNode) => void;
  /** Deep-link target (?folder=<uid>) — opens the subfolder view at this node. */
  folderUid?: string | null;
}) {
  const { t, rtl, contentFilter } = useI18n();
  const [selectedFolders, setSelectedFolders] = React.useState<ContentTreeNode[]>([]);

  // Build a uid → content map for O(1) lookup when computing per-folder stats.
  const contentByUid = React.useMemo(() => {
    const map = new Map<string, AnyContent>();
    if (!data) return map;
    for (const { node, content } of data.items) {
      if (content) map.set(node.uid, content);
    }
    return map;
  }, [data]);

  // The qbank tree — all packs share one folder, types are in the JSON.
  // All qbank engine types (quiz/bank/written) share the same tree.
  const qbankTree = React.useMemo(() => {
    if (!data) return [] as ContentTreeNode[];
    // Try quiz first, then bank, then written — they all share the same tree.
    return data.trees.quiz ?? data.trees.bank ?? data.trees.written ?? [];
  }, [data]);

  // Deep link: resolve the folder uid into its ancestor chain once the tree
  // is available. A leaf-pack uid opens its parent folder instead.
  React.useEffect(() => {
    if (!folderUid || qbankTree.length === 0) return;
    if (selectedFolders[selectedFolders.length - 1]?.uid === folderUid) return;
    const chain = findFolderChain(qbankTree, folderUid);
    if (!chain) return;
    const last = chain[chain.length - 1];
    setSelectedFolders(last.items?.length ? chain : chain.slice(0, -1));
  }, [folderUid, qbankTree]);

  // Persist the innermost folder so exiting a session can land back here.
  React.useEffect(() => {
    setLastFolderUid(selectedFolders[selectedFolders.length - 1]?.uid ?? null);
  }, [selectedFolders]);

  // Branch folders rarely carry a `lang` and would default to English,
  // hiding every Arabic pack nested inside them. Keep a branch only when a
  // descendant leaf matches; apply the filter to packs at every depth.
  const matchesLanguage = React.useCallback(
    (node: ContentTreeNode): boolean => {
      if (contentFilter === "all") return true;
      if (node.items?.length) return node.items.some(matchesLanguage);
      const lang = node.lang ?? contentByUid.get(node.uid)?.meta.lang ?? "en";
      return lang === contentFilter;
    },
    [contentFilter, contentByUid],
  );

  const filteredRootTree = React.useMemo(
    () => qbankTree.filter(matchesLanguage),
    [qbankTree, matchesLanguage],
  );

  /**
   * Per-folder stat rollup - aggregates all leaf packs under a node.
   * Question counts come straight from the manifest (`node.questionCount` is
   * rolled up by the generator), so no pack JSON needs to load for the hub
   * stat bars - keeps the deck grid cheap even for large trees.
   */
  const folderStats = React.useCallback(
    (node: ContentTreeNode): { packs: number; questions: number; attempted: number; correct: number } => {
      const uids = collectLeafUids(node);
      // One cache pass for the whole subtree, not one per leaf: packProgress
      // walks every hydrated store, so a folder of 20 packs meant 20 full walks
      // — and this runs once per row of the root grid and once per level of the
      // folder nav, on every render.
      const progress = storage.packProgressForUids(uids);
      let attempted = 0;
      let correct = 0;
      for (const p of progress.values()) {
        attempted += p.attempted;
        correct += p.correct;
      }
      return { packs: uids.length, questions: node.questionCount ?? 0, attempted, correct };
    },
    [collectLeafUids],
  );

  const handleNodeClick = React.useCallback(
    (node: ContentTreeNode) => {
      if (node.items.length > 0) {
        setSelectedFolders((folders) => [...folders, node]);
      } else if (node.type === "quiz" || node.type === "bank" || node.type === "written") {
        // Quiz, bank, and written packs open their launch experience first.
        // Banks and written packs can still hand off to the advanced Create
        // tab from that dialog.
        onOpenPack?.(node);
      } else if (onPickForCreateTest) {
        onPickForCreateTest(node);
      } else {
        onOpenPack?.(node);
      }
    },
    [filteredRootTree, onPickForCreateTest, onOpenPack],
  );

  if (!data) {
    // Skeleton mirrors the decks grid below exactly — same grid, no
    // header/stat rows (the hub header lives in home-view and the decks
    // view has no stats). A generic HubSkeleton here used to paint a
    // header + stat row that vanished on load, shifting the whole grid.
    // It must sit in the `.osler-page` scroll frame like every other tab:
    // as a bare `mx-auto` div it becomes a flex item of the tab column,
    // and auto margins override align-stretch — so it shrink-wrapped to
    // the skeletons' intrinsic width and painted as a squished strip.
    return (
      <div className="osler-page flex-1 min-h-0">
        <div className="osler-page__inner">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <SkeletonCard key={i} lines={2} />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (data.items.length === 0) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <ComingSoonState icon={Grid3x3} />
        </div>
      </div>
    );
  }

  // ── DECKS VIEW (root-level pack/folder grid) ──────────────────────────
  const decksView = (
    <div className="max-w-5xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">

      {/* Pack / folder grid */}
      {filteredRootTree.length === 0 ? (
        <EmptyState icon={Search} title={t("qbank.home.empty")} description={t("qbank.home.search")} />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {filteredRootTree.map((node, idx) => {
            const isBranch = node.items.length > 0;
            const nodeType = node.type as EngineType;
            const meta = ENGINE_META[nodeType];
            const Icon = ENGINE_ICONS[nodeType] ?? ListChecks;

            if (isBranch) {
              const fs = folderStats(node);
              const acc = fs.attempted > 0 ? Math.round((fs.correct / fs.attempted) * 100) : 0;
              const pct = fs.questions > 0 ? Math.min(100, Math.round((fs.attempted / fs.questions) * 100)) : 0;
              return (
                <button
                  type="button"
                  aria-label={node.title}
                  key={node.uid}
                  onClick={() => setSelectedFolders([node])}
                  // Folders export too — the dialog collects every leaf
                  // pack under the target.
                  data-ctx-export={node.uid}
                    className="text-start bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 transition-[border-color,box-shadow,background-color,transform] group flex flex-col gap-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 w-full"
                    
                >
                  {/* Top row: folder icon + title + pack count.
                      Folders use a Folder icon (not the engine icon) so
                      they read as containers, not tests. The icon chip
                      uses the engine color tint so the folder still reads
                      as part of its category. */}
                  <div className="flex items-center gap-3.5">
                    <div
                      className="size-12 rounded-xl flex items-center justify-center shrink-0"
                      style={{ backgroundColor: `color-mix(in oklch, ${meta.color} 12%, transparent)`, color: meta.color }}
                    >
                      <Folder className="size-6" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <h3 className="font-semibold text-sm truncate text-foreground leading-snug">{node.title}</h3>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {t("qbank.home.packs", { n: fs.packs })}
                      </p>
                    </div>
                  </div>

                  {/* Summary — how many questions / files the folder contains.
                      Uses line-clamp-2 to match PackCard's description height
                      so both card types are the same height in the grid. */}
                  <p className="text-xs text-muted-foreground/80 line-clamp-2 leading-relaxed">
                    {t("qbank.home.questions", { n: fs.questions })}
                    {fs.attempted > 0 && (
                      <span className="text-success font-medium">
                        {" · "}{acc}% {t("qbank.tracker.accuracy").toLowerCase()}
                      </span>
                    )}
                  </p>

                  {/* Footer: progress bar when started, or "Start" prompt.
                      Matches PackCard's footer exactly, including its
                      reserved min-h so progress hydration never shifts it. */}
                  <div className="flex items-center justify-between gap-3 min-h-7">
                    {fs.attempted > 0 ? (
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between text-xs mb-1">
                          <span className="text-muted-foreground">{t("osce.home.progress")}</span>
                          <span className="text-primary font-semibold tabular-nums">{pct}%</span>
                        </div>
                        <MetricBar value={pct} color="primary" label={t("osce.home.progress")} />
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground/50">{t("qbank.home.start")}</span>
                    )}
                    <ChevronRight className={cn("size-4 text-muted-foreground/40 group-hover:text-primary transition-colors shrink-0", rtl && "rtl-flip-x")} />
                  </div>
                </button>
              );
            }

            // Leaf — render as a pack card (same pattern as flashcard leaf)
            return <PackCard key={node.uid} node={node} content={contentByUid.get(node.uid)} index={idx} onLoadPack={onLoadPack} onOpenPack={handleNodeClick} />;
          })}
        </div>
      )}
    </div>
  );

  // ── SUBFOLDER PAGES (one NavigationStack layer per folder depth) ──
  // Each selected folder renders its own keyed layer (key = folder uid), so
  // drilling deeper pushes a new slide-in layer and swiping back pops exactly
  // one level, revealing the parent folder underneath — iOS Settings style.
  // (A single re-rendered slot would hot-swap content with no push animation
  // and reveal the home grid mid-drag instead of the parent.)
  const renderFolderPage = (folder: ContentTreeNode, depth: number) => {
    const nodeType = folder.type as EngineType;
    const meta = ENGINE_META[nodeType];
    const fs = folderStats(folder);
    const acc = fs.attempted > 0 ? Math.round((fs.correct / fs.attempted) * 100) : 0;

    // Local search removed — the unified global search bar at the top
    // handles all content discovery. Just render the folder's children
    // directly; the grid below handles empty state.
    const childTree = folder.items.filter((child) => {
      const qbankTypes = new Set(["quiz", "bank", "written"]);
      return qbankTypes.has(child.type) && matchesLanguage(child);
    });
    const backLabel =
      depth > 0 ? selectedFolders[depth - 1]?.title ?? t("qbank.home.allPacks") : t("qbank.home.allPacks");

    return (
      <div key={folder.uid} className="max-w-5xl mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
        {/* Header with back button */}
        <div className="mb-6">
          <button
            onClick={() => setSelectedFolders((folders) => folders.slice(0, depth))}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors mb-3"
          >
            <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
            {backLabel}
          </button>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <Folder className="size-3.5" style={{ color: meta.color }} />
            <span style={{ color: meta.color }}>{t(`engine.${nodeType}` as any)}</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight mb-1">
            {folder.title}
          </h1>
          <p className="text-sm text-muted-foreground">
            {fs.packs} {t("dash.packsStarted").toLowerCase()} · {t("qbank.home.questions", { n: fs.questions })}
            {fs.attempted > 0 && (
              <>
                {" · "}
                <span className="text-success font-medium tabular-nums">{acc}%</span>{" "}
                {t("dash.accuracy")}
              </>
            )}
          </p>
        </div>

        {/* Child items grid */}
        {childTree.length === 0 ? (
          <ComingSoonState icon={Folder} />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {childTree.map((child, idx) => {
              const isBranch = child.items.length > 0;
              const childType = child.type as EngineType;
              const childMeta = ENGINE_META[childType];
              const ChildIcon = ENGINE_ICONS[childType] ?? ListChecks;

              if (isBranch) {
                const cfs = folderStats(child);
                const cacc = cfs.attempted > 0 ? Math.round((cfs.correct / cfs.attempted) * 100) : 0;
                const cpct = cfs.questions > 0 ? Math.min(100, Math.round((cfs.attempted / cfs.questions) * 100)) : 0;
                return (
                  <button
                    type="button"
                    aria-label={child.title}
                    key={child.uid}
                    onClick={() => setSelectedFolders((folders) => [...folders, child])}
                    data-ctx-export={child.uid}
                    className="text-start bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 transition-[border-color,box-shadow,background-color,transform] group flex flex-col gap-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 w-full"
                    
                  >
                    <div className="flex items-center gap-3.5">
                      <div
                        className="size-12 rounded-xl flex items-center justify-center shrink-0"
                        style={{ backgroundColor: `color-mix(in oklch, ${childMeta.color} 12%, transparent)`, color: childMeta.color }}
                      >
                        <Folder className="size-6" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h3 className="font-semibold text-sm truncate text-foreground leading-snug">{child.title}</h3>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {t("qbank.home.packs", { n: cfs.packs })}
                        </p>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground/80 line-clamp-2 leading-relaxed">
                      {t("qbank.home.questions", { n: cfs.questions })}
                      {cfs.attempted > 0 && (
                        <span className="text-success font-medium">
                          {" · "}{cacc}% {t("qbank.tracker.accuracy").toLowerCase()}
                        </span>
                      )}
                    </p>
                    <div className="flex items-center justify-between gap-3 min-h-7">
                      {cfs.attempted > 0 ? (
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between text-xs mb-1">
                            <span className="text-muted-foreground">{t("osce.home.progress")}</span>
                            <span className="text-primary font-semibold tabular-nums">{cpct}%</span>
                          </div>
                          <MetricBar value={cpct} color="primary" label={t("osce.home.progress")} />
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground/50">{t("qbank.home.start")}</span>
                      )}
                      <ChevronRight className={cn("size-4 text-muted-foreground/40 group-hover:text-primary transition-colors shrink-0", rtl && "rtl-flip-x")} />
                    </div>
                  </button>
                );
              }

              // Leaf child — pack card
              const childContent = contentByUid.get(child.uid);
              return <PackCard key={child.uid} node={child} content={childContent} index={idx} onLoadPack={onLoadPack} onOpenPack={handleNodeClick} />;
            })}
          </div>
        )}
      </div>
    );
  };

  // NavigationStack: home (decks grid) is always rendered underneath.
  // One pushed layer per folder depth — drilling slides a new layer in,
  // swiping back pops exactly one level.
  return (
    // WEBKIT-FLEX-HEIGHT FIX: flex sizing instead of `h-full` — see the
    // matching fixes in the other NavigationStack surfaces.
    <NavigationStack
      className="flex-1 min-h-0"
      homeClassName="osler-page"
      subpageClassName="osler-page"
      rtl={rtl}
      home={decksView}
      subpage={selectedFolders.map((folder, depth) => renderFolderPage(folder, depth))}
      onBack={() => setSelectedFolders((folders) => folders.slice(0, -1))}
    />
  );
}
