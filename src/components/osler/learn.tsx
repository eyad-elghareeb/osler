"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  BookOpen,
  FileText,
  Layers,
  Stethoscope,
  PlayCircle,
  ArrowRight,
  SquareKanban,
  NotebookPen,
  Blocks,
  Calculator,
  type LucideIcon,
} from "lucide-react";
import { useI18n } from "./i18n-provider";
import type { OslerView } from "./app-shell";
import { cn } from "@/lib/utils";
import { flattenTree, getEngineMeta, isFolderNotPublished, loadCategoryTree, loadCategoryTreeByFolder, getCachedCategoryTree, getCategoryTreeFallback, getManifestFallbackByFolder } from "@/lib/osler/content";
import type { ContentTreeNode } from "@/lib/osler/types";
import { storage } from "@/lib/osler/storage";
import { notes as notesStore } from "@/lib/osler/storage";
import { fadeUp, staggerContainer, MOTION_TRANSITION } from "@/lib/osler/motion";
import { isEngineEnabled } from "@/lib/osler/config";
import { isPdfPath } from "@/lib/osler/pdf-file";
import { pdfShelfTree } from "@/lib/osler/pdfs";
import { PageHeader, StaleTreeBanner } from "./ui-primitives";

/**
 * Learn — a single hub that groups the four "study" modules that used to live
 * as top-level tabs: Library, Flashcards, OSCE, Videos. The hub renders a
 * simple responsive grid; tapping a card forwards the user to the existing
 * studio component for that module.
 *
 * The four sub-views (library / flashcards / osce / videos) are still first-
 * class `OslerView` values — they just no longer appear in the nav bars. The
 * Learn tab stays highlighted while the user is inside any of them (see
 * `LEARN_SUBVIEWS` in app-shell.tsx and mobile-tab-bar.tsx).
 *
 * Engine plugins: modules whose engine is disabled in `osler.config.json`
 * are filtered out of the grid at render time.
 */

import { useOslerRouter } from "@/lib/osler/navigation";
import { localizedText, usePluginSurfaces } from "@plugins/_host/surfaces";
import { CALCULATOR_PLUGIN_ID } from "@plugins/calculator/src/widget-events";
import { UPSILON_PLUGIN_ID } from "@plugins/upsilon/src/upsilon";
import { haptic } from "@/lib/osler/native";

interface LearnProps {
  /** Navigate to a sub-view (library / flashcards / osce / videos). */
  onNavigate?: (v: OslerView) => void;
}

interface ModuleCardDef {
  id: Extract<OslerView, "library" | "pdfs" | "flashcards" | "osce" | "videos">;
  /** Engine plugin id used to check enabled state and pull override metadata. */
  engine: "library" | "flashcard" | "osce" | "video";
  icon: LucideIcon;
  titleKey: string;
  descKey: string;
}

const ALL_MODULES: ModuleCardDef[] = [
  {
    id: "library",
    engine: "library",
    icon: BookOpen,
    titleKey: "learn.library.title",
    descKey: "learn.library.desc",
  },
  {
    // PDFs are library CONTENT (same engine, same manifest) shown in their own
    // section — see `@/lib/osler/pdfs`. Disabling the library engine hides
    // both cards, because there would be nothing behind either of them.
    id: "pdfs",
    engine: "library",
    icon: FileText,
    titleKey: "learn.pdfs.title",
    descKey: "learn.pdfs.desc",
  },
  {
    id: "flashcards",
    engine: "flashcard",
    icon: Layers,
    titleKey: "learn.flashcards.title",
    descKey: "learn.flashcards.desc",
  },
  {
    id: "osce",
    engine: "osce",
    icon: Stethoscope,
    titleKey: "learn.osce.title",
    descKey: "learn.osce.desc",
  },
  {
    id: "videos",
    engine: "video",
    icon: PlayCircle,
    titleKey: "learn.videos.title",
    descKey: "learn.videos.desc",
  },
];

