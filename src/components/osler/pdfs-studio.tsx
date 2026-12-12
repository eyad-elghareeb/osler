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
import {
  ArrowDownUp,
  ArrowLeft,
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  Folder,
  Loader2,
  Search,
  X,
} from "lucide-react";
import {
  articlesFromManifestTree,
  loadNodeArticles,
  loadPdfContent,
  type Article,
  type ArticleMeta,
} from "@/lib/osler/articles";
import { flattenTree, loadCategoryTreeByFolder } from "@/lib/osler/content";
import { readPdfRecents, recordPdfRecent, type PdfRecent } from "@/lib/osler/pdf-recents";
import {
  buildPdfTree,
  countPdfFolders,
  countPdfs,
  isPdfPath,
  pdfLeaves,
  pdfShelfTree,
  searchPdfShelf,
  type PdfSortMode,
} from "@/lib/osler/pdfs";
import type { ContentTreeNode } from "@/lib/osler/types";
import { findNodeByUid } from "@/lib/osler/content";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "./i18n-provider";
import { useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { ctxLinkAttrs, syncUrlParam } from "@/lib/osler/deep-link";
import { NavigationStack } from "./navigation-stack";
import { PdfViewer } from "./pdf-viewer";
import { ContentCacheButton } from "./content-cache-button";
import { contentFileUrl } from "@/lib/osler/content-url";
import { ContentUnavailableState, EmptyState, HubSkeleton, PageHeader } from "./ui-primitives";

interface PdfsStudioProps {
  /** A PDF's file path from `?article=` (relative to the pdf category root). */
  initialArticle?: string;
  /** A library PACK uid from `?uid=` — opens that pack's PDF. */
  initialPackUid?: string;
}

/**
 * The category each PDF file was listed from, `pdf` winning a path that exists
 * in both. Built from the two raw trees rather than the merged one, because the
 * merge deliberately forgets which side a file came from and the reader needs
 * that back to fetch the document and its sidecar from the right folder.
 */
function categoriesOf(pdfTree: ContentTreeNode[], libraryTree: ContentTreeNode[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const node of flattenTree(libraryTree)) {
    for (const file of node.files ?? []) {
      if (isPdfPath(file)) map[`${node.path}${file}`] = "library";
    }
  }
  for (const node of flattenTree(pdfTree)) {
    for (const file of node.files ?? []) {
      if (isPdfPath(file)) map[`${node.path}${file}`] = "pdf";
    }
  }
  return map;
}

/** Every PDF URL under a display node — the offline cache's unit. */
function pdfUrlsUnder(node: ContentTreeNode): string[] {
  return node.items.length === 0
    ? [contentFileUrl("pdf", node.uid)]
    : node.items.flatMap(pdfUrlsUnder);
}

export function PdfsStudio({ initialArticle, initialPackUid }: PdfsStudioProps = {}) {
  const { rtl, t, lang } = useI18n();
  const { navigate } = useOslerRouter();

  const [tree, setTree] = React.useState<ContentTreeNode[]>([]);
  const [articles, setArticles] = React.useState<ArticleMeta[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState(false);
  // Which category each PDF came from. The shelf is a union, so the same
  // relative path can sit in `pdf/` or still in `library/`, and the reader has
  // to ask the right one for the document and its sidecar.
  const [fileCategory, setFileCategory] = React.useState<Record<string, string>>({});
  /** Shelf search. Empty means browsing; anything else replaces the grid with
   *  matches from the whole tree, because the reason to search is that you do
   *  not know which folder the document is in. */
  const [query, setQuery] = React.useState("");
  /** Documents this device opened recently, most recent first. Read once on
   *  mount so the shelf can offer to continue instead of starting cold. */
  const [recents, setRecents] = React.useState<PdfRecent[]>(() => readPdfRecents());
  const [sortMode, setSortMode] = React.useState<PdfSortMode>("name");

  // The open folders, outermost first — one NavigationStack layer each.
  const [folderPath, setFolderPath] = React.useState<string[]>([]);
  const [activeFile, setActiveFile] = React.useState<string | null>(null);
  const [activeArticle, setActiveArticle] = React.useState<Article | null>(null);
  const [articleError, setArticleError] = React.useState(false);
  const [articleAttempt, setArticleAttempt] = React.useState(0);
  const titleGeneration = React.useRef(0);

  /** The sidecar-backed metadata for every PDF leaf, per category. Replaces the
   *  manifest's file-name titles once it lands; a failed leaf keeps the name it
   *  already had. */
  const loadRealTitles = React.useCallback(
    (pdfTree: ContentTreeNode[], libraryTree: ContentTreeNode[]) => {
      const generation = ++titleGeneration.current;
      const jobs = [
        ...pdfLeaves(pdfTree).map((node) => loadNodeArticles(node, "pdf")),
        ...pdfLeaves(libraryTree).map((node) => loadNodeArticles(node, "library")),
      ];
      if (jobs.length === 0) return;
      void Promise.all(jobs.map((job) => job.catch(() => [] as ArticleMeta[]))).then((lists) => {
        // A publish landed while this was in flight: the newer load owns the
        // list, and this one would overwrite it with stale titles.
        if (generation !== titleGeneration.current) return;
        setArticles(lists.flat());
      });
    },
    [],
  );

  // Paint from the manifest first (titles + folders, no body fetches), then
  // let the full article walk replace it with real metadata. Same order as the
  // Library hub, so the two sections load at the same speed.
  //
  // Two manifests, not one: the shelf is the `pdf` category UNION whatever PDFs
  // are still filed under `library/`. An instance where the move has not run
  // would otherwise open an empty shelf and look like the documents were lost.
  // The library manifest is memoised by the content layer, so an instance that
  // has already migrated pays nothing for the second read.
  const load = React.useCallback(() => {
    setLoadError(false);
    const settle = (folder: string) =>
      loadCategoryTreeByFolder(folder)
        .then((next) => ({ tree: next, error: null as unknown }))
        .catch((error: unknown) => ({ tree: [] as ContentTreeNode[], error }));

    Promise.all([settle("pdf"), settle("library")]).then(([pdfSide, librarySide]) => {
      const next = pdfShelfTree(pdfSide.tree, librarySide.tree);
      setTree(next);
      setArticles(articlesFromManifestTree(next));
      setFileCategory(categoriesOf(pdfSide.tree, librarySide.tree));
      setLoading(false);
      // The manifest names a PDF after its file. The admin's title lives in the
      // sidecar next to the document, which the Library already reads for its
      // own leaves — so read it here too, or a renamed PDF shows its old file
      // name on the shelf forever. Each category is asked for its own leaves,
      // because the sidecar sits beside the file it belongs to.
      void loadRealTitles(pdfSide.tree, librarySide.tree);
      // An instance that has never had a PDF has no pdf manifest yet. That is an
      // empty shelf, not a broken one, so a missing manifest is never an error.
      // Only both halves failing for a reason other than "not there" is a shelf
      // that cannot be read at all.
      const broken = (side: { error: unknown }) =>
        !!side.error && !String(side.error instanceof Error ? side.error.message : side.error).includes("404");
      setLoadError(broken(pdfSide) && broken(librarySide));
    });
  }, [loadRealTitles]);

  React.useEffect(() => {
    load();
    const handler = () => load();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [load]);

  // The UI language also decides the display order: Arabic names first in the
  // Arabic UI, and each name sorted by its own alphabet either way. The mode is
  // the student's choice, and "recent" ranks by this device's own history.
  const recentRank = React.useMemo(() => {
    const rank = new Map<string, number>();
    recents.forEach((recent, index) => rank.set(recent.file, index));
    return rank;
  }, [recents]);

  const shelf = React.useMemo(
    () => buildPdfTree(tree, articles, lang, sortMode, recentRank),
    [tree, articles, lang, sortMode, recentRank],
  );

  const sortOptions = React.useMemo(
    () => [
      { mode: "name" as PdfSortMode, label: t("pdfs.sortName") },
      { mode: "folders" as PdfSortMode, label: t("pdfs.sortFolders") },
      { mode: "recent" as PdfSortMode, label: t("pdfs.sortRecent") },
    ],
    [t],
  );

  const trimmedQuery = query.trim();
  const hits = React.useMemo(
    () => (trimmedQuery ? searchPdfShelf(shelf, trimmedQuery) : []),
    [shelf, trimmedQuery],
  );

  /** The title the shelf shows for a file, so a recent entry carries the same
   *  name the card did (sidecar title included) rather than a file name. */
  const titleOfFile = React.useCallback(
    (file: string): string => {
      const walk = (nodes: ContentTreeNode[]): string | null => {
        for (const node of nodes) {
          if (node.uid === file && node.items.length === 0) return node.title;
          const found = node.items.length > 0 ? walk(node.items) : null;
          if (found) return found;
        }
        return null;
      };
      return walk(shelf) ?? file.split("/").pop() ?? file;
    },
    [shelf],
  );

  /** Recents that still exist on this shelf: a deleted or renamed document must
   *  not leave a dead card offering to reopen it. */
  const liveRecents = React.useMemo(() => {
    const present = new Set<string>();
    const walk = (nodes: ContentTreeNode[]) => {
      for (const node of nodes) {
        if (node.items.length === 0) present.add(node.uid);
        else walk(node.items);
      }
    };
    walk(shelf);
    return recents.filter((recent) => present.has(recent.file));
  }, [recents, shelf]);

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
      // Remember the document, not the page: the reader cannot report a page
      // back (on desktop it is the browser's own viewer in an iframe), so the
      // most the app can honestly offer is "you were reading this".
      setRecents(
        recordPdfRecent({
          file,
          category: fileCategory[file] ?? "pdf",
          title: titleOfFile(file),
        }),
      );
      // The address bar is the share target — a reload reopens the same PDF.
      syncUrlParam("article", file);
    },
    [chainFor, fileCategory, titleOfFile],
  );

  const closeFile = React.useCallback(() => {
    haptic("selection");
    setActiveFile(null);
    setActiveArticle(null);
    syncUrlParam("article", null);
  }, []);

  React.useEffect(() => {
    if (!activeFile) {
      setActiveArticle(null);
      setArticleError(false);
      return;
    }
    let cancelled = false;
    setArticleError(false);
    loadPdfContent(activeFile, fileCategory[activeFile] ?? "pdf")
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
  }, [activeFile, articleAttempt, fileCategory]);

  // A link to a text article belongs in the Library — send it there rather
  // than opening a PDF shelf that cannot show it.
  React.useEffect(() => {
    if (initialArticle && !isPdfPath(initialArticle)) {
      navigate("library", { article: initialArticle });
    }
  }, [initialArticle, navigate]);

  // `?article=` opens that PDF (and the folder that holds it).
  React.useEffect(() => {
    if (!initialArticle || !isPdfPath(initialArticle) || activeFile) return;
    setActiveFile(initialArticle);
    const chain = chainFor(initialArticle);
    if (chain.length > 1) setFolderPath(chain.slice(0, -1).map((node) => node.uid));
  }, [initialArticle, activeFile, chainFor]);

  // `?uid=` is a library PACK — open the PDF filed in it.
  React.useEffect(() => {
    if (!initialPackUid || activeFile || tree.length === 0) return;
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

  /** Open a folder that a search found, at its real depth rather than as if it
   *  sat at the root: back then walks up the tree the student was shown. */
  const openFolderHit = React.useCallback(
    (uid: string) => {
      haptic("selection");
      const chain = chainFor(uid);
      if (chain.length > 0) setFolderPath(chain.map((node) => node.uid));
      setQuery("");
    },
    [chainFor],
  );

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
  // reader binds, so the two readers behave alike.
  React.useEffect(() => {
    if (!activeFile) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeFile();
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
            <ContentUnavailableState onRetry={load} />
          </div>
        </div>
      );
    }
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <PageHeader
            eyebrow={t("pdfs.eyebrow")}
            eyebrowIcon={FileText}
            title={t("pdfs.title")}
            subtitle={t("pdfs.subtitle")}
          />
          {shelf.length === 0 ? (
            <EmptyState
              icon={FileText}
              title={t("pdfs.empty.title")}
              description={t("pdfs.empty.body")}
            />
          ) : (
            <>
              <div className="mb-4 flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <ShelfSearch
                    value={query}
                    onChange={setQuery}
                    placeholder={t("pdfs.search.placeholder")}
                    clearLabel={t("pdfs.search.clear")}
                  />
                </div>
                <ShelfSort
                  mode={sortMode}
                  onChange={setSortMode}
                  label={t("pdfs.sort")}
                  options={sortOptions}
                />
              </div>
              {!trimmedQuery && liveRecents.length > 0 && (
                <div className="mb-5">
                  <p className="mb-2 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                    {t("pdfs.recent.title")}
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                    {liveRecents.slice(0, 3).map((recent) => (
                      <ShelfCard
                        key={`recent-${recent.category}-${recent.file}`}
                        title={recent.title}
                        isFolder={false}
                        meta={recent.file.includes("/")
                          ? recent.file.slice(0, recent.file.lastIndexOf("/")).split("/").filter(Boolean).join(" / ")
                          : t("pdfs.rootFolder")}
                        onOpen={() => openFile(recent.file)}
                        link={routeFor("pdfs", { article: recent.file })}
                      />
                    ))}
                  </div>
                </div>
              )}
              {trimmedQuery ? (
                <>
                  <p className="mb-4 text-2xs font-medium uppercase tracking-wider text-muted-foreground tabular-nums">
                    {t("pdfs.search.results", { n: hits.length })}
                  </p>
                  {hits.length === 0 ? (
                    <EmptyState
                      icon={Search}
                      title={t("pdfs.search.empty.title")}
                      description={t("pdfs.search.empty.body", { query: trimmedQuery })}
                    />
                  ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                      {hits.map((hit) => (
                        <ShelfCard
                          key={`hit-${hit.node.uid}`}
                          title={hit.node.title}
                          isFolder={hit.node.items.length > 0}
                          meta={
                            hit.node.items.length > 0
                              ? t("pdfs.count.pdfs", { n: countPdfs(hit.node) })
                              : hit.trail.length > 0
                                ? hit.trail.join(" / ")
                                : t("pdfs.rootFolder")
                          }
                          onOpen={() =>
                            hit.node.items.length > 0
                              ? openFolderHit(hit.node.uid)
                              : openFile(hit.node.uid)
                          }
                          link={
                            hit.node.items.length > 0
                              ? null
                              : routeFor("pdfs", { article: hit.node.uid })
                          }
                        />
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p className="mb-4 text-2xs font-medium uppercase tracking-wider text-muted-foreground tabular-nums">
                    {t("pdfs.summary", { files: totalPdfs, folders: totalFolders })}
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                    {shelf.map(renderCard)}
                  </div>
                </>
              )}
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
              <div className="flex items-center gap-2">
                <ContentCacheButton packId={folder.uid} urls={pdfUrlsUnder(folder)} />
                <ShelfSort
                  mode={sortMode}
                  onChange={setSortMode}
                  label={t("pdfs.sort")}
                  options={sortOptions}
                />
              </div>
            }
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {folder.items.map(renderCard)}
          </div>
        </div>
      </div>
    );
  };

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
      onBack={closeFile}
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
 * The shelf's sort control.
 *
 * Same idiom as the videos hub (icon + current mode, a menu of the rest) so a
 * student meets one sorting control across the app. The modes are the ones the
 * shelf can honestly offer: the manifest carries no dates, so "newest" would be
 * a guess — "recent" ranks what this device actually opened.
 */
function ShelfSort({
  mode,
  onChange,
  label,
  options,
}: {
  mode: PdfSortMode;
  onChange: (next: PdfSortMode) => void;
  label: string;
  options: { mode: PdfSortMode; label: string }[];
}) {
  const current = options.find((option) => option.mode === mode)?.label ?? label;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-10 shrink-0 gap-1.5" aria-label={label}>
          <ArrowDownUp className="size-3.5" />
          <span className="hidden sm:inline">{current}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {options.map((option) => (
          <DropdownMenuItem
            key={option.mode}
            onClick={() => {
              haptic("selection");
              onChange(option.mode);
            }}
          >
            {option.label}
            {mode === option.mode && <Check className="size-3.5 ms-auto" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The shelf's search field.
 *
 * A plain input rather than the app's command palette: the question here is
 * "which folder did I file this book in", so the answer stays on the shelf and
 * a hit can be opened without leaving the section.
 */
function ShelfSearch({
  value,
  onChange,
  placeholder,
  clearLabel,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  clearLabel: string;
}) {
  return (
    <div className="relative mb-4">
      <Search
        aria-hidden
        className="pointer-events-none absolute inset-y-0 start-3 my-auto size-4 text-muted-foreground"
      />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") onChange("");
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-10 w-full rounded-xl border border-border bg-card ps-9 pe-9 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:appearance-none"
      />
      {value.length > 0 && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label={clearLabel}
          title={clearLabel}
          className="osler-icon-btn absolute inset-y-0 end-1.5 my-auto flex size-7 items-center justify-center"
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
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

/** The open PDF: a back bar that names the document, then the reader itself. */
function PdfReaderLayer({
  title,
  filePath,
  url,
  onBack,
}: {
  title: string;
  filePath: string;
  url: string;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const folder = filePath.includes("/")
    ? filePath.slice(0, filePath.lastIndexOf("/")).split("/").filter(Boolean).pop()
    : "";
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 safe-pt">
        <button
          onClick={onBack}
          aria-label={t("pdfs.reader.back")}
          title={t("pdfs.reader.back")}
          className="osler-icon-btn flex size-9 shrink-0 items-center justify-center"
        >
          <ArrowLeft className="size-4 rtl-flip-x" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold" title={title}>
            <bdi>{title}</bdi>
          </h2>
          {folder && (
            <p className="truncate text-2xs text-muted-foreground">
              <bdi>{folder.replace(/-/g, " ")}</bdi>
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <ContentCacheButton packId={filePath} urls={[url]} />
          <a
            href={url}
            download
            className="osler-icon-btn flex size-9 items-center justify-center"
            title={t("library.pdfDownload")}
            aria-label={t("library.pdfDownload")}
          >
            <Download className="size-4" />
          </a>
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="osler-icon-btn flex size-9 items-center justify-center"
            title={t("library.pdfOpen")}
            aria-label={t("library.pdfOpen")}
          >
            <ExternalLink className="size-4" />
          </a>
        </div>
      </header>
      <PdfViewer url={url} title={title} />
    </div>
  );
}
