"use client";

import * as React from "react";
import { ChevronRight, ListChecks, Folder, Grid3x3, Search, ArrowLeft, MoreVertical } from "lucide-react";
import { ENGINE_META, nodeUrls, collectLeafUids } from "@/lib/osler/content";
import { FolderGlyph } from "@/components/osler/folder-glyph";
import type { AnyContent, EngineType, ContentTreeNode } from "@/lib/osler/types";
import { storage } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { ContentCacheButton } from "@/components/osler/content-cache-button";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";
import { NavigationStack } from "@/components/osler/navigation-stack";
import { EmptyState, InstanceEmptyState, SkeletonCard, MetricBar } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { PackEntry, ENGINE_ICONS, countQuestions, setLastFolderUid } from "./shared";
import { routeFor } from "@/lib/osler/navigation";
import { ctxLinkAttrs } from "@/lib/osler/deep-link";
import { formatPercent } from "@/lib/number-format";
import { listD1Banks, type D1Bank } from "@/lib/osler/cloud";




































































/** Overflow affordance (critique F16): export/download used to hide behind
 *  right-click / long-press only. This button opens the same app-wide
 *  content menu at its own position by dispatching the contextmenu event
 *  that menu already listens for — one menu, two doors. */
function CardMenuButton({ title }: { title: string }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      aria-label={t("qbank.home.cardActions", { title })}
      title={t("qbank.home.cardActions", { title })}
      onClick={(e) => {
        e.stopPropagation();
        haptic("selection");
        const r = e.currentTarget.getBoundingClientRect();
        e.currentTarget.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: r.left, clientY: r.bottom,
        }));
      }}
      className="relative z-10 flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground/60 transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
    >
      <MoreVertical className="size-4" />
    </button>
  );
}

type FolderStats = { packs: number; questions: number; attempted: number; correct: number };

/** Folder card (critique F4/F5/F6/F11): the card action is the title button
 *  stretched over the card, so stats stay in the accessibility tree and the
 *  overflow button is a sibling, not a nested interactive. Footer says
 *  "Browse" — a folder browses, it does not start. */