export function Learn({ onNavigate: propOnNavigate }: LearnProps = {}) {
  const { t, rtl, lang } = useI18n();
  const pluginSurfaces = usePluginSurfaces();
  const { navigate } = useOslerRouter();

  const onNavigate = propOnNavigate || navigate;

  // Live note count for the Notes card (local notes, tombstones excluded).
  const [noteCount, setNoteCount] = React.useState<number | null>(null);
  React.useEffect(() => {
    const refresh = () =>
      notesStore
        .list()
        .then((all) => setNoteCount(all.filter((n) => !n.deletedAt).length))
        .catch(() => {});
    refresh();
    return notesStore.subscribe(refresh);
  }, []);

  // Filter out modules whose engine plugin is disabled in osler.config.
  // Recomputed on every render (the list is five entries) so a toggle that
  // arrives with the live config applies without a remount — the previous
  // `useMemo(..., [])` latched the first render's defaults forever.
  const modules = ALL_MODULES.filter((m) => isEngineEnabled(m.engine));

  // Manifest counts and titles arrive without downloading every pack body.
  // PDFs are counted per FILE (a library leaf holds articles and PDFs side by
  // side), not per pack — the shelf's unit is the document. Counted off the
  // same union the shelf renders (`pdfShelfTree`), so the card can never say a
  // different number from the shelf it opens. On an instance where the move
  // has not run, the PDFs are still under `library/` and are counted from
  // there.
  const sumPdfs = (nodes: ContentTreeNode[] | null) =>
    nodes
      ? flattenTree(nodes).reduce(
          (total, node) => total + (node.files ?? []).filter((file) => isPdfPath(file)).length,
          0,
        )
      : null;

  const [counts, setCounts] = React.useState<Record<string, number | null>>(() => {
    const sumCounts = (nodes: ContentTreeNode[] | null) =>
      nodes ? flattenTree(nodes).reduce((total, node) => total + (node.itemCount ?? node.questionCount ?? node.files?.length ?? 0), 0) : null;
    return {
      library: sumCounts(getCachedCategoryTree("library")),
      pdfs: null,
      flashcards: sumCounts(getCachedCategoryTree("flashcard")),
      osce: sumCounts(getCachedCategoryTree("osce")),
      videos: sumCounts(getCachedCategoryTree("video")),
    };
  });

  // One category failing used to blank every count on this page, because the
  // five loads were one Promise.all. Each is settled on its own now: a folder
  // that is not published shows "—" for its own card, and a folder that really
  // failed adds the one line at the top instead of hiding behind a dash.
  const [sectionsFailed, setSectionsFailed] = React.useState(false);
  // The counts below came from the device's local manifests because
  // refreshing them from the server failed — named, never passed as fresh.
  const [staleCounts, setStaleCounts] = React.useState(false);
  const [retryingCounts, setRetryingCounts] = React.useState(false);
  const countsRef = React.useRef(counts);
  React.useEffect(() => {
    countsRef.current = counts;
  }, [counts]);

  const loadCounts = React.useCallback((forceRefresh = false) => {
    if (forceRefresh) setRetryingCounts(true);
    Promise.allSettled([
      loadCategoryTree("library", { force: forceRefresh }),
      loadCategoryTree("flashcard", { force: forceRefresh }),
      loadCategoryTree("osce", { force: forceRefresh }),
      loadCategoryTree("video", { force: forceRefresh }),
      loadCategoryTreeByFolder("pdf", { force: forceRefresh }),
    ])
      .then((settled) => {
        const [libraryTree, flashcardTree, osceTree, videoTree, pdfTree] = settled.map((entry) =>
          entry.status === "fulfilled" ? entry.value : null,
        );
        const anyFailed = settled.some(
          (entry) => entry.status === "rejected" && !isFolderNotPublished(entry.reason),
        );
        setSectionsFailed(anyFailed);
        // Resolved is not the same as fresh: a folder may have been served
        // from the bundled manifest after the remote one failed. A forced
        // retry that fails over counts already on screen is stale too.
        setStaleCounts(
          (["library", "flashcard", "osce", "video"] as const).some(
            (type) => getCategoryTreeFallback(type) !== null,
          ) ||
            getManifestFallbackByFolder("pdf") !== null ||
            (forceRefresh && anyFailed && Object.values(countsRef.current).some((n) => n !== null)),
        );
        const sumCounts = (nodes: ContentTreeNode[] | null) =>
          nodes
            ? flattenTree(nodes).reduce(
                (total, node) => total + (node.itemCount ?? node.questionCount ?? node.files?.length ?? 0),
                0,
              )
            : null;

        setCounts({
          library: sumCounts(libraryTree),
          pdfs: pdfTree && libraryTree ? sumPdfs(pdfShelfTree(pdfTree, libraryTree)) : null,
          flashcards: sumCounts(flashcardTree),
          osce: sumCounts(osceTree),
          videos: sumCounts(videoTree),
        });
      })
      .catch(() => {})
      .finally(() => setRetryingCounts(false));
  }, []);

  React.useEffect(() => {
    loadCounts();
    const handler = () => loadCounts();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadCounts]);

  // Surface a "Continue" hint on the module the user touched most recently.
  const [recentModule, setRecentModule] = React.useState<
    ModuleCardDef["id"] | null
  >(null);

  React.useEffect(() => {
    const applyNode = (node: ContentTreeNode | undefined) => {
      if (!node) return;
      const eng = node.type;
      if (eng === "flashcard") setRecentModule("flashcards");
      else if (eng === "osce") setRecentModule("osce");
      else if (eng === "library") setRecentModule("library");
      else if (eng === "video") setRecentModule("videos");
    };
    const pickRecent = () => {
      const all = storage.allProgress();
      if (all.length === 0) return;
      // Pick the most-recent pack's engine and map to a module id.
      const sorted = [...all].sort(
        (a, b) => (b.lastAttempt ?? 0) - (a.lastAttempt ?? 0),
      );
      const latestUid = sorted[0]?.uid;
      if (!latestUid) return;
      // Fast path: resolve from the synchronously cached trees so warm
      // revisits paint the "Continue" badge on first paint instead of
      // popping it (and shifting the card title) after the async manifest
      // round-trip lands.
      const cached = (["library", "flashcard", "osce", "video"] as const).map((t) =>
        getCachedCategoryTree(t),
      );
      if (!cached.some((t) => t === null)) {
        applyNode(
          cached.flatMap((t) => flattenTree(t!)).find((item) => item.uid === latestUid),
        );
        return;
      }
      Promise.all([
        loadCategoryTree("library"),
        loadCategoryTree("flashcard"),
        loadCategoryTree("osce"),
        loadCategoryTree("video"),
      ])
        .then((trees) => {
          applyNode(trees.flatMap(flattenTree).find((item) => item.uid === latestUid));
        })
        .catch(() => {});
    };
    pickRecent();
    const unsubHydrated = storage.onHydrated(pickRecent);
    return () => unsubHydrated();
  }, []);

  return (
    // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0`, not the `h-full` that
    // `.osler-page` carries — this root is a direct child of the
    // `overflow: visible` `.osler-vt-content`, so a percentage height is
    // INDEFINITE for CSS Flexbox 9.9.4 and collapses to 0 on Safari <= 17.x.
    // `flex-basis: 0%` beats `height: 100%` for a flex item, so `h-full` is inert.
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner">
        {/* Header */}
        <Motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={MOTION_TRANSITION.slow}
        >
          <PageHeader
            title={t("learn.title")}
            subtitle={t("learn.subtitle")}
          />
        </Motion.div>

        {staleCounts ? (
          <StaleTreeBanner
            testId="learn-stale-banner"
            className="mb-4"
            retrying={retryingCounts}
            onRetry={() => loadCounts(true)}
          />
        ) : null}

        {sectionsFailed ? (
          <p role="status" className="text-xs text-warning">
            {t("content.sectionsFailed")}
          </p>
        ) : null}

        {/* Dynamic grid: as many equal tracks as fit (1 on phones, 2 on
            small tablets, 3 on desktop). auto-fill, not auto-fit, so the
            track size never depends on how many cards there are — a lone
            last card (Notes today, a plugin page tomorrow) keeps the same
            size as every other card instead of stretching full width. */}
        <Motion.div
          variants={staggerContainer}
          initial="hidden"
          animate="visible"
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))] gap-4"
        >
          {modules.map((m) => (
            <ModuleCard
              key={m.id}
              def={m}
              count={counts[m.id]}
              isRecent={recentModule === m.id}
              onOpen={() => onNavigate(m.id)}
              rtl={rtl}
              t={t}
            />
          ))}
          {pluginSurfaces.navigationPages.map((page) => {
            // Official plugins with a host surface get their own icon;
            // declarative community pages keep the generic Blocks.
            const PageIcon = page.pluginId === CALCULATOR_PLUGIN_ID || page.pluginId === UPSILON_PLUGIN_ID ? Calculator : Blocks;
            return (
              <Motion.button
                key={`${page.pluginId}:${page.pageId}`}
                type="button"
                variants={fadeUp}
                whileHover={{ y: -2 }}
                whileTap={{ scale: 0.99 }}
                onClick={() => {
                  haptic("selection");
                  navigate("plugin-page", { plugin: page.pluginId, pluginPage: page.pageId });
                }}
                className="group relative flex h-full flex-col text-start osler-card--default osler-motion-card overflow-hidden hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <div className="flex flex-1 items-start gap-4">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <PageIcon className="size-6" />
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col self-stretch">
                    <h2 className="mb-1 text-base font-semibold md:text-lg">
                      {localizedText(page.label, lang)}
                    </h2>
                    <p className="mb-3 line-clamp-2 text-xs text-muted-foreground">
                      {localizedText(page.description, lang) || localizedText(page.pluginName, lang)}
                    </p>
                    <span className="mt-auto inline-flex items-center gap-1 self-start text-xs font-medium text-primary-bright">
                      {t("learn.open")}
                      <ArrowRight className={cn("size-3.5", rtl && "rtl-flip-x")} />
                    </span>
                  </div>
                </div>
              </Motion.button>
            );
          })}
          {(pluginSurfaces.enabledPluginIds === null || pluginSurfaces.enabledPluginIds.includes("osler.study-tracker")) && <TrackerCard onOpen={() => onNavigate("study-tracker")} />}
          <NotesCard onOpen={() => onNavigate("notes")} count={noteCount} />
        </Motion.div>
      </div>
    </div>
  );
}

