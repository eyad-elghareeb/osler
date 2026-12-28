"use client";

/**
 * PdfsStudio — the PDFs section.
 *
 * PDFs used to sit inside the Library hub mixed in with the text articles, so
 * finding "the ENT book" meant scrolling a tree full of notes. They now have
 * their own shelf: the `pdf` storage category, browsed with the flashcard hub's
 * drill-down navigation (one NavigationStack layer per folder, swipe-back pops
 * one level, a PDF opens as its own layer on top). The Library keeps the text
 * articles — see `@/lib/osler/pdfs` for the split.
 *
 * The shelf also reads any PDFs still filed under `library/`, so an instance
 * where the one-time move has not run shows its documents instead of an empty
 * shelf. See `pdfShelfTree`.
 */

import * as React from "react";
import { m as Motion } from "framer-motion";
import { ArrowLeft, ChevronRight, FileText, Folder, Loader2 } from "lucide-react";
import {
  articlesFromManifestTree,
  loadPdfContent,
  type Article,
  type ArticleMeta,
} from "@/lib/osler/articles";
import { loadCategoryTreeByFolder, getManifestFallbackByFolder } from "@/lib/osler/content";
import { buildPdfTree, countPdfFolders, countPdfs, isPdfPath, pdfShelfTree } from "@/lib/osler/pdfs";
import type { ContentTreeNode } from "@/lib/osler/types";
import { findNodeByUid } from "@/lib/osler/content";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { AnnotationsFromReading } from "./annotations-dock";
import { useI18n } from "./i18n-provider";
import { consumePdfReturn, safeReturnPath, useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { useRouter } from "next/navigation";
import { ctxLinkAttrs, syncUrlParam } from "@/lib/osler/deep-link";
import { NavigationStack } from "./navigation-stack";
import { PdfViewer } from "./pdf-viewer";
import { ContentCacheButton } from "./content-cache-button";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { contentFileUrl } from "@/lib/osler/content-url";
import { ContentUnavailableState, EmptyState, HubSkeleton, PageHeader, StaleTreeBanner } from "./ui-primitives";

interface PdfsStudioProps {
  /** A PDF's file path from `?article=` (relative to the pdf category root). */
  initialArticle?: string;
  /** A library PACK uid from `?uid=` — opens that pack's PDF. */
  initialPackUid?: string;
  /** The page to open on, from `&page=` — a note made from a mark carries the
   *  page it was made on, and following it back should land there. */
  initialPage?: number;
  /** Where this PDF was opened from (`?from=`): leaving the reader
   *  returns there instead of landing on the PDFs list. */
  initialFrom?: string;
}

/** Every PDF URL under a display node — the offline cache's unit. */
function pdfUrlsUnder(node: ContentTreeNode): string[] {
  return node.items.length === 0
    ? [contentFileUrl("pdf", node.uid)]
    : node.items.flatMap(pdfUrlsUnder);
}

export function PdfsStudio({ initialArticle, initialPackUid, initialPage, initialFrom }: PdfsStudioProps = {}) {
  const { rtl, t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const router = useRouter();
  const returnTo = safeReturnPath(initialFrom);

  const [tree, setTree] = React.useState<ContentTreeNode[]>([]);
  const [articles, setArticles] = React.useState<ArticleMeta[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState(false);
  // The shelf on screen is the device's local copy because refreshing it
  // from the server failed — named by the banner, never passed as fresh.
  const [staleTree, setStaleTree] = React.useState(
    () => getManifestFallbackByFolder("pdf") !== null || getManifestFallbackByFolder("library") !== null,
  );
  const [retryingTree, setRetryingTree] = React.useState(false);
  const treeRef = React.useRef<ContentTreeNode[]>([]);

  // The open folders, outermost first — one NavigationStack layer each.
  const [folderPath, setFolderPath] = React.useState<string[]>([]);
  const [activeFile, setActiveFile] = React.useState<string | null>(null);
  const [activeArticle, setActiveArticle] = React.useState<Article | null>(null);
  const [articleError, setArticleError] = React.useState(false);
  const [articleAttempt, setArticleAttempt] = React.useState(0);

  // Paint from the manifest first (titles + folders, no body fetches), then
  // let the full article walk replace it with real metadata. Same order as the
  // Library hub, so the two sections load at the same speed.
  //
  // Two manifests, not one: the shelf is the `pdf` category UNION whatever PDFs
  // are still filed under `library/`. An instance where the move has not run
  // would otherwise open an empty shelf and look like the documents were lost.
  // The library manifest is memoised by the content layer, so an instance that
  // has already migrated pays nothing for the second read.
  const load = React.useCallback((forceRefresh = false) => {
    setLoadError(false);
    if (forceRefresh) setRetryingTree(true);
    const settle = (folder: string) =>
      loadCategoryTreeByFolder(folder, { force: forceRefresh })
        .then((next) => ({ tree: next, error: null as unknown }))
        .catch((error: unknown) => ({ tree: [] as ContentTreeNode[], error }));

    Promise.all([settle("pdf"), settle("library")])
      .then(([pdfSide, librarySide]) => {
        // An instance that has never had a PDF has no pdf manifest yet. That is an
        // empty shelf, not a broken one, so a missing manifest is never an error.
        // Only both halves failing for a reason other than "not there" is a shelf
        // that cannot be read at all.
        const broken = (side: { error: unknown }) =>
          !!side.error && !String(side.error instanceof Error ? side.error.message : side.error).includes("404");
        const next = pdfShelfTree(pdfSide.tree, librarySide.tree);
        // A refresh that fails over a shown shelf keeps the shelf and names
        // it stale; wiping it to an empty grid would claim the documents
        // are gone. Only a cold failure earns the error surface.
        if (next.length === 0 && treeRef.current.length > 0 && (broken(pdfSide) || broken(librarySide))) {
          setStaleTree(true);
        } else {
          treeRef.current = next;
          setTree(next);
          setArticles(articlesFromManifestTree(next));
          // Resolved is not the same as fresh: either half may be the
          // bundled manifest served after the remote one failed — or one
          // half may have failed outright, leaving a partial shelf.
          setStaleTree(
            getManifestFallbackByFolder("pdf") !== null ||
              getManifestFallbackByFolder("library") !== null ||
              broken(pdfSide) ||
              broken(librarySide),
          );
          setLoadError(broken(pdfSide) && broken(librarySide) && next.length === 0);
        }
        setLoading(false);
      })
      .finally(() => setRetryingTree(false));
  }, []);

  React.useEffect(() => {
    load();
    const handler = () => load();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [load]);

  // The UI language also decides the display order: Arabic names first in the
  // Arabic UI, and each name sorted by its own alphabet either way.
  const shelf = React.useMemo(() => buildPdfTree(tree, articles, lang), [tree, articles, lang]);

  /** Root → node chain for a uid, used to land a deep link inside its folder. */
  const chainFor = React.useCallback(
    (uid: string): ContentTreeNode[] => {
      const walk = (nodes: ContentTreeNode[], trail: ContentTreeNode[]): ContentTreeNode[] | null => {
        for (const node of nodes) {
          if (node.uid === uid) return [...trail, node];
          if (node.items.length === 0) continue;
          const found = walk(node.items, [...trail, node]);
          if (found) return found;
        }
        return null;
      };
      return walk(shelf, []) ?? [];
    },
    [shelf],
  );

  const openFile = React.useCallback(
    (file: string) => {
      haptic("light");
      const chain = chainFor(file);
      // Land the reader on top of the folder the PDF was filed in, so going
      // back returns to that folder instead of the root shelf.
      if (chain.length > 1) setFolderPath(chain.slice(0, -1).map((node) => node.uid));
      setActiveFile(file);
      // The address bar is the share target — a reload reopens the same PDF.
      // Opening from the shelf also pushes a history entry, so the
      // browser/PWA back button closes the reader onto the shelf it came
      // from instead of leaving the PDFs section entirely. A reader
      // opened from another view already sits on that view's entry; its
      // back pops there (see closeFile), so no extra entry is pushed.
      if (!returnTo && typeof window !== "undefined" && window.history.state?.oslerPdf !== file) {
        const url = new URL(window.location.href);
        url.searchParams.set("article", file);
        // Merge, never replace, the history state: Next keeps its own
        // router state there, and overwriting it reads as a foreign
        // navigation that remounts the page under the reader.
        window.history.pushState({ ...window.history.state, oslerPdf: file }, "", `${url.pathname}?${url.searchParams.toString()}${url.hash}`);
      } else {
        syncUrlParam("article", file);
      }
    },
    [chainFor, returnTo],
  );

  const closeFileLocal = React.useCallback(() => {
    setActiveFile(null);
    setActiveArticle(null);
    syncUrlParam("article", null);
    syncUrlParam("from", null);
  }, []);

  const closeFile = React.useCallback(() => {
    haptic("selection");
    // Opened from somewhere else: leaving returns there. When this tab
    // pushed the reader over that view, pop history so the view and its
    // scroll memory come back as they were; a shared link that merely
    // carries ?from= replaces instead, so back cannot loop into the
    // reader again.
    if (returnTo) {
      if (consumePdfReturn(returnTo) && window.history.length > 1) window.history.back();
      else router.replace(returnTo);
      return;
    }
    // Opened from the shelf: the entry openFile pushed is popped, and
    // the popstate listener below closes the reader onto the shelf.
    if (typeof window !== "undefined" && window.history.state?.oslerPdf) {
      window.history.back();
      return;
    }
    closeFileLocal();
  }, [returnTo, router, closeFileLocal]);

  // Browser/PWA back while the reader is open from the shelf: the pushed
  // entry pops and the reader closes in place. (From another view, back
  // simply returns there — the router owns that entry.)
  const activeFileRef = React.useRef<string | null>(null);
  activeFileRef.current = activeFile;
  React.useEffect(() => {
    const onPop = () => {
      if (activeFileRef.current && !window.history.state?.oslerPdf) {
        setActiveFile(null);
        setActiveArticle(null);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  React.useEffect(() => {
    if (!activeFile) {
      setActiveArticle(null);
      setArticleError(false);
      return;
    }
    let cancelled = false;
    setArticleError(false);
    loadPdfContent(activeFile)
      .then((article) => {
        if (cancelled) return;
        setActiveArticle(article);
        if (!article) setArticleError(true);
      })
      .catch(() => {
        if (!cancelled) setArticleError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [activeFile, articleAttempt]);

  // A link to a text article belongs in the Library — send it there rather
  // than opening a PDF shelf that cannot show it.
  React.useEffect(() => {
    if (initialArticle && !isPdfPath(initialArticle)) {
      navigate("library", { article: initialArticle });
    }
  }, [initialArticle, navigate]);

  // `?article=` opens that PDF (and the folder that holds it). Once:
  // closing it must not reopen it just because the param is still in
  // the address bar the page was loaded with.
  const consumedInitial = React.useRef(false);
  React.useEffect(() => {
    if (!initialArticle || !isPdfPath(initialArticle) || activeFile || consumedInitial.current) return;
    consumedInitial.current = true;
    setActiveFile(initialArticle);
    const chain = chainFor(initialArticle);
    if (chain.length > 1) setFolderPath(chain.slice(0, -1).map((node) => node.uid));
  }, [initialArticle, activeFile, chainFor]);

  // `?uid=` is a library PACK — open the PDF filed in it.
  React.useEffect(() => {
    if (!initialPackUid || activeFile || tree.length === 0 || consumedInitial.current) return;
    consumedInitial.current = true;
    const node = findNodeByUid(tree, initialPackUid);
    const file = node?.files?.find((name) => isPdfPath(name));
    if (node && file) openFile(`${node.path}${file}`);
  }, [initialPackUid, activeFile, tree, openFile]);

  // Folders re-resolve against the latest tree so an admin publish can never
  // leave the stack pointing at a folder that no longer exists.
  const pathNodes = React.useMemo(
    () =>
      folderPath
        .map((uid) => findNodeByUid(shelf, uid))
        .filter((node): node is ContentTreeNode => node !== null),
    [folderPath, shelf],
  );

  React.useEffect(() => {
    if (pathNodes.length !== folderPath.length) {
      setFolderPath(pathNodes.map((node) => node.uid));
    }
  }, [pathNodes, folderPath.length]);

  const pushFolder = React.useCallback((node: ContentTreeNode) => {
    haptic("selection");
    setFolderPath((path) => (path[path.length - 1] === node.uid ? path : [...path, node.uid]));
  }, []);

  const popFolder = React.useCallback((depth?: number) => {
    haptic("selection");
    setFolderPath((path) => path.slice(0, depth ?? -1));
  }, []);

  // One layer pops per back gesture: the reader first, then the folder.
  const popOne = React.useCallback(() => {
    if (activeFile) {
      closeFile();
      return;
    }
    popFolder();
  }, [activeFile, closeFile, popFolder]);

  // Escape closes the open PDF — the same "leave the reader" key the article
  // reader binds, so the two readers behave alike. A surface over the
  // reader (the marks panel, the bar's menu) consumes Escape first and
  // preventDefaults it; that press peels the surface, not the reader.
  React.useEffect(() => {
    if (!activeFile) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) closeFile();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeFile, closeFile]);

  const totalPdfs = React.useMemo(
    () => shelf.reduce((total, node) => total + countPdfs(node), 0),
    [shelf],
  );
  const totalFolders = React.useMemo(() => countPdfFolders(shelf), [shelf]);

  const renderCard = (node: ContentTreeNode) => {
    const isFolder = node.items.length > 0;
    const folderName = node.path
      ? node.path.split("/").filter(Boolean).pop()?.replace(/-/g, " ") ?? ""
      : t("pdfs.rootFolder");
    return (
      <ShelfCard
        key={node.uid}
        title={node.title}
        isFolder={isFolder}
        meta={
          isFolder
            ? t("pdfs.count.pdfs", { n: countPdfs(node) })
            : folderName
        }
        onOpen={() => (isFolder ? pushFolder(node) : openFile(node.uid))}
        link={isFolder ? null : routeFor("pdfs", { article: node.uid })}
      />
    );
  };

  const renderShelf = () => {
    if (loading && shelf.length === 0) {
      return <HubSkeleton statCount={2} cardCount={6} />;
    }
    if (loadError && shelf.length === 0) {
      return (
        <div className="osler-page">
          <div className="osler-page__inner">
            <ContentUnavailableState onRetry={() => load()} />
          </div>
        </div>
      );
    }
    return (
      <div className="osler-page">
        {/* Q-Bank's spacing: its header container pads 16px at md and its
            header is the inline row, so the title sits 16px under the app bar.
            The stacked header here sat 52px under it - the same page, two
            different rhythms. */}
        <div className="osler-page__inner osler-page__inner--bar-tight">
          <PageHeader
            inline
            inlineIcon={FileText}
            title={t("pdfs.title")}
            subtitle={t("pdfs.subtitle")}
          />
          {staleTree ? (
            <StaleTreeBanner
              testId="pdfs-stale-banner"
              className="mb-4"
              retrying={retryingTree}
              onRetry={() => load(true)}
            />
          ) : null}
          {shelf.length === 0 ? (
            <EmptyState
              icon={FileText}
              title={t("pdfs.empty.title")}
              description={t("pdfs.empty.body")}
            />
          ) : (
            <>
              <p className="mb-4 text-2xs font-medium uppercase tracking-wider text-muted-foreground tabular-nums">
                {t("pdfs.summary", { files: totalPdfs, folders: totalFolders })}
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                {shelf.map(renderCard)}
              </div>
              {/* Everything marked in a PDF, across documents, so a page is
                  findable without opening each file in turn. Renders nothing
                  unless the annotations experiment is on. */}
              <div className="mt-6">
                <AnnotationsFromReading scope="pdf" />
              </div>
            </>
          )}
        </div>
      </div>
    );
  };

  const renderFolder = (folder: ContentTreeNode, depth: number) => {
    const backLabel =
      depth > 0 ? pathNodes[depth - 1]?.title ?? t("pdfs.back") : t("pdfs.back");
    return (
      <div key={folder.uid} className="osler-page">
        <div className="osler-page__inner">
          <button
            onClick={() => popFolder(depth)}
            className="mb-3 flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3.5 rtl-flip-x" />
            {backLabel}
          </button>
          <PageHeader
            eyebrow={t("pdfs.eyebrow")}
            eyebrowIcon={FileText}
            title={<bdi>{folder.title}</bdi>}
            subtitle={t("pdfs.count.pdfs", { n: countPdfs(folder) })}
            actions={
              <ContentCacheButton packId={folder.uid} urls={pdfUrlsUnder(folder)} />
            }
          />
          {/* Folder layer covers the shelf home: name the local list here. */}
          {staleTree ? (
            <StaleTreeBanner
              testId="pdfs-folder-stale-banner"
              className="mb-4"
              retrying={retryingTree}
              onRetry={() => load(true)}
            />
          ) : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {folder.items.map(renderCard)}
          </div>
        </div>
      </div>
    );
  };

  // While any tool is in the hand the page's own horizontal gestures stand
  // down: the swipe-back that NavigationStack owns must not turn a stroke,
  // a lasso loop or an edge pan into a dismiss.
  const [toolArmed, setToolArmed] = React.useState(false);
  React.useEffect(() => {
    if (!activeFile && toolArmed) setToolArmed(false);
  }, [activeFile, toolArmed]);

  const readerLayer = !activeFile ? null : articleError ? (
    <div key="pdf-unavailable" className="osler-page">
      <div className="osler-page__inner">
        <ContentUnavailableState onRetry={() => setArticleAttempt((n) => n + 1)} />
      </div>
    </div>
  ) : activeArticle?.fileUrl ? (
    <PdfReaderLayer
      key="pdf-reader"
      title={activeArticle.title}
      filePath={activeFile}
      url={activeArticle.fileUrl}
      startPage={initialPage}
      onBack={closeFile}
      onDrawingChange={setToolArmed}
    />
  ) : (
    <div key="pdf-loading" className="grid h-full place-items-center bg-background">
      <Loader2 className="size-6 animate-spin text-muted-foreground" aria-hidden />
    </div>
  );

  return (
    // WEBKIT-FLEX-HEIGHT FIX: flex sizing down to the stack, not `h-full`.
    <Motion.div className="flex min-h-0 w-full flex-1 flex-col">
      <NavigationStack
        swipeDisabled={toolArmed}
        className="flex-1 min-h-0"
        homeClassName=""
        subpageClassName=""
        rtl={rtl}
        home={renderShelf()}
        subpage={[
          ...pathNodes.map((folder, depth) => renderFolder(folder, depth)),
          readerLayer,
        ]}
        onBack={popOne}
      />
    </Motion.div>
  );
}

/**
 * One shelf row: a folder you drill into, or a PDF you open.
 *
 * The two must be unmistakable at a glance, because they do different things:
 * a folder goes one level deeper, a PDF opens the reader. So the folder keeps
 * a square chip and a chevron, and the PDF gets a page-shaped chip with a
 * dog-ear and a plain "Open" verb instead of a chevron. A chevron on a PDF
 * promised another level and then opened a document.
 */
function ShelfCard({
  title,
  isFolder,
  meta,
  onOpen,
  link,
}: {
  title: string;
  isFolder: boolean;
  meta: string;
  onOpen: () => void;
  /** Canonical deep link, so the context menu can copy/share this PDF. */
  link: string | null;
}) {
  const { t } = useI18n();
  return (
    <Motion.button
      type="button"
      onClick={onOpen}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.995 }}
      aria-label={isFolder ? title : `${title}, ${t("pdfs.open")}`}
      {...ctxLinkAttrs(link, title)}
      className="osler-fade-in group flex items-center gap-3 rounded-xl border border-border bg-card p-4 text-start transition-colors hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {isFolder ? (
        <span className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
          <Folder className="size-5" />
        </span>
      ) : (
        /* A page, not a square: taller than wide, with the corner folded. */
        <span className="relative flex h-11 w-9 shrink-0 items-center justify-center overflow-hidden rounded-[5px] border border-warning/30 bg-warning-soft text-warning">
          <span
            aria-hidden
            className="absolute end-0 top-0 size-2.5 bg-background"
            style={{ clipPath: "polygon(0 0, 100% 100%, 0 100%)" }}
          />
          <FileText className="size-4" />
        </span>
      )}
      {/* Content, not UI copy: a folder or file name the admin typed. `<bdi>`
          is what the rest of the app uses for that (notes, tickets, question
          stems): it isolates the name's own direction so an Arabic name or a
          mixed one ("ECG القلب") reads in the order it was written, while the
          card's alignment and the count under it stay with the page. Putting
          `dir` on the block instead flipped the count to "PDFs 2". */}
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-sm font-semibold leading-snug" title={title}>
          <bdi>{title}</bdi>
        </span>
        <span className="mt-0.5 block truncate text-2xs text-muted-foreground">{meta}</span>
      </span>
      {isFolder ? (
        <ChevronRight className="size-4 shrink-0 text-muted-foreground/40 transition-colors group-hover:text-muted-foreground rtl-flip-x" />
      ) : (
        <span className="shrink-0 text-2xs font-semibold uppercase tracking-wider text-primary-bright">
          {t("pdfs.open")}
        </span>
      )}
    </Motion.button>
  );
}

/** The open PDF: the reader itself, full height. There is no header bar
 *  above it any more — back, title, download and open ride in the
 *  reader's floating chrome, and the reader hides the app's main bar
 *  while it is open, so the page gets the whole screen. */
export function PdfReaderLayer({
  title,
  filePath,
  url,
  startPage,
  onBack,
  onDrawingChange,
}: {
  title: string;
  filePath: string;
  url: string;
  startPage?: number;
  onBack: () => void;
  /** A drawing tool is in the hand: the swipe-back gesture stands down. */
  onDrawingChange?: (drawing: boolean) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PdfViewer
        url={url}
        title={title}
        startPage={startPage}
        sourcePath={filePath}
        onDrawingChange={onDrawingChange}
        onBack={onBack}
        showFileActions
      />
    </div>
  );
}