function FolderCard({ node, stats, onOpen }: {
  node: ContentTreeNode;
  stats: FolderStats;
  onOpen: () => void;
}) {
  const { t, rtl, lang } = useI18n();
  const meta = ENGINE_META[node.type as EngineType];
  const acc = stats.attempted > 0 ? Math.round((stats.correct / stats.attempted) * 100) : 0;
  const pct = stats.questions > 0 ? Math.min(100, Math.round((stats.attempted / stats.questions) * 100)) : 0;
  return (
    <div
      data-ctx-export={node.uid}
      className="group relative flex h-full flex-col gap-2 rounded-xl border border-border bg-card p-4 text-start transition-[border-color,box-shadow,background-color] hover:border-primary/40 hover:shadow-e2 active:bg-muted/40"
    >
      {/* Header row carries only chrome (icon, count, actions). The title
          gets the full card width below it: sharing this row squeezed it
          between the icon and the 44px touch targets, truncating most
          pack names on tablet widths. */}
      <div className="flex items-center gap-2.5">
        <div
          className="flex size-10 shrink-0 items-center justify-center rounded-lg"
          style={{ backgroundColor: `color-mix(in oklch, ${meta.color} 12%, transparent)`, color: meta.color }}
        >
          <FolderGlyph name={node.icon} className="size-5" />
        </div>
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{(stats.packs === 1 ? t("qbank.home.packsCountOne") : t("qbank.home.packsCount", { n: stats.packs }))}</p>
        <div className="-me-1.5 shrink-0">
          <CardMenuButton title={node.title} />
        </div>
      </div>
      <h2 dir="auto" className="min-w-0 text-sm font-semibold leading-snug text-foreground" title={node.title}>
        <button
          type="button"
          dir="auto"
          onClick={() => { haptic("light"); onOpen(); }}
          aria-label={`${node.title} — ${(stats.packs === 1 ? t("qbank.home.packsCountOne") : t("qbank.home.packsCount", { n: stats.packs }))}, ${(stats.questions === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: stats.questions }))}`}
          className="line-clamp-2 w-full break-words text-start osler-stretched-link after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-primary/40"
        >
          {node.title}
        </button>
      </h2>
      {stats.attempted > 0 && (
        <p className="text-xs leading-normal text-muted-foreground/80">
          <span className="font-medium text-foreground">
            {formatPercent(lang, acc)} {t("qbank.tracker.accuracy").toLowerCase()}
          </span>
        </p>
      )}
      <div className="mt-auto flex min-h-7 items-center justify-between gap-3">
        {stats.attempted > 0 ? (
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="min-w-0 truncate text-muted-foreground">{t("osce.home.progress")}{" · "}{(stats.questions === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: stats.questions }))}</span>
              <span className="font-semibold tabular-nums text-primary">{formatPercent(lang, pct)}</span>
            </div>
            <MetricBar value={pct} color="primary" label={t("osce.home.progress")} />
          </div>
        ) : (
          <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
            {t("qbank.home.browse")}
            <span className="font-normal">{" · "}{(stats.questions === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: stats.questions }))}</span>
          </span>
        )}
        <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground/40 transition-colors group-hover:text-primary", rtl && "rtl-flip-x")} />
      </div>
    </div>
  );
}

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
  const { t, rtl, lang } = useI18n();
  const meta = ENGINE_META[node.type as EngineType];
  const Icon = ENGINE_ICONS[node.type as EngineType] ?? ListChecks;
  const count = content ? countQuestions(content) : node.questionCount ?? 0;
  const packProgress = storage.packProgress(node.uid);
  const isAr = (content?.meta.lang ?? node.lang) === "ar";

  const packUrls = React.useMemo(() => nodeUrls(node), [node]);

  const handleCardClick = async () => {
    haptic("light");
    if (content || await onLoadPack(node)) onOpenPack?.(node);
  };

  const pct = count > 0 ? Math.min(100, Math.max(0, Math.round((packProgress.attempted / count) * 100))) : 0;
  return (
    <div
      // The global context menu reads these: deep link for share/copy-link,
      // export uid for "Export as PDF" (see content-context-menu.tsx).
      data-ctx-export={node.uid}
      {...ctxLinkAttrs(routeFor("qbank", { uid: node.uid }), node.title)}
      // Chrome follows the UI direction; only the pack's own title and
      // description carry its language (dir="auto" below). Flipping the
      // whole card for an Arabic pack broke the grid: icon/actions swapped
      // sides, the chevron pointed back into the card, and the English
      // title truncated against the badge (QC round 5).
      className="relative text-start bg-card border border-border rounded-xl p-4 hover:border-primary/40 hover:shadow-e2 transition-[border-color,box-shadow,background-color] active:bg-muted/40 group flex h-full flex-col gap-2"
      
    >
      {/* Header row carries only chrome (icon, badges, actions). The title
          gets the full card width below it: sharing this row squeezed it
          between the icon, the language badge and two 44px touch targets,
          truncating most pack names ("Arabic Adv…") on tablet widths. */}
      <div className="flex items-center gap-2.5">
        <div
          className="size-10 rounded-lg flex items-center justify-center shrink-0"
          style={{ backgroundColor: `color-mix(in oklch, ${meta.color} 12%, transparent)`, color: meta.color }}
        >
          <Icon className="size-5" />
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {/* The engine colour tints the badge and paints the icon chip; the
              label itself stays foreground. Engine colours are fills, not
              text: Written measured 2.03:1 on its own tint, Quiz 3.65:1. */}
          <span
            className="text-2xs px-1.5 py-0.5 rounded-xs font-semibold whitespace-nowrap text-foreground"
            style={{ backgroundColor: `color-mix(in oklch, ${meta.color} 12%, transparent)` }}
          >
            {t(`engine.${node.type}` as any)}
          </span>
          {isAr && (
            <span className="text-2xs px-1.5 py-0.5 rounded-xs bg-primary/15 text-primary-bright font-semibold whitespace-nowrap">
              {t("lang.badge.ar")}
            </span>
          )}
        </div>
        <div className="relative z-10 -me-1.5 flex shrink-0 items-center">
          <ContentCacheButton packId={node.uid} urls={packUrls} />
          <CardMenuButton title={node.title} />
        </div>
      </div>

      <h2 dir="auto" lang={isAr ? "ar" : undefined} className={cn("min-w-0 font-semibold text-sm text-foreground leading-snug", isAr && "osler-ar-text")} title={node.title}>
        <button
          type="button"
          dir="auto"
          onClick={handleCardClick}
          className="line-clamp-2 w-full break-words text-start osler-stretched-link after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-primary/40"
        >
          {node.title}
        </button>
      </h2>

      {/* Description only when the pack has one. Reserving two invisible
          lines on every card left a tall band of dead space on the packs
          without one; the grid row stretches to its tallest card and the
          footer is mt-auto, so rows still align. A description that only
          exists in leaf content (not the manifest) can grow its row when
          that pack is first opened and the student returns — the same
          trade the flashcard deck cards already make. */}
      {(content?.meta.description ?? node.description) && (
        <p dir="auto" lang={isAr ? "ar" : undefined} className={cn(
          "text-xs leading-normal line-clamp-2 text-start text-muted-foreground/80",
          isAr && "osler-ar-text",
        )}>
          {content?.meta.description ?? node.description}
        </p>
      )}

      {/* Footer: completion bar or start prompt. min-h reserves the taller
          progress branch so hydrating progress post-paint never grows the
          card (storage rehydration lands after first paint). */}
      <div className="mt-auto flex items-center justify-between gap-3 min-h-7">
        {packProgress.attempted > 0 ? (
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="min-w-0 truncate text-muted-foreground">{t("osce.home.progress")}{" · "}{(count === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: count }))}</span>
              <span className="text-primary font-semibold tabular-nums">
                {formatPercent(lang, pct)}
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
          <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
            {t("qbank.home.start")}
            <span className="font-normal">{" · "}{(count === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: count }))}</span>
          </span>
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
export function findFolderChain(nodes: ContentTreeNode[], uid: string, trail: ContentTreeNode[] = []): ContentTreeNode[] | null {
  for (const node of nodes) {
    if (node.uid === uid) return [...trail, node];
    if (node.items?.length) {
      const found = findFolderChain(node.items, uid, [...trail, node]);
      if (found) return found;
    }
  }
  return null;
}