function ModuleCard({
  def,
  count,
  isRecent,
  onOpen,
  rtl,
  t,
}: {
  def: ModuleCardDef;
  count: number | null;
  isRecent: boolean;
  onOpen: () => void;
  rtl: boolean;
  t: (k: any, p?: any) => string;
}) {
  const Icon = def.icon;
  const meta = getEngineMeta(def.engine);
  return (
    <Motion.button
      type="button"
      onClick={onOpen}
      variants={fadeUp}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.99 }}
      className="group relative flex h-full flex-col text-start osler-card--default osler-motion-card overflow-hidden hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <div className="flex flex-1 items-start gap-4">
        {/* Icon chip — themed via ENGINE_META so custom palettes and the
            selected theme's tokens flow through (no hardcoded oklch). */}
        <div
          className="w-12 h-12 rounded-lg flex items-center justify-center shrink-0"
          style={{
            backgroundColor: `color-mix(in oklch, ${meta.color} 15%, transparent)`,
            color: meta.color,
          }}
        >
          <Icon className="size-6" />
        </div>

        {/* Title + description + meta */}
        <div className="flex min-w-0 flex-1 flex-col self-stretch">
          <div className="flex items-center gap-2 mb-1">
            <h2 className="text-base md:text-lg font-semibold">
              {t(def.titleKey)}
            </h2>
            {isRecent && (
              <span className="text-2xs uppercase tracking-wider px-1.5 py-0.5 rounded-full bg-primary/10 text-primary-bright border border-primary/30">
                {t("learn.continue")}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground mb-3 line-clamp-2">
            {t(def.descKey)}
          </p>

          <div className="mt-auto flex items-center justify-between gap-2">
            <span className="text-2xs text-muted-foreground tabular-nums">
              {count === null ? "—" : count === 1 ? t(`learn.count.${def.id}One`) : t(`learn.count.${def.id}`, { n: count })}
            </span>
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary-bright transition-transform group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5">
              {t("learn.open")}
              <ArrowRight
                className={cn("size-3.5", rtl && "rtl-flip-x")}
              />
            </span>
          </div>
        </div>
      </div>
    </Motion.button>
  );
}