/** A question bank as a Content-tab card, shaped like the folder cards
 *  beside it. A bank has no pack to open, so the card goes straight to the
 *  Custom tab with this bank already ticked — the same integrated builder
 *  a student reaches from Custom itself, one tap closer. */
function QuestionBankCard({ bank, onOpen }: { bank: D1Bank; onOpen: () => void }) {
  const { t, rtl } = useI18n();
  const questions = bank.questions === 1
    ? t("qbank.banks.questionOne")
    : t("qbank.banks.questionMany", { n: String(bank.questions) });
  return (
    <div
      data-slot="question-bank-card"
      className={cn(
        "group relative flex h-full flex-col gap-2 rounded-xl border border-border bg-card p-4 text-start transition-[border-color,box-shadow,background-color,transform]",
        bank.available
          ? "hover:border-primary/40 hover:shadow-e2 active:bg-muted/40"
          : "opacity-60",
      )}
    >
      <div className="flex items-center gap-2.5">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <ListChecks className="size-5" />
        </div>
        <span className="text-2xs px-1.5 py-0.5 rounded-xs bg-primary/10 font-semibold whitespace-nowrap text-foreground">
          {t("qbank.banks.cardLabel")}
        </span>
      </div>
      <h2 dir="auto" className="min-w-0 text-sm font-semibold leading-snug text-foreground" title={bank.name}>
        <button
          type="button"
          dir="auto"
          disabled={!bank.available}
          onClick={() => { haptic("light"); onOpen(); }}
          aria-label={`${bank.name} — ${t("qbank.banks.cardLabel")}, ${bank.available ? questions : t("qbank.banks.unavailable")}`}
          className="line-clamp-2 w-full break-words text-start osler-stretched-link after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-primary/40 disabled:cursor-not-allowed"
        >
          {bank.name}
        </button>
      </h2>
      <p className="text-xs leading-normal text-muted-foreground/80">{t("qbank.banks.cardHint")}</p>
      <div className="mt-auto flex min-h-7 items-center justify-between gap-3">
        <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
          {bank.available ? questions : t("qbank.banks.unavailable")}
        </span>
        <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground/40 transition-colors group-hover:text-primary", rtl && "rtl-flip-x")} />
      </div>
    </div>
  );
}