/** Study tracker — the always-on planning card (not engine-gated: content
 *  is the user's own boards, not the instance's). */
function TrackerCard({ onOpen }: { onOpen: () => void }) {
  const { t, rtl } = useI18n();
  return (
    <Motion.button
      type="button"
      onClick={onOpen}
      variants={fadeUp}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.99 }}
      className="group relative flex h-full flex-col text-start osler-card--default osler-motion-card overflow-hidden hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <div className="flex flex-1 items-start gap-4">
        <div className="w-12 h-12 rounded-lg flex items-center justify-center shrink-0 bg-primary/10 text-primary">
          <SquareKanban className="size-6" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col self-stretch">
          <h2 className="text-base md:text-lg font-semibold mb-1">{t("learn.tracker.title")}</h2>
          <p className="text-xs text-muted-foreground mb-3 line-clamp-2">{t("learn.tracker.desc")}</p>
          <div className="mt-auto flex items-center justify-end">
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary-bright transition-transform group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5">
              {t("learn.open")}
              <ArrowRight className={cn("size-3.5", rtl && "rtl-flip-x")} />
            </span>
          </div>
        </div>
      </div>
    </Motion.button>
  );
}

/** Notes — the always-on notes hub card. Mirrors TrackerCard styling;
 *  live note count keeps the card informative at a glance. */
function NotesCard({ onOpen, count }: { onOpen: () => void; count: number | null }) {
  const { t, rtl } = useI18n();
  return (
    <Motion.button
      type="button"
      onClick={onOpen}
      variants={fadeUp}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.99 }}
      className="group relative flex h-full flex-col text-start osler-card--default osler-motion-card overflow-hidden hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <div className="flex flex-1 items-start gap-4">
        <div className="w-12 h-12 rounded-lg flex items-center justify-center shrink-0 bg-primary/10 text-primary">
          <NotebookPen className="size-6" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col self-stretch">
          <h2 className="text-base md:text-lg font-semibold mb-1">{t("learn.notes.title")}</h2>
          <p className="text-xs text-muted-foreground mb-3 line-clamp-2">{t("learn.notes.desc")}</p>
          <div className="mt-auto flex items-center justify-between gap-2">
            <span className="text-2xs text-muted-foreground tabular-nums">
              {count === null ? "—" : count === 1 ? t("learn.count.notesOne") : t("learn.count.notes", { n: count })}
            </span>
            <span className="inline-flex items-center gap-1 text-xs font-medium text-primary-bright transition-transform group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5">
              {t("learn.open")}
              <ArrowRight className={cn("size-3.5", rtl && "rtl-flip-x")} />
            </span>
          </div>
        </div>
      </div>
    </Motion.button>
  );
}