export function ContentTab({
  data,
  onLoadPack,
  onOpenPack,
  onPickForCreateTest,
  selectedFolders,
  onSelectedFoldersChange,
  onOpenQuestionBank,
  footer,
}: {
  data: { items: PackEntry[]; trees: Record<string, ContentTreeNode[]> } | null;
  onLoadPack: (node: ContentTreeNode) => Promise<AnyContent | null>;
  onOpenPack?: (item: ContentTreeNode) => void;
  /** P1-2: leaf pack click hands off to Create Test instead of starting a quiz. */
  onPickForCreateTest?: (node: ContentTreeNode) => void;
  /** Open-folder chain, owned by HomeView: this tab unmounts on every tab
   *  switch, so state kept here reset the student to the root whenever
   *  they peeked at Create/Tracker and came back. */
  selectedFolders: ContentTreeNode[];
  onSelectedFoldersChange: React.Dispatch<React.SetStateAction<ContentTreeNode[]>>;
  /** Rendered last, under the grid, on the root and every folder layer
   *  (the next-action suggestion lives below the content now). */
  /** A question-bank card was tapped: open Custom with that bank ticked. */
  onOpenQuestionBank?: (bankId: string) => void;
  footer?: React.ReactNode;
}) {
  const { t, rtl, contentFilter, setContentFilter, lang } = useI18n();
  const setSelectedFolders = onSelectedFoldersChange;

  // Question banks sit in the root grid as cards. A failed list simply
  // leaves the packs as they were — the Custom tab owns the error state
  // and the retry, so the catalogue never paints a banner over good packs.
  const [banks, setBanks] = React.useState<D1Bank[]>([]);
  React.useEffect(() => {
    let cancelled = false;
    listD1Banks()
      .then((res) => { if (!cancelled) setBanks(res.banks ?? []); })
      .catch(() => { if (!cancelled) setBanks([]); });
    return () => { cancelled = true; };
  }, []);
  const bankCards = onOpenQuestionBank
    ? banks.map((bank) => (
        <QuestionBankCard key={bank.id} bank={bank} onOpen={() => onOpenQuestionBank(bank.id)} />
      ))
    : [];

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
              <SkeletonCard key={i} lines={2} className="min-h-[140px]" />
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
          {bankCards.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">{bankCards}</div>
          ) : (
            <InstanceEmptyState icon={Grid3x3} title={t("qbank.home.empty")} />
          )}
          {footer}
        </div>
      </div>
    );
  }

  // ── DECKS VIEW (root-level pack/folder grid) ──────────────────────────
  const decksView = (
    <div className="max-w-5xl mx-auto px-4 md:px-5 lg:px-6 py-4 md:py-5 lg:py-6">

      {/* Pack / folder grid, question-bank cards first */}
      {(bankCards.length > 0 || filteredRootTree.length > 0) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {bankCards}
          {filteredRootTree.map((node, idx) => {
            const isBranch = node.items.length > 0;

            if (isBranch) {
              return (
                <FolderCard
                  key={node.uid}
                  node={node}
                  stats={folderStats(node)}
                  onOpen={() => setSelectedFolders([node])}
                />
              );
            }

            // Leaf — render as a pack card (same pattern as flashcard leaf)
            return <PackCard key={node.uid} node={node} content={contentByUid.get(node.uid)} index={idx} onLoadPack={onLoadPack} onOpenPack={handleNodeClick} />;
          })}
        </div>
      )}
      {filteredRootTree.length === 0 && (
        contentFilter !== "all" ? (
          <EmptyState
            icon={Search}
            title={t("qbank.home.emptyFilteredTitle")}
            description={t("qbank.home.emptyFilteredBody")}
            actions={(
              <Button variant="outline" onClick={() => { haptic("selection"); setContentFilter("all"); }}>
                {t("qbank.home.showAllLanguages")}
              </Button>
            )}
          />
        ) : bankCards.length === 0 ? (
          <EmptyState icon={Search} title={t("qbank.home.empty")} description={t("qbank.home.emptyBody")} />
        ) : null
      )}
      {footer}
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
      <div key={folder.uid} className="max-w-5xl mx-auto px-4 md:px-5 lg:px-6 py-4 md:py-5 lg:py-6">
        {/* Header with back button */}
        <div className="mb-4">
          <button
            onClick={() => setSelectedFolders((folders) => folders.slice(0, depth))}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors mb-3"
          >
            <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
            {backLabel}
          </button>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <FolderGlyph name={folder.icon} className="size-3.5" style={{ color: meta.color }} />
            <span>{t(`engine.${nodeType}` as any)}</span>
          </div>
          <h2 className="text-2xl md:text-3xl font-bold tracking-tight mb-1">
            {folder.title}
          </h2>
          <p className="text-sm text-muted-foreground">
            {(fs.packs === 1 ? t("qbank.home.packsCountOne") : t("qbank.home.packsCount", { n: fs.packs }))} · {(fs.questions === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n: fs.questions }))}
            {fs.attempted > 0 && (
              <>
                {" · "}
                <span className="text-foreground font-medium tabular-nums">{formatPercent(lang, acc)}</span>{" "}
                {t("dash.accuracy")}
              </>
            )}
          </p>
        </div>

        {/* Child items grid */}
        {childTree.length === 0 ? (
          <InstanceEmptyState icon={Folder} title={t("qbank.home.empty")} />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {childTree.map((child, idx) => {
              const isBranch = child.items.length > 0;

              if (isBranch) {
                return (
                  <FolderCard
                    key={child.uid}
                    node={child}
                    stats={folderStats(child)}
                    onOpen={() => setSelectedFolders((folders) => [...folders, child])}
                  />
                );
              }

              // Leaf child — pack card
              const childContent = contentByUid.get(child.uid);
              return <PackCard key={child.uid} node={child} content={childContent} index={idx} onLoadPack={onLoadPack} onOpenPack={handleNodeClick} />;
            })}
          </div>
        )}
        {footer}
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
