"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import {
  ChevronRight,
  BookOpen,
  NotebookPen,
  Clock,
  Bookmark,
  BookmarkCheck,
  ZoomIn,
  ZoomOut,
  Loader2,
  Library as LibraryIcon,
  Type,
  Minus,
  Plus as PlusIcon,
  BookmarkX,
  ArrowLeft,
  FileText,
  Printer,
  ExternalLink,
  MessageSquareWarning,
  Share2,
  Link2,
  ChevronLeft,
  List,
  RotateCcw,
} from "lucide-react";
import dynamic from "next/dynamic";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { withChunkBoundary } from "@/components/osler/lazy-tools";
import { NotionLibraryPage, NotionReader } from "@plugins/_host/lazy-surfaces";
import type { NotionLink } from "@plugins/notion-library/src/notion";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import { PluginActionMenu } from "@plugins/_host/action-menu";
import {
  clearArticlesCache,
  loadArticleTree,
  loadArticleContent,
  listAllArticles,
  articlesFromManifestTree,
  buildArticleDisplayTree,
  articleDirOf,
  withHtmlDocumentDirection,
  type ArticleMeta,
  type Article,
} from "@/lib/osler/articles";
import { contentFileUrl } from "@/lib/osler/content-url";
import { articleBookmarks, epubPositions, libraryRecent, notes, storage } from "@/lib/osler/storage";
import { NextActionStrip } from "@/components/osler/next-action-strip";
import {
  LINE_HEIGHTS,
  loadDisplayPrefs,
  saveDisplayPrefs,
  type ReaderDisplayPrefs,
} from "@/lib/osler/reader-display";
import { WalkthroughDialog, isWalkthroughCompleted } from "@/components/osler/walkthrough";
import type { ContentTreeNode } from "@/lib/osler/types";
import { cn } from "@/lib/utils";
import { rovingKeyDown } from "@/lib/osler/roving-focus";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { EmptyState as SharedEmptyState, InstanceEmptyState, ContentUnavailableState, SectionHeading, StaleTreeBanner } from "@/components/osler/ui-primitives";
import { useIsMobile } from "@/hooks/use-mobile";
import { useHideOnScroll } from "@/hooks/use-hide-on-scroll";
import { useArticleHighlighter } from "@/hooks/use-article-highlighter";
import { AnnotationsDock } from "./annotations-dock";
import { useOslerTheme } from "./theme-provider";
import { useI18n } from "./i18n-provider";
import { useLightbox } from "./lightbox-provider";
import { HighlighterToolbar } from "./highlighter-toolbar";
import { ContentCacheButton } from "./content-cache-button";
import { FolderTreeNav } from "./folder-tree-nav";
import { NavigationStack } from "./navigation-stack";
import { EpubChapterFooter, EpubChaptersPopover, EpubChaptersSheet } from "./epub-chapters";
import type { EpubReaderControls, EpubReaderState } from "@/lib/osler/epub";
import { applyHighlightsToHtml } from "@/lib/osler/article-highlights";
import { setArticleViewContext, clearArticleViewContext } from "@/lib/osler/article-view-registry";
import { formatPercent } from "@/lib/number-format";

/**
 * The read-only renderer carries the ~1MB Milkdown editor (Crepe +
 * CodeMirror + LaTeX) — split it into its own chunk so the hub and every
 * other library visit doesn't download/parse it. The shimmer fallback
 * mirrors the article loading skeleton; the chunk stays cached after the
 * first article open.
 */
const MilkdownArticleView = withChunkBoundary(dynamic(
  () => resilientImport(() => import("./milkdown-article-view").then((m) => ({ default: m.MilkdownArticleView }))),
  {
    ssr: false,
    loading: () => (
      <div className="grid min-h-0 flex-1 place-items-center" aria-hidden="true">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    ),
  },
));
/**
 * The EPUB book engine (epubjs + its rendition) is the heaviest reader
 * dependency — split it like the markdown renderer so the hub never pays
 * for it until a book actually opens.
 */
const EpubReader = withChunkBoundary(dynamic(
  () => resilientImport(() => import("./epub-reader").then((m) => ({ default: m.EpubReader }))),
  {
    ssr: false,
    loading: () => (
      <div className="grid min-h-0 flex-1 place-items-center" aria-hidden="true">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    ),
  },
));
import { setImmersiveMode } from "./immersive-mode";
import { haptic } from "@/lib/osler/native";
import { useToast } from "@/hooks/use-toast";
import { type PdfExportOptions } from "./pdf-export-dialog";
import { PdfExportDialog } from "./lazy-tools";
import { generateArticlePdf, downloadPdf } from "@/lib/osler/pdf";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { useShortcutListener } from "@/hooks/use-shortcuts";
import { NotesPanel } from "./lazy-tools";
import { ReportTicketDialog } from "@/components/osler/report-ticket-dialog";
import type { TicketContext } from "@/lib/osler/support";

import { useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { readSession, removeSession, writeSession } from "@/lib/osler/local";
import { ctxLinkAttrs, absoluteDeepLink, syncUrlParam } from "@/lib/osler/deep-link";
import { findNodeByUid, getCategoryTreeFallback } from "@/lib/osler/content";
import { FolderGlyph } from "@/components/osler/folder-glyph";
import { textArticles, withoutPdfFiles } from "@/lib/osler/pdfs";
import { isPdfPath } from "@/lib/osler/pdf-file";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";
import { AUTHORED_FRAME_SANDBOX } from "@/lib/osler/frame-sandbox";
import { PdfViewer } from "./pdf-viewer";

interface LibraryProps {
  /** The article to open on arrival (its file path, e.g. "Cardiology/…/x.md"). */
  initialArticleId?: string;
  /** A library PACK to open on arrival (deep link `?uid=`) — the pack's
   *  first article. A pack is what the content tree, the tracker and the
   *  curriculum attach, so it has to resolve to something. */
  initialPackUid?: string;
  /** Called when the user swipes back to navigate to the Learn hub. */
  onNavigateBack?: () => void;
}

type SidebarTab = "toc" | "bookmarks" | "notion";


/* ── Reader display preferences ──────────────────────────────────── */
/* Zoom + text size + typeface + line spacing + reading width — one
 * persisted bundle edited through the unified display menu. */


export function Library({ initialArticleId, initialPackUid, onNavigateBack: propOnNavigateBack }: LibraryProps = {}) {
  const { rtl, t } = useI18n();
  const { navigate } = useOslerRouter();
  const onNavigateBack = propOnNavigateBack || (() => navigate("learn"));

  const [tree, setTree] = React.useState<ContentTreeNode[]>([]);
  const [allArticles, setAllArticles] = React.useState<ArticleMeta[]>([]);
  // True when the last tree/metadata fetch failed — the hub must read as
  // "load failed" (toast + retry) rather than "no content".
  const [treeError, setTreeError] = React.useState(false);
  // The article list on screen is the device's local copy because refreshing
  // it from the server failed — named by the banner, never passed as fresh.
  const [staleTree, setStaleTree] = React.useState(() => getCategoryTreeFallback("library") !== null);
  const [retryingTree, setRetryingTree] = React.useState(false);
  // Mirrors whether the hub has any tree to show. Background refreshes
  // (an admin publish fires osler-content-invalidated → loadLibraryData)
  // must stay silent when the hub is already populated — a failed refresh
  // while reading must not pop an error toast over the article.
  const treeEmptyRef = React.useRef(true);
  const { toast } = useToast();
  const [activeFile, setActiveFile] = React.useState<string | null>(
    initialArticleId ?? null
  );
  const [activeArticle, setActiveArticle] = React.useState<Article | null>(null);
  const [activeNotion, setActiveNotion] = React.useState<NotionLink | null>(null);
  // A failed article load used to collapse to `activeArticle = null`, which
  // renders the hub's empty pane with no message and no way to retry.
  const [articleError, setArticleError] = React.useState(false);
  const [articleAttempt, setArticleAttempt] = React.useState(0);
  const [bookmarks, setBookmarks] = React.useState<Set<string>>(new Set());
  const [display, setDisplay] = React.useState<ReaderDisplayPrefs>(() => loadDisplayPrefs());
  const updateDisplay = React.useCallback((patch: Partial<ReaderDisplayPrefs>) => {
    setDisplay((d) => ({ ...d, ...patch }));
  }, []);

  React.useEffect(() => {
    saveDisplayPrefs(display);
  }, [display]);
  const [sidebarOpen, setSidebarOpen] = React.useState(false);
  // Notes panel — opened from the reader header button or the reader.notes
  // shortcut ("n"). Shows all notes (no pack scoping on the articles page).
  const [notesOpen, setNotesOpen] = React.useState(false);

  // Register the open article for the global context menu (share / copy
  // link / export PDF). md readers own the export flow; pdf/html articles
  // register only their title.
  React.useEffect(() => {
    if (!activeArticle) return;
    const ctx = {
      title: activeArticle.title,
      specialty: activeArticle.specialty,
      link: routeFor("library", { article: activeFile ?? "" }),
      requestExportPdf: activeArticle.contentType === "md" ? () => setPdfDialogOpen(true) : undefined,
    };
    setArticleViewContext(ctx);
    return () => clearArticleViewContext(ctx);
  }, [activeArticle, activeFile]);
  const isMobile = useIsMobile();

  useShortcutListener((actionId) => {
    switch (actionId) {
      case "reader.notes":
        haptic("selection");
        setNotesOpen((o) => !o);
        break;
      case "reader.close":
        if (activeFile) {
          haptic("selection");
          setActiveFile(null);
        }
        break;
      case "reader.bookmark":
        if (activeFile) {
          haptic("selection");
          toggleBookmark(activeFile);
        }
        break;
      case "reader.zoomIn":
        haptic("selection");
        setDisplay((d) => ({ ...d, zoom: Math.min(140, d.zoom + 10) }));
        break;
      case "reader.zoomOut":
        haptic("selection");
        setDisplay((d) => ({ ...d, zoom: Math.max(80, d.zoom - 10) }));
        break;
      case "reader.zoomReset":
        setDisplay((d) => ({ ...d, zoom: 100 }));
        break;
    }
  }, { scopes: "reader" });

  const hlCtrl = useArticleHighlighter({
    source: "library",
    articleId: activeFile,
    enabled: true,
  });

  // EPUB reader state — the book reader renders no chrome of its own (the
  // `embedded` mode), so the desktop top bar, the mobile top bar and the
  // desktop footer all read the book's chapters/position from here. Chrome is
  // deliberately host-owned: the desktop reader keeps ONE top bar (title +
  // chapters) and the mobile reader keeps its floating pill clear of any
  // bottom bar.
  const [epubState, setEpubState] = React.useState<EpubReaderState | null>(null);
  const [epubChaptersOpen, setEpubChaptersOpen] = React.useState(false);
  const epubControls = React.useRef<EpubReaderControls | null>(null);
  const handleEpubState = React.useCallback((next: EpubReaderState) => setEpubState(next), []);
  const handleEpubChapter = React.useCallback((href: string) => {
    setEpubChaptersOpen(false);
    epubControls.current?.goto(href);
  }, []);
  const handleEpubPrev = React.useCallback(() => epubControls.current?.prev(), []);
  const handleEpubNext = React.useCallback(() => epubControls.current?.next(), []);

  // The reader reports its own state on mount; drop the previous book's so a
  // stale chapter never flashes in the header.
  React.useEffect(() => {
    setEpubState(null);
    setEpubChaptersOpen(false);
  }, [activeFile]);

  // A PDF tool in the hand holds every swipe this host owns off, the same
  // way the article highlighter does: the reader reports it, and a stroke,
  // a lasso loop or an edge pan must never dismiss the page. This host
  // never listened before, so on the iPad layout any tool could swipe the
  // whole library away mid-annotation.
  const [pdfToolArmed, setPdfToolArmed] = React.useState(false);
  React.useEffect(() => {
    if (!activeFile) setPdfToolArmed(false);
  }, [activeFile]);

  // Swipe-back gesture to navigate to Learn hub (disabled whenever an
  // article is open, or a highlighter or PDF tool is active — the
  // drag-to-select gesture of text selection must never dismiss the page).
  // Every form factor, not only mobile: framer-motion's drag stamps
  // `user-select: none` on this root, so leaving the gesture armed on
  // desktop made article text unselectable there — Copy and the
  // selection-gated Translate item could never appear (QC flows r4).
  const swipeDismissProps = useSwipeBackDismiss({
    onDismiss: () => onNavigateBack?.(),
    direction: "horizontal",
    rtl,
    disabled: !!(activeFile || activeNotion) || hlCtrl.tool !== null || pdfToolArmed,
  });

  React.useEffect(() => {
    if (isMobile && !activeFile && !activeNotion) setSidebarOpen(true);
  }, [isMobile, activeFile, activeNotion]);

  // Immersive mode: hide mobile tab bar when reading an article
  React.useEffect(() => {
    if (isMobile) {
      setImmersiveMode(!!(activeFile || activeNotion));
      return () => setImmersiveMode(false);
    }
  }, [isMobile, activeFile, activeNotion]);

  const [loading, setLoading] = React.useState(false);
  const [sidebarTab, setSidebarTab] = React.useState<SidebarTab>("toc");

  // Paint the folder tree from the manifest immediately; article metadata
  // (titles, read times) enriches the file list in the background.
  const loadLibraryData = React.useCallback((forceRefresh = false) => {
    setTreeError(false);
    if (forceRefresh) setRetryingTree(true);
    // With a catalogue already on screen, a failed refresh is a stale notice
    // over usable content — and still no error toast over the article being
    // read. Only a cold failure earns the error surface.
    const onFailure = (e: unknown, what: string) => {
      console.error(what, e);
      if (treeEmptyRef.current) {
        setTreeError(true);
        toast({ title: t("library.loadFailed"), variant: "destructive" });
      } else {
        setStaleTree(true);
      }
    };
    loadArticleTree({ force: forceRefresh })
      .then((treeData) => {
        setTree(treeData);
        treeEmptyRef.current = treeData.length === 0;
        setAllArticles(articlesFromManifestTree(treeData));
        // Resolved is not the same as fresh: the loader may have served the
        // bundled manifest after the remote one failed. Say so.
        const stale = getCategoryTreeFallback("library") !== null;
        setStaleTree(stale);
        if (forceRefresh && !stale) {
          // The server answered again: drop the article metadata walked from
          // the local tree and rebuild it from the fresh one. The manifest
          // itself is in the loader's sync cache, so this costs no refetch.
          clearArticlesCache();
          listAllArticles()
            .then(setAllArticles)
            .catch((e) => onFailure(e, "Failed to load article metadata:"));
        }
      })
      .catch((e) => onFailure(e, "Failed to load article tree:"))
      .finally(() => setRetryingTree(false));
    if (!forceRefresh) {
      listAllArticles()
        .then(setAllArticles)
        .catch((e) => onFailure(e, "Failed to load article metadata:"));
    }
  }, [toast, t]);

  React.useEffect(() => {
    loadLibraryData();
    const handler = () => loadLibraryData();
    window.addEventListener("osler-content-invalidated", handler);
    return () => window.removeEventListener("osler-content-invalidated", handler);
  }, [loadLibraryData]);

  // PDFs have their own section, so this hub browses the text articles only —
  // the same folder-preserving shape as the in-session article picker, with
  // every `.pdf` (and any folder left empty without them) pruned out.
  const visibleArticles = React.useMemo(() => textArticles(allArticles), [allArticles]);
  const displayTree = React.useMemo(
    () => buildArticleDisplayTree(withoutPdfFiles(tree), visibleArticles),
    [tree, visibleArticles],
  );

  // Load full article content when activeFile changes
  React.useEffect(() => {
    if (!activeFile) { setActiveArticle(null); setArticleError(false); return; }
    setLoading(true);
    setArticleError(false);
    loadArticleContent(activeFile)
      .then((article) => {
        setActiveArticle(article);
        // Record only a successful open, from every entry route (hub tap,
        // deep link, pack uid) — a failed/blocked article must not return
        // in "Continue where you left off".
        if (article && article.file === activeFile) libraryRecent.record(activeFile);
      })
      .catch((e) => {
        console.error("Failed to load article:", e);
        setActiveArticle(null);
        setArticleError(true);
      })
      .finally(() => setLoading(false));
  }, [activeFile, articleAttempt]);

  // Load bookmarks
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    setBookmarks(new Set(articleBookmarks.live()));
    const reload = () => setBookmarks(new Set(articleBookmarks.live()));
    window.addEventListener("osler-bookmarks-changed", reload);
    return () => window.removeEventListener("osler-bookmarks-changed", reload);
  }, []);

  // Forward a PDF link to the shelf exactly once. The reader's back (and
  // the browser's) lands back on this very URL; without the one-shot flag
  // the effect below would forward again and trap the student in the
  // reader. On the return visit the flag is consumed and the forwarding
  // param comes off the URL, leaving the Library itself.
  const forwardPdfToShelf = React.useCallback((article: string, param: "article" | "uid") => {
    const KEY = "osler:pdf-forwarded";
    if (readSession(KEY) === article) {
      removeSession(KEY);
      const url = new URL(window.location.href);
      url.searchParams.delete(param);
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      return;
    }
    writeSession(KEY, article);
    navigate("pdfs", { article });
  }, [navigate]);

  // Open initial article. A PDF belongs to the PDFs section now, so a link
  // that still points at one is forwarded there instead of opening a reader
  // this hub no longer shows.
  React.useEffect(() => {
    if (!initialArticleId) return;
    if (isPdfPath(initialArticleId)) {
      forwardPdfToShelf(initialArticleId, "article");
      return;
    }
    setActiveNotion(null);
    setActiveFile(initialArticleId);
    setSidebarOpen(false);
  }, [initialArticleId, forwardPdfToShelf]);

  // Open a library PACK (`?uid=`) — the id the content tree, the tracker and
  // the curriculum attach. A pack leaf holds one article file; open it.
  React.useEffect(() => {
    if (!initialPackUid || tree.length === 0) return;
    const node = findNodeByUid(tree, initialPackUid);
    const files = node?.files ?? [];
    const file = files.find((f) => /\.(md|html|epub)$/i.test(f));
    const pdf = files.find((f) => isPdfPath(f));
    if (!node) return;
    if (!file && pdf) {
      forwardPdfToShelf(`${node.path}${pdf}`, "uid");
      return;
    }
    if (!file) return;
    setActiveNotion(null);
    setActiveFile(`${node.path}${file}`);
    setSidebarOpen(false);
  }, [initialPackUid, tree, forwardPdfToShelf]);

  const openArticleByFile = React.useCallback((filePath: string) => {
    setActiveNotion(null);
    setActiveFile(filePath);
    setSidebarOpen(false);
    // The address bar is the share target: a reload must reopen the same
    // article and "Copy link" must point at it.
    syncUrlParam("article", filePath);
  }, []);

  const closeArticle = React.useCallback(() => {
    setActiveFile(null);
    setActiveArticle(null);
    syncUrlParam("article", null);
  }, []);

  // A Notion article is an article like any other: it opens in the
  // same reader pane (sidebar visible on desktop/iPad, NavigationStack
  // subpage on mobile), never as a full-screen overlay.
  const openNotionArticle = React.useCallback((link: NotionLink) => {
    setActiveNotion(link);
    setActiveFile(null);
    setActiveArticle(null);
    setSidebarOpen(false);
    syncUrlParam("article", null);
    syncUrlParam("uid", null);
  }, []);
  const closeNotionArticle = React.useCallback(() => setActiveNotion(null), []);
  const closeReader = React.useCallback(() => {
    closeArticle();
    setActiveNotion(null);
  }, [closeArticle]);

  const toggleBookmark = (filePath: string) => {
    // Deletion is a first-class LWW tombstone (storage layer), so an
    // un-bookmark survives cross-device sync instead of resurrecting.
    setBookmarks(new Set(articleBookmarks.toggle(filePath)));
  };

  const articleContentRef = React.useRef<HTMLDivElement>(null);

  const { theme } = useOslerTheme();

  const processedArticleHtml = React.useMemo(() => {
    if (!activeArticle) return "";
    return applyHighlightsToHtml(activeArticle.html, hlCtrl.highlights as any);
  }, [activeArticle?.html, hlCtrl.highlights, theme]);

  const [pdfDialogOpen, setPdfDialogOpen] = React.useState(false);
  const [reportOpen, setReportOpen] = React.useState(false);
  const [walkthroughOpen, setWalkthroughOpen] = React.useState(false);

  // First-time interactive tour for new users — delayed so the hub
  // entrance settles before the spotlight appears.
  React.useEffect(() => {
    if (!isWalkthroughCompleted("library")) {
      const t = setTimeout(() => setWalkthroughOpen(true), 1200);
      return () => clearTimeout(t);
    }
  }, []);

  // Tour action hook: the reader-toolbar steps teach controls that only
  // exist once an article is open — open the first markdown article for
  // them (same pattern as the QBank hub tour opening the launch dialog).
  // Idempotent: re-fires from later steps are ignored once an article is
  // open (including a deep-linked one — never navigate the user away).
  const handleWalkthroughAction = React.useCallback((action: string) => {
    if (action !== "open-sample-article" || activeFile) return;
    const sample = allArticles.find((a) => a.contentType === "md");
    if (sample) openArticleByFile(sample.file);
  }, [activeFile, allArticles, openArticleByFile]);

  const reportContext: TicketContext | undefined = activeArticle
    ? { articleTitle: activeArticle.title, articleFile: activeFile ?? activeArticle.file }
    : undefined;
  const reportDialog = (
    <ReportTicketDialog open={reportOpen} onOpenChange={setReportOpen} source="library" context={reportContext} />
  );
  const onReportProblem = React.useCallback(() => {
    haptic("light");
    setReportOpen(true);
  }, []);
  // (`toast` is declared with the tree state at the top of the component.)

  // Share / copy link — canonical deep link so the URL opens this exact
  // article (`/library?article=…`). Web Share falls back to the clipboard
  // where unavailable; cancelling the share sheet is not an error.
  const articleDeepLink = React.useCallback(
    () => absoluteDeepLink(routeFor("library", { article: activeFile ?? "" })),
    [activeFile],
  );
  const handleCopyArticleLink = React.useCallback(async () => {
    haptic("light");
    try {
      await navigator.clipboard.writeText(articleDeepLink());
      toast({ title: t("contextMenu.linkCopied") });
    } catch {
      toast({ title: t("contextMenu.actionFailed"), variant: "destructive" });
    }
  }, [articleDeepLink, toast, t]);
  const handleShareArticle = React.useCallback(async () => {
    haptic("light");
    const url = articleDeepLink();
    try {
      if (navigator.share) {
        await navigator.share({ title: activeArticle?.title ?? document.title, url });
      } else {
        await navigator.clipboard.writeText(url);
        toast({ title: t("contextMenu.linkCopied") });
      }
    } catch (err) {
      // Dismissing the share sheet throws AbortError — not a failure.
      if ((err as DOMException | undefined)?.name !== "AbortError") {
        toast({ title: t("contextMenu.actionFailed"), variant: "destructive" });
      }
    }
  }, [activeArticle, articleDeepLink, toast, t]);

  const handleExportArticlePdf = React.useCallback(async (opts: PdfExportOptions) => {
    if (!activeArticle) return;
    try {
      const doc = await generateArticlePdf({
        title: activeArticle.title,
        subtitle: activeArticle.specialty,
        author: opts.author,
        content: processedArticleHtml,
        opts,
      });
      downloadPdf(doc, activeArticle.title);
      toast({ title: t("pdf.pdfReady"), description: t("pdf.pdfReadyDesc") });
    } catch (err) {
      console.error("[osler/pdf] article export failed:", err);
      toast({ title: t("pdf.exportFailed"), description: String(err), variant: "destructive" });
      throw err;
    }
  }, [activeArticle, processedArticleHtml, toast, t]);

  // Reliable cross-platform (mouse + touch) auto-highlighting.
  //
  // We listen to `selectionchange` (debounced 350ms) instead of mouseup/
  // touchend, because `touchend` fires before iOS Safari finalises the
  // selection (the handles appear after the finger lifts), which made the
  // old 150ms-delay approach unreliable on mobile. `selectionchange` fires
  // on every selection change (mouse or touch), and the debounce ensures
  // we only act when the user has stopped adjusting — by which point the
  // selection is final.
  React.useEffect(() => {
    if (!hlCtrl.highlightMode || !activeFile) return;
    const el = articleContentRef.current;
    if (!el) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const applySelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (!el.contains(range.commonAncestorContainer)) return;

      const raw = sel.toString();
      const text = raw.trim();
      if (!text) return;

      const clonedRange = range.cloneRange();
      const headRange = document.createRange();
      headRange.selectNodeContents(el);
      headRange.setEnd(clonedRange.startContainer, clonedRange.startOffset);
      const leadingWs = raw.length - raw.trimStart().length;
      const absStart = headRange.toString().length + leadingWs;
      const absEnd = absStart + text.length;

      hlCtrl.onAdd(
        text,
        hlCtrl.highlightColor,
        absStart >= 0 ? [{ start: absStart, end: absEnd }] : [],
      );
      sel.removeAllRanges();
    };

    const onSelectionChange = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(applySelection, 350);
    };

    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [hlCtrl.highlightMode, hlCtrl.highlightColor, activeFile, hlCtrl.onAdd]);

  React.useEffect(() => {
    if (!hlCtrl.highlightMode) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") hlCtrl.setHighlightMode(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [hlCtrl.highlightMode, hlCtrl.setHighlightMode]);

  // Save-a-clip: selecting article text offers filing it as a note in the
  // article's subject, with a source link back to the article. The clip is
  // bound to the file it was selected in, so switching articles can never
  // file article A's words under article B's title and source.
  const [clip, setClip] = React.useState<{ text: string; file: string; truncated: boolean } | null>(null);
  const [clipSaving, setClipSaving] = React.useState(false);
  React.useEffect(() => {
    setClip(null);
    if (!activeFile || hlCtrl.highlightMode) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onSelection = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const sel = window.getSelection();
        const el = articleContentRef.current;
        if (!sel || sel.isCollapsed || !el || sel.rangeCount === 0 ||
            !el.contains(sel.getRangeAt(0).commonAncestorContainer)) {
          setClip(null);
          return;
        }
        const raw = sel.toString().trim();
        setClip(raw ? { text: raw.slice(0, 4000), file: activeFile, truncated: raw.length > 4000 } : null);
      }, 250);
    };
    document.addEventListener("selectionchange", onSelection);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelection);
    };
  }, [activeFile, hlCtrl.highlightMode]);

  const saveClipAsNote = React.useCallback(async () => {
    if (!clip || clipSaving || !activeFile || !activeArticle || clip.file !== activeFile) return;
    setClipSaving(true);
    haptic("light");
    const subject = activeArticle.specialty || activeFile.split("/")[0] || "";
    const source = `/library/?article=${encodeURIComponent(activeFile)}`;
    // The clip is quoted text, not authored Markdown: escape the syntax
    // that would turn a quoted `![](url)` or `<iframe>` example into a live
    // external load inside the note, and escape the title in the source
    // link so a `]` in it cannot retarget the link.
    const escapeMd = (value: string) => value.replace(/([\\`*[\]<>()!|])/g, "\\$1");
    const quoted = clip.text.split("\n").map((line) => `> ${escapeMd(line)}`).join("\n");
    const snippet = clip.text.replace(/\s+/g, " ").slice(0, 48);
    try {
      await notes.save({
        id: `clip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        title: t("library.clip.title", { title: activeArticle.title, snippet }),
        body: `${quoted}\n\n[${escapeMd(t("library.clip.source"))}: ${escapeMd(activeArticle.title)}](${source})`,
        tags: subject ? [subject] : [],
        packTitle: subject || undefined,
        engine: "library",
        itemId: activeFile,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      setClip(null);
      window.getSelection()?.removeAllRanges();
      haptic("success");
      toast({
        title: t("library.clip.saved"),
        description: clip.truncated ? t("library.clip.truncated") : undefined,
      });
    } catch {
      haptic("error");
      toast({ title: t("library.clip.failed"), variant: "destructive" });
    } finally {
      setClipSaving(false);
    }
  }, [clip, clipSaving, activeFile, activeArticle, t, toast]);

  const clipButton = clip && clip.file === activeFile ? (
    <div className="osler-float-bottom fixed inset-x-0 z-40 flex justify-center gap-2 px-4 pb-3" aria-live="polite">
      <Button
        size="lg"
        disabled={clipSaving}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => void saveClipAsNote()}
        className="shadow-e3"
      >
        <NotebookPen className="size-4 me-1.5" />
        {t(clip.truncated ? "library.clip.saveTruncated" : "library.clip.save")}
      </Button>
      <Button
        size="lg"
        variant="outline"
        aria-label={t("common.cancel")}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => { setClip(null); window.getSelection()?.removeAllRanges(); }}
        className="shadow-e3"
      >
        <BookmarkX className="size-4" />
      </Button>
    </div>
  ) : null;

  const { openLightbox } = useLightbox();

  React.useEffect(() => {
    const el = articleContentRef.current;
    if (!el) return;
    const isEraser = hlCtrl.tool === "eraser";
    el.classList.toggle("osler-hl-eraser", isEraser && !hlCtrl.highlightMode);
    if (hlCtrl.highlightMode) return;

    const handleTarget = (target: EventTarget | null, prevent: (e: Event) => void, e: Event) => {
      const t = target as HTMLElement;
      if (!t) return;
      if (t.tagName === "IMG") {
        prevent(e);
        const src = t.getAttribute("src");
        if (src) {
          openLightbox(src, t.getAttribute("alt") || "");
          return;
        }
      }
      if (!isEraser) return;
      const span = t.closest("[data-osler-hl-id]") as HTMLElement | null;
      if (span) {
        const id = span.getAttribute("data-osler-hl-id");
        if (id) {
          prevent(e);
          hlCtrl.onRemove(id);
        }
      }
    };
    const onClick = (e: MouseEvent) => handleTarget(e.target, (ev) => { ev.preventDefault(); ev.stopPropagation(); }, e);
    // Touch: handle eraser taps and image taps on touch devices. We use
    // elementFromPoint at the touch end coordinates so we get the right
    // element even if the finger moved slightly. preventDefault stops the
    // subsequent synthetic click from double-firing.
    const onTouchEnd = (e: TouchEvent) => {
      const touch = e.changedTouches[0];
      if (!touch) return;
      const t = document.elementFromPoint(touch.clientX, touch.clientY);
      if (t && (t.tagName === "IMG" || t.closest("[data-osler-hl-id]"))) {
        e.preventDefault();
        handleTarget(t, () => {}, e);
      }
    };
    el.addEventListener("click", onClick);
    el.addEventListener("touchend", onTouchEnd);
    return () => {
      el.removeEventListener("click", onClick);
      el.removeEventListener("touchend", onTouchEnd);
      el.classList.remove("osler-hl-eraser");
    };
  }, [hlCtrl.onRemove, hlCtrl.highlights, hlCtrl.highlightMode, hlCtrl.tool, openLightbox]);

  const bookmarkedArticles = React.useMemo(
    () => visibleArticles.filter((a) => bookmarks.has(a.file)),
    [bookmarks, visibleArticles]
  );

  // Next-action strip: the most recently read book, from the saved EPUB
  // positions (the only library content with a real reading position —
  // articles keep none, so the strip never promises a place it cannot
  // return to). Joined against the visible articles so a removed book
  // cannot surface as a ghost entry; reactive across position writes,
  // hydration, and sync pulls landing in the settings store.
  const [positionsTick, setPositionsTick] = React.useState(0);
  const positionsSigRef = React.useRef("");
  const activeFileRef = React.useRef(activeFile);
  activeFileRef.current = activeFile;
  React.useEffect(() => {
    // The settings event fires for every settings write — including the
    // open book's own position saves every 1.5s of reading. Only a change
    // to some *other* book's position can move the strip, so compare a
    // signature of those and skip the re-render otherwise.
    const bump = () => {
      const sig = [
        ...Object.entries(epubPositions.all())
          .filter(([file]) => file !== activeFileRef.current)
          .map(([file, p]) => `${file}:${p.updatedAt ?? 0}:${p.percent ?? ""}:${p.chapter ?? ""}`)
          .sort(),
        ...libraryRecent.list().map((entry) => `recent:${entry.file}:${entry.at}`),
      ].join("|");
      if (sig === positionsSigRef.current) return;
      positionsSigRef.current = sig;
      setPositionsTick((n) => n + 1);
    };
    bump();
    window.addEventListener("osler-settings-changed", bump);
    window.addEventListener("osler-account-scope-changed", bump);
    const unsubHydrated = storage.onHydrated(bump);
    return () => {
      window.removeEventListener("osler-settings-changed", bump);
      window.removeEventListener("osler-account-scope-changed", bump);
      unsubHydrated();
    };
  }, []);
  const resumeBook = React.useMemo(() => {
    void positionsTick;
    const byFile = new Map(visibleArticles.map((a) => [a.file, a]));
    let best: { article: ArticleMeta; percent?: number; chapter?: string; at: number } | null = null;
    for (const [file, pos] of Object.entries(epubPositions.all())) {
      const article = byFile.get(file);
      if (!article || file === activeFile) continue;
      // A finished book is not "in progress": skip it so the strip falls
      // through to the next unfinished one (legacy records carry no
      // percent and still surface).
      if (pos.percent !== undefined && pos.percent >= 100) continue;
      const at = pos.updatedAt ?? 0;
      if (!best || at > best.at) {
        best = {
          article,
          ...(pos.percent !== undefined ? { percent: pos.percent } : {}),
          ...(pos.chapter ? { chapter: pos.chapter } : {}),
          at,
        };
      }
    }
    return best;
  }, [visibleArticles, activeFile, positionsTick]);
  const resumeMeta =
    [
      resumeBook?.chapter,
      resumeBook?.percent !== undefined
        ? t("library.epub.progress", { n: resumeBook.percent })
        : undefined,
    ]
      .filter(Boolean)
      .join(" · ") || resumeBook?.article.specialty;
  const continueItems = React.useMemo(() => {
    void positionsTick;
    const byFile = new Map(visibleArticles.map((a) => [a.file, a]));
    const items: Array<{ article: ArticleMeta; percent?: number; at: number }> = [];
    if (resumeBook) items.push({ article: resumeBook.article, percent: resumeBook.percent, at: resumeBook.at });
    for (const entry of libraryRecent.list()) {
      const article = byFile.get(entry.file);
      if (!article || entry.file === activeFile) continue;
      if (items.some((item) => item.article.file === entry.file)) continue;
      items.push({ article, at: entry.at });
    }
    // Newest first across both sources: an article opened a minute ago
    // outranks a book last touched last week.
    return items.sort((a, b) => b.at - a.at).slice(0, 3);
  }, [visibleArticles, activeFile, positionsTick, resumeBook]);
  const resumeStrip = continueItems.length > 0 ? (
    <section aria-label={t("library.continue.title")} className="space-y-2">
      <SectionHeading>{t("library.continue.title")}</SectionHeading>
      {continueItems.map((item) => (
        <NextActionStrip
          key={item.article.file}
          icon={BookOpen}
          eyebrow={t(item.percent !== undefined ? "library.resume.inProgress" : "library.continue.recent")}
          title={item.article.title}
          description={item.percent === undefined ? item.article.specialty : undefined}
          descriptionClassName="text-2xs"
          progress={
            item.percent !== undefined
              ? {
                  value: item.percent,
                  label: t("library.epub.progress", { n: item.percent }),
                  detail: resumeMeta,
                }
              : undefined
          }
          actionLabel={t("library.resume.continue")}
          actionAriaLabel={t("library.resume.continueAria", { title: item.article.title })}
          actionIcon={BookOpen}
          onAction={() => openArticleByFile(item.article.file)}
        />
      ))}
    </section>
  ) : null;
  // Notion articles (official plugin, off by default): a small Notion
  // icon next to the bookmarks icon opens its page (like the bookmarks
  // page); the chunk loads only for students who installed + enabled it.
  const pluginSurfaces = usePluginSurfaces();
  const notionEnabled = pluginSurfaces.enabledPluginIds?.includes("osler.notion-library") === true;
  React.useEffect(() => {
    if (!notionEnabled && sidebarTab === "notion") setSidebarTab("toc");
    if (!notionEnabled) setActiveNotion(null);
  }, [notionEnabled, sidebarTab]);
  const notesPanel = (
    <NotesPanel open={notesOpen} boundaryOpen={notesOpen} onClose={() => setNotesOpen(false)} variant="sidebar" />
  );

  const staleBanner = staleTree ? (
    <StaleTreeBanner
      testId="library-stale-banner"
      retrying={retryingTree}
      onRetry={() => loadLibraryData(true)}
    />
  ) : null;

  // Mobile: NavigationStack with MobileHub underneath and MobileReader
  // sliding in on top when an article is open. Drag the reader back
  // (iOS-style) to close the article and return to the hub — the exact
  // same gesture as Settings, Flashcards, and QBank. The hub stays
  // mounted underneath so going back is instant (no reload).
  const mobileLayout = isMobile ? (
    <NavigationStack
      // WEBKIT-FLEX-HEIGHT FIX: flex sizing instead of `h-full`.
      className="flex-1 min-h-0"
      homeClassName=""
      subpageClassName=""
      rtl={rtl}
      home={
        <MobileHub
          tree={displayTree}
          allArticles={visibleArticles}
          bookmarks={bookmarks}
          bookmarkedArticles={bookmarkedArticles}
          activeFile={activeFile}
          treeError={treeError}
          onRetry={() => loadLibraryData()}
          onOpenArticle={openArticleByFile}
          onToggleBookmark={toggleBookmark}
          resumeStrip={resumeStrip}
          notionEnabled={notionEnabled}
          onOpenNotion={openNotionArticle}
          activeNotionId={activeNotion?.id ?? null}
          onCloseNotion={closeNotionArticle}
          staleBanner={staleBanner}
        />
      }
      subpage={
        activeNotion ? (
          <NotionReader link={activeNotion} onClose={closeNotionArticle} />
        ) : activeFile && articleError && !activeArticle ? (
          <ContentUnavailableState onRetry={() => setArticleAttempt((n) => n + 1)} />
        ) : activeFile && activeArticle ? (
          <MobileReader
            article={activeArticle}
            articlePath={activeFile ?? ""}
            isBookmarked={bookmarks.has(activeFile)}
            onToggleBookmark={() => toggleBookmark(activeFile)}
            onBack={closeArticle}
            display={display}
            onDisplayChange={updateDisplay}
            onToggleNotes={() => setNotesOpen((o) => !o)}
            loading={loading}
            articleContentRef={articleContentRef}
            processedHtml={processedArticleHtml}
            hlCtrl={hlCtrl}
            // The callbacks travel even before the first state report —
            // gating the whole object on `epubState` deadlocks the reader:
            // `onState` would stay undefined, so the state never arrives.
            epub={
              activeArticle.contentType === "epub"
                ? {
                    state: epubState,
                    onState: handleEpubState,
                    onSelectChapter: handleEpubChapter,
                    onSelectChapters: () => setEpubChaptersOpen(true),
                  }
                : null
            }
            epubControls={epubControls}
            onExportPdf={() => setPdfDialogOpen(true)}
            onReport={onReportProblem}
            onShare={handleShareArticle}
            onPdfToolArmed={setPdfToolArmed}
          />
        ) : null
      }
      onBack={closeReader}
      swipeDisabled={hlCtrl.tool !== null || pdfToolArmed}
    />
  ) : null;

  /* ── Render ─────────────────────────────────────────────────────────── */
  if (isMobile) {
    return (
      <>
        {!activeFile && <h1 className="sr-only">{t("library.title")}</h1>}
        <Motion.div
          {...swipeDismissProps}
          // Must be a flex column: the NavigationStack below is sized with
          // `flex-1 min-h-0` (see the WEBKIT-FLEX-HEIGHT fix), which only
          // computes a height inside a flex container. As a plain `h-full`
          // block the stack fell back to auto height and collapsed to 0 —
          // its `absolute inset-0` layers, and the whole hub with them.
          className="flex-1 min-h-0 w-full flex flex-col"
        >
          {mobileLayout}
        </Motion.div>
        {clipButton}
      <PdfExportDialog
          open={pdfDialogOpen}
          onOpenChange={setPdfDialogOpen}
          defaultTitle={activeArticle?.title ?? t("pdf.tpl.article")}
          defaultSubtitle={activeArticle?.specialty}
          variant="article"
          contentLang={activeArticle?.lang}
          onExport={handleExportArticlePdf}
        />
        {notesPanel}
        {activeArticle?.contentType === "epub" && epubState && (
          <EpubChaptersSheet
            data={epubState}
            fallbackTitle={activeArticle.title}
            open={epubChaptersOpen}
            onOpenChange={setEpubChaptersOpen}
            onSelect={handleEpubChapter}
          />
        )}
        {reportDialog}
        <WalkthroughDialog
          tour="library"
          open={walkthroughOpen}
          onOpenChange={setWalkthroughOpen}
          onAction={handleWalkthroughAction}
        />
      </>
    );
  }

  /* ── Desktop layout (unchanged) ─────────────────────────────────── */
  return (
    // WEBKIT-FLEX-HEIGHT FIX: flex sizing (not `h-full`) — the parent
    // (.osler-vt-content) is a flex column; a percentage height collapses
    // on older WebKit.
    <Motion.div {...swipeDismissProps} className="flex flex-1 min-h-0 w-full overflow-hidden bg-background">
      {!activeFile && <h1 className="sr-only">{t("library.title")}</h1>}
      <AnimatePresence>
        {sidebarOpen && (
          <Motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="md:hidden fixed z-40 bg-black/50 inset-0"
            onClick={() => { if (activeFile) setSidebarOpen(false); }}
          >
            <Motion.div
              initial={{ x: rtl ? 300 : -300 }}
              animate={{ x: 0 }}
              exit={{ x: rtl ? 300 : -300 }}
              transition={MOTION_SPRING.soft}
              className={cn(
                "absolute top-0 bottom-0 bg-sidebar flex flex-col safe-pt",
                "start-0",
                activeFile ? "w-80 max-w-[85vw]" : "w-full"
              )}
              onClick={(e) => e.stopPropagation()}
            >
              <SidebarContent
                tree={displayTree}
                articleCount={visibleArticles.length}
                allArticles={visibleArticles}
                activeFile={activeFile}
                onOpenArticle={openArticleByFile}
                bookmarks={bookmarks}
                onToggleBookmark={toggleBookmark}
                sidebarTab={sidebarTab}
                onTabChange={setSidebarTab}
                bookmarkedArticles={bookmarkedArticles}
                notionEnabled={notionEnabled}
                onOpenNotion={openNotionArticle}
                activeNotionId={activeNotion?.id ?? null}
                onCloseNotion={closeNotionArticle}
                fullScreen={!activeFile && !activeNotion}
                onClose={activeFile ? () => setSidebarOpen(false) : undefined}
                treeError={treeError}
                onRetry={() => loadLibraryData()}
              />
            </Motion.div>
          </Motion.div>
        )}
      </AnimatePresence>

      <aside className="hidden md:flex flex-col w-72 shrink-0 border-e border-border bg-sidebar">
        <SidebarContent
          tree={displayTree}
          articleCount={visibleArticles.length}
          allArticles={visibleArticles}
          activeFile={activeFile}
          onOpenArticle={openArticleByFile}
          bookmarks={bookmarks}
          onToggleBookmark={toggleBookmark}
          sidebarTab={sidebarTab}
          onTabChange={setSidebarTab}
          bookmarkedArticles={bookmarkedArticles}
          notionEnabled={notionEnabled}
          onOpenNotion={openNotionArticle}
          activeNotionId={activeNotion?.id ?? null}
          onCloseNotion={closeNotionArticle}
          treeError={treeError}
          onRetry={() => loadLibraryData()}
        />
      </aside>

      <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
        {staleBanner ? (
          <div className="shrink-0 px-4 pt-3 md:px-6">
            <div className="mx-auto w-full max-w-3xl">{staleBanner}</div>
          </div>
        ) : null}
        {activeNotion ? (
          <NotionReader link={activeNotion} onClose={closeNotionArticle} />
        ) : activeArticle ? (
          <>
            <ArticleHeader
              article={activeArticle}
              articlePath={activeFile ?? ""}
              isBookmarked={bookmarks.has(activeFile!)}
              onToggleBookmark={() => activeFile && toggleBookmark(activeFile)}
              display={display}
              onDisplayChange={updateDisplay}
              onToggleNotes={() => setNotesOpen((o) => !o)}
              hlCtrl={hlCtrl}
              epub={activeArticle.contentType === "epub" && epubState ? { state: epubState, onSelect: handleEpubChapter } : null}
              onExportPdf={() => setPdfDialogOpen(true)}
              onReport={onReportProblem}
              onShare={handleShareArticle}
              onCopyLink={handleCopyArticleLink}
            />
            <div
              className={cn(
                "flex-1 min-h-0 relative flex flex-col",
                // A book owns its own scroller (`.epub-container`), so the
                // desktop wrapper must NOT be scrollable — a second scroller
                // steals the gesture and kills momentum on touch devices.
                activeArticle.contentType === "epub"
                  ? "overflow-hidden"
                  : "overflow-y-auto osler-scroll osler-tabbar-pad md:pb-0",
              )}
            >
              {loading ? (
                <div className="grid min-h-0 flex-1 place-items-center" aria-hidden="true">
                  <Loader2 className="size-6 animate-spin text-muted-foreground" />
                </div>
              ) : activeArticle.contentType === "pdf" ? (
                <PdfViewer url={activeArticle.fileUrl!} title={activeArticle.title} sourcePath={activeFile ?? undefined} onBack={closeArticle} showFileActions onDrawingChange={setPdfToolArmed} />
              ) : activeArticle.contentType === "epub" ? (
                <>
                  <EpubReader
                    fileUrl={activeArticle.fileUrl!}
                    fileKey={activeFile ?? activeArticle.file}
                    title={activeArticle.title}
                    fontSize={(display.zoom / 100) * display.fontSize}
                    lineHeight={LINE_HEIGHTS[display.lineSpacing]}
                    maxWidth={display.width === "wide" ? 1200 : 768}
                    fontFamily={
                      display.fontFamily === "sans"
                        ? "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif"
                        : undefined
                    }
                    chrome="embedded"
                    onState={handleEpubState}
                    controlsRef={epubControls}
                  />
                  {epubState?.status === "ready" && (
                    <EpubChapterFooter
                      chapterLabel={epubState.chapterLabel}
                      atStart={epubState.atStart}
                      atEnd={epubState.atEnd}
                      onPrev={handleEpubPrev}
                      onNext={handleEpubNext}
                    />
                  )}
                </>
              ) : activeArticle.contentType === "html" ? (
                <div className="flex-1 flex flex-col bg-muted/20">
                  <iframe
                    srcDoc={withHtmlDocumentDirection(activeArticle.content, activeArticle.lang)}
                    sandbox={AUTHORED_FRAME_SANDBOX}
                    className="w-full flex-1 border-0 bg-background"
                    title={activeArticle.title}
                  />
                </div>
              ) : (
                <Motion.div
                  key={activeFile}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={MOTION_TRANSITION.normal}
                  className="relative"
                >
                  <MilkdownArticleView
                    markdown={activeArticle.content}
                    articleDir={articleDirOf(activeFile ?? "")}
                    highlights={hlCtrl.highlights}
                    contentRef={articleContentRef}
                    className={cn(
                      "library-article",
                      display.lineSpacing === "compact" && "osler-compact-spacing",
                      activeArticle?.lang === "ar" ? "osler-content-ar" : "osler-content-en",
                    )}
                    dir={activeArticle?.lang === "ar" ? "rtl" : "ltr"}
                    lang={activeArticle?.lang ?? "en"}
                    style={{
                      fontSize: `${(display.zoom / 100) * display.fontSize}px`,
                      lineHeight: LINE_HEIGHTS[display.lineSpacing],
                      fontFamily:
                        display.fontFamily === "sans"
                          ? "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif"
                          : undefined,
                      // Sans mode carries into headings via the CSS var
                      // (an explicit stack — CSS-wide keywords like
                      // `inherit` are invalid as custom-property values);
                      // serif mode falls back to the Playfair default.
                      "--osler-reader-heading-font":
                        display.fontFamily === "sans"
                          ? "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif"
                          : undefined,
                      maxWidth: display.width === "wide" ? "1200px" : undefined,
                    } as React.CSSProperties}
                  />
                </Motion.div>
              )}
            </div>
          </>
        ) : articleError && activeFile ? (
          <ContentUnavailableState
            className="flex-1"
            onRetry={() => setArticleAttempt((n) => n + 1)}
          />
        ) : (
          <>
            {resumeStrip && (
              <div className="shrink-0 space-y-4 px-4 pt-4 md:px-6">
                <div className="mx-auto w-full max-w-3xl space-y-4">
                  {resumeStrip}
                </div>
              </div>
            )}
            <EmptyState
              onOpen={openArticleByFile}
              allArticles={visibleArticles}
            />
          </>
        )}
      </div>
      {clipButton}
      <PdfExportDialog
        open={pdfDialogOpen}
        onOpenChange={setPdfDialogOpen}
        defaultTitle={activeArticle?.title ?? t("pdf.tpl.article")}
        defaultSubtitle={activeArticle?.specialty}
        variant="article"
        onExport={handleExportArticlePdf}
      />
      {notesPanel}
      {/* Experimental: reading annotations. Renders nothing unless the
          experiment is on for this device. */}
      <AnnotationsDock articlePath={activeFile ?? null} />
      {reportDialog}
      <WalkthroughDialog
        tour="library"
        open={walkthroughOpen}
        onOpenChange={setWalkthroughOpen}
        onAction={handleWalkthroughAction}
      />
    </Motion.div>
  );
}

/* ── Mobile Hub ──────────────────────────────────────────────────── */

function MobileHub({
  tree,
  allArticles,
  bookmarks,
  bookmarkedArticles,
  activeFile,
  treeError,
  onRetry,
  onOpenArticle,
  onToggleBookmark,
  resumeStrip,
  notionEnabled,
  onOpenNotion,
  activeNotionId,
  onCloseNotion,
  staleBanner,
}: {
  tree: ContentTreeNode[];
  allArticles: ArticleMeta[];
  bookmarks: Set<string>;
  bookmarkedArticles: ArticleMeta[];
  activeFile: string | null;
  treeError: boolean;
  onRetry: () => void;
  onOpenArticle: (file: string) => void;
  onToggleBookmark: (file: string) => void;
  /** Next-action strip for the last-read book, built by the host (it owns
   *  the positions join); rendered last, under the catalogue, on All. */
  resumeStrip?: React.ReactNode;
  /** Notion plugin installed + enabled: show its icon next to Bookmarked. */
  notionEnabled?: boolean;
  onOpenNotion: (link: NotionLink) => void;
  activeNotionId: string | null;
  onCloseNotion: () => void;
  /** Stale-list notice built by the host, rendered above the catalogue. */
  staleBanner?: React.ReactNode;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = React.useState<"all" | "bookmarked" | "notion">("all");
  // Folders start collapsed — expanding is opt-in per folder, so the hub
  // opens as a compact scan of section names instead of an endless list.
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());

  const metaByFile = React.useMemo(
    () => new Map(allArticles.map((a) => [a.file, a])),
    [allArticles],
  );

  const toggleFolder = React.useCallback((uid: string) => {
    haptic("selection");
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  }, []);

  React.useEffect(() => {
    if (!notionEnabled && filter === "notion") setFilter("all");
  }, [notionEnabled, filter]);
  const selectFilter = React.useCallback((f: "all" | "bookmarked" | "notion") => {
    haptic("selection");
    setFilter(f);
  }, []);

  return (
    <div className="osler-page">
      {/* Filter pills */}
      <div className="sticky top-0 z-10 bg-background border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-2 max-w-xl mx-auto">
          <button
            onClick={() => selectFilter("all")}
            aria-pressed={filter === "all"}
            className={cn(
              "px-3.5 py-1 min-h-9 rounded-full text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target",
              filter === "all"
                ? "bg-primary text-primary-foreground"
                : "bg-muted/60 text-muted-foreground hover:text-foreground active:bg-muted"
            )}
          >
            {t("library.all")} ({allArticles.length})
          </button>
          <button
            onClick={() => selectFilter("bookmarked")}
            aria-pressed={filter === "bookmarked"}
            className={cn(
              "px-3.5 py-1 min-h-9 rounded-full text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target",
              filter === "bookmarked"
                ? "bg-primary text-primary-foreground"
                : "bg-muted/60 text-muted-foreground hover:text-foreground active:bg-muted"
            )}
          >
            <BookmarkCheck className="size-3 inline me-1 -mt-0.5" />
            {t("library.bookmarked")} ({bookmarkedArticles.length})
          </button>
          {notionEnabled && (
            <button
              onClick={() => selectFilter("notion")}
              aria-pressed={filter === "notion"}
              aria-label={t("notionLib.title")}
              title={t("notionLib.title")}
              className={cn(
                "size-9 shrink-0 rounded-full font-serif text-sm font-bold leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target",
                filter === "notion"
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted/60 text-muted-foreground hover:text-foreground active:bg-muted"
              )}
            >
              <span aria-hidden="true">N</span>
            </button>
          )}
          <div className="flex-1" />
        </div>
      </div>

      <div className="px-4 pt-3 pb-4" data-walkthrough="library-tree">
        {staleBanner ? <div className="mb-3">{staleBanner}</div> : null}
        {filter === "all" && resumeStrip && <div className="mb-4">{resumeStrip}</div>}
        {filter === "notion" && notionEnabled ? (
          <NotionLibraryPage variant="mobile" onOpenArticle={onOpenNotion} activeId={activeNotionId} onCloseArticle={onCloseNotion} />
        ) : filter === "bookmarked" ? (
          bookmarkedArticles.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <BookOpen className="size-10 text-muted-foreground/30 mb-3" />
              <p className="text-sm text-muted-foreground">{t("library.noBookmarks")}</p>
            </div>
          ) : (
            <div className="space-y-2">
              {bookmarkedArticles.map((a) => (
                <MobileArticleRow
                  key={a.file}
                  article={a}
                  activeFile={activeFile}
                  isBookmarked={bookmarks.has(a.file)}
                  onOpenArticle={onOpenArticle}
                  onToggleBookmark={onToggleBookmark}
                />
              ))}
            </div>
          )
        ) : allArticles.length === 0 ? (
          treeError ? (
            <SharedEmptyState
              icon={BookOpen}
              title={t("library.loadFailed")}
              description={t("library.loadFailedDesc")}
              actions={
                <Button variant="outline" size="sm" onClick={() => { haptic("selection"); onRetry(); }}>
                  <RotateCcw className="size-3.5 me-1.5" />
                  {t("common.retry")}
                </Button>
              }
            />
          ) : (
            <InstanceEmptyState icon={BookOpen} title={t("library.emptyTitle")} className="py-16" />
          )
        ) : tree.length === 0 ? (
          <div className="space-y-2">
            {allArticles.map((a) => (
              <MobileArticleRow
                key={a.file}
                article={a}
                activeFile={activeFile}
                isBookmarked={bookmarks.has(a.file)}
                onOpenArticle={onOpenArticle}
                onToggleBookmark={onToggleBookmark}
              />
            ))}
          </div>
        ) : (
          <div className="space-y-2">
            {tree.map((node) => (
              <MobileTreeNode
                key={node.uid}
                node={node}
                depth={0}
                metaByFile={metaByFile}
                activeFile={activeFile}
                bookmarks={bookmarks}
                expanded={expanded}
                onToggleFolder={toggleFolder}
                onOpenArticle={onOpenArticle}
                onToggleBookmark={onToggleBookmark}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** Recursive leaf-article count for a folder node's count badge. */
function countFolderArticles(node: ContentTreeNode): number {
  if (node.items.length === 0) return 1;
  return node.items.reduce((n, child) => n + countFolderArticles(child), 0);
}
function MobileArticleRow({
  article: a,
  activeFile,
  isBookmarked,
  onOpenArticle,
  onToggleBookmark,
}: {
  article: ArticleMeta;
  activeFile: string | null;
  isBookmarked: boolean;
  onOpenArticle: (file: string) => void;
  onToggleBookmark: (file: string) => void;
}) {
  const { t, dir } = useI18n();
  return (
    // Stretched title button, not a role=button row: the row also carries
    // the cache and bookmark buttons, and a button inside a button is
    // nested interactive — Space on "Bookmark article" bubbled to the row
    // and opened the article instead of bookmarking it.
    <div
      {...ctxLinkAttrs(routeFor("library", { article: a.file }), a.title)}
      className={cn(
        "relative w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-start transition-colors cursor-pointer",
        "bg-card border border-border hover:border-primary/30 hover:bg-primary/[0.02] active:bg-muted/60 active:border-primary/40",
        a.file === activeFile && "border-primary/40 bg-primary/5",
      )}
      // Chrome follows the UI direction (see qbank PackCard); the title
      // carries the article language below.
    >
      <div className={cn(
        "size-8 rounded-md flex items-center justify-center shrink-0",
        a.contentType === "pdf"
          ? "bg-warning-soft text-warning"
          : a.contentType === "epub"
            ? "bg-info-soft text-info"
            : "bg-primary/10 text-primary-bright"
      )}>
        {a.contentType === "pdf" ? <FileText className="size-4" /> : <BookOpen className="size-4" />}
      </div>
      <div className="flex-1 min-w-0">
        <button
          type="button"
          dir="auto"
          lang={a.lang ?? undefined}
          onClick={() => onOpenArticle(a.file)}
          aria-current={a.file === activeFile ? "true" : undefined}
          className={cn("block w-full truncate text-sm font-medium text-start osler-stretched-link after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-primary/40", a.lang === "ar" && "osler-ar-text")}
          title={a.title}
        >
          {a.title}
        </button>
        <div dir={dir} className="flex items-center gap-2 text-2xs text-muted-foreground mt-0.5">
          {a.readTimeMin && (
            <span className="flex items-center gap-1">
              <Clock className="size-3" />
              {t("library.readTimeShort", { n: a.readTimeMin })}
            </span>
          )}
          {a.system && (
            <span className="truncate">{a.system}</span>
          )}
        </div>
      </div>
      <ContentCacheButton packId={`library:${a.file}`} urls={[contentFileUrl("library", a.file)]} className="relative z-10" />
      <button
        onClick={(e) => {
          e.stopPropagation();
          onToggleBookmark(a.file);
        }}
        className={cn(
          "relative z-10 size-8 rounded-lg flex items-center justify-center shrink-0 transition-colors",
          isBookmarked
            ? "text-primary-bright bg-primary/10"
            : "text-muted-foreground/40 hover:text-muted-foreground hover:bg-muted/60"
        )}
        aria-label={isBookmarked ? t("article.bookmarkRemove") : t("article.bookmarkAdd")}
      >
        {isBookmarked ? (
          <BookmarkCheck className="size-4" />
        ) : (
          <Bookmark className="size-4" />
        )}
      </button>
      <ChevronRight className="size-4 text-muted-foreground/30 shrink-0 rtl-flip-x" />
    </div>
  );
}

function MobileTreeNode({
  node,
  depth,
  metaByFile,
  activeFile,
  bookmarks,
  expanded,
  onToggleFolder,
  onOpenArticle,
  onToggleBookmark,
}: {
  node: ContentTreeNode;
  depth: number;
  metaByFile: Map<string, ArticleMeta>;
  activeFile: string | null;
  bookmarks: Set<string>;
  expanded: Set<string>;
  onToggleFolder: (uid: string) => void;
  onOpenArticle: (file: string) => void;
  onToggleBookmark: (file: string) => void;
}) {
  const { t, rtl } = useI18n();
  const regionId = `library-folder-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  // Article leaf — the same card the flat list always used, so folder
  // contents feel exactly like the hub always did.
  if (node.items.length === 0) {
    const article = metaByFile.get(node.uid) ?? { file: node.uid, title: node.title };
    return (
      <MobileArticleRow
        article={article}
        activeFile={activeFile}
        isBookmarked={bookmarks.has(article.file)}
        onOpenArticle={onOpenArticle}
        onToggleBookmark={onToggleBookmark}
      />
    );
  }

  const isCollapsed = !expanded.has(node.uid);
  const count = countFolderArticles(node);
  const countLabel = count === 1 ? t("library.oneArticle") : t("library.articlesCount", { n: count });
  return (
    <div>
      {/* Folder card — the same surface as an article row (border, card
          background, icon tile, chevron) so it reads as tappable, not as
          a section heading floating on the page background. */}
      <button
        type="button"
        onClick={() => onToggleFolder(node.uid)}
        aria-expanded={!isCollapsed}
        aria-controls={!isCollapsed ? regionId : undefined}
        aria-label={`${node.title} — ${countLabel}`}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 min-h-14 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
          "bg-card border-border hover:border-primary/30 hover:bg-primary/[0.02] active:bg-muted/60 active:border-primary/40",
          !isCollapsed && "border-primary/40 bg-primary/5",
        )}
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary-bright">
          <FolderGlyph name={node.icon} className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{node.title}</span>
          <span className="mt-0.5 block text-2xs tabular-nums text-muted-foreground">{countLabel}</span>
        </span>
        <ChevronRight
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground/40 transition-transform",
            rtl && "rtl-flip-x",
            !isCollapsed && "rotate-90",
          )}
        />
      </button>
      <AnimatePresence initial={false}>
        {!isCollapsed && (
          <Motion.div
            id={regionId}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={MOTION_TRANSITION.fast}
            className="overflow-hidden"
          >
            <div className={cn("mt-2 space-y-2", depth > 0 && "ms-2 border-s border-border ps-3")}>
              {node.items.map((child) => (
                <MobileTreeNode
                  key={child.uid}
                  node={child}
                  depth={depth + 1}
                  metaByFile={metaByFile}
                  activeFile={activeFile}
                  bookmarks={bookmarks}
                  expanded={expanded}
                  onToggleFolder={onToggleFolder}
                  onOpenArticle={onOpenArticle}
                  onToggleBookmark={onToggleBookmark}
                />
              ))}
            </div>
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function MobileReader({
  article,
  articlePath,
  isBookmarked,
  onToggleBookmark,
  onBack,
  display,
  onDisplayChange,
  onToggleNotes,
  loading,
  articleContentRef,
  processedHtml,
  hlCtrl,
  epub,
  epubControls,
  onExportPdf,
  onReport,
  onShare,
  onPdfToolArmed,
}: {
  article: Article;
  articlePath: string;
  isBookmarked: boolean;
  onToggleBookmark: () => void;
  onBack: () => void;
  display: ReaderDisplayPrefs;
  onDisplayChange: (patch: Partial<ReaderDisplayPrefs>) => void;
  onToggleNotes: () => void;
  loading: boolean;
  articleContentRef: React.RefObject<HTMLDivElement | null>;
  processedHtml: string;
  hlCtrl: ReturnType<typeof useArticleHighlighter>;
  /** Book chrome: the EPUB reader reports its chapters/position here so the
   *  mobile pill can offer chapter navigation without a second bar. `state`
   *  is null until the reader's first report — the callbacks are always
   *  present so the report can happen at all. */
  epub: {
    state: EpubReaderState | null;
    onState: (state: EpubReaderState) => void;
    onSelectChapter: (href: string) => void;
    onSelectChapters: () => void;
  } | null;
  epubControls: React.RefObject<EpubReaderControls | null>;
  onExportPdf: () => void;
  onReport: () => void;
  onShare: () => void;
  /** A PDF tool is armed: the parent stack holds its swipe-back off. */
  onPdfToolArmed: (armed: boolean) => void;
}) {
  const { t, rtl } = useI18n();
  // NOTE: The swipe-to-go-back gesture is now handled by the parent
  // NavigationStack (which wraps MobileReader as its subpage). MobileReader
  // itself no longer needs its own edge-swipe ref — the NavigationStack's
  // topmost subpage is draggable via the shared useSwipeBackDismiss hook.
  // The `rtl` prop is also no longer needed here since the parent passes
  // it to NavigationStack directly.

  // All reader actions live in the floating bottom toolbar; the top bar
  // stays title-only. The toolbar hides on scroll down and returns on
  // scroll up through the shared hide-on-scroll controller — as fixed
  // chrome it reclaims no layout space (reservePx 0).
  const toolbarHidden = useHideOnScroll(articlePath, { reservePx: 0 });
  const toolbarBtn =
    "size-9 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors";

  return (
    <div className="absolute inset-0 bg-background flex flex-col">
      {/* Top bar — title only; every action moved to the floating toolbar.
          No safe-pt here: on phones this page is absolute inside main (which
          pads the top inset for it), and on md+ it sits below the desktop
          header (which owns the inset itself) — either way a second inset
          would double-count and leave a dead gap above the title on
          inset tablets/phones. */}
      <header className="shrink-0 border-b border-border bg-card backdrop-blur-sm relative z-20">
        <div className="flex items-center gap-2 px-3 h-12">
          <button
            onClick={onBack}
            className="size-9 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 active:bg-muted/80 transition-colors -ms-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95"
            aria-label={t("library.backToLibrary")}
          >
            <ArrowLeft className="size-4 rtl-flip-x" />
          </button>

          <div className="flex-1 min-w-0">
            <h1 className="truncate text-sm font-semibold" title={article.title}>{article.title}</h1>
            <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
              <span className="truncate">
                {article.contentType === "epub" && epub?.state ? epub.state.chapterLabel : article.specialty}
              </span>
              {article.contentType !== "epub" && article.readTimeMin && (
                <>
                  <span className="opacity-40">&middot;</span>
                  <span className="flex items-center gap-0.5">
                    <Clock className="size-2.5" />
                    {t("library.readTimeShort", { n: article.readTimeMin })}
                  </span>
                </>
              )}
            </div>
          </div>

          {article.contentType === "epub" && epub?.state && (
            <div className="flex items-center shrink-0 -me-1">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => epubControls.current?.prev()}
                disabled={epub.state.atStart}
                aria-label={t("library.epub.prev")}
              >
                <ChevronLeft className={cn("size-4", rtl && "rtl-flip-x")} />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => epubControls.current?.next()}
                disabled={epub.state.atEnd}
                aria-label={t("library.epub.next")}
              >
                <ChevronRight className={cn("size-4", rtl && "rtl-flip-x")} />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={epub.onSelectChapters}
                aria-label={t("library.epub.chapters")}
              >
                <List className="size-4" />
              </Button>
            </div>
          )}
        </div>
      </header>

      {/* Content — `osler-page` puts the scroller on the shared hide-on-scroll
          controller; the bottom padding clears the floating toolbar (plus the
          safe area) so the pill never covers the end of the article. A book
          owns its own scroller (`.epub-container`), so the wrapper must NOT be
          scrollable — a second scroller steals the gesture on touch. It also
          skips the clearance padding: the book renders no in-flow footer (its
          progress hairline lives inside the reader), so padding would just
          float the stage 84px above the screen edge. */}
      <div
        className={cn(
          "flex-1 min-h-0 flex flex-col",
          article.contentType === "epub" ? "relative overflow-hidden" : "osler-page osler-scroll",
        )}
        style={{
          touchAction: "pan-y",
          ...(article.contentType === "epub"
            ? null
            : { paddingBottom: "calc(min(env(safe-area-inset-bottom, 0px), 2.5rem) + 5.25rem)" }),
        }}
      >
        {loading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
          </div>
        ) : article.contentType === "pdf" ? (
          <PdfViewer url={article.fileUrl!} title={article.title} sourcePath={articlePath} onBack={onBack} showFileActions onDrawingChange={onPdfToolArmed} />
        ) : article.contentType === "epub" ? (
          <EpubReader
            fileUrl={article.fileUrl!}
            fileKey={articlePath}
            title={article.title}
            fontSize={(display.zoom / 100) * display.fontSize}
            lineHeight={LINE_HEIGHTS[display.lineSpacing]}
            maxWidth={display.width === "wide" ? 1200 : 768}
            fontFamily={
              display.fontFamily === "sans"
                ? "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif"
                : undefined
            }
            chrome="embedded"
            onState={epub?.onState}
            controlsRef={epubControls}
          />
        ) : article.contentType === "html" ? (
          <div className="flex-1 flex flex-col bg-muted/20">
            <iframe
              srcDoc={withHtmlDocumentDirection(article.content, article.lang)}
              sandbox={AUTHORED_FRAME_SANDBOX}
              className="w-full flex-1 border-0 bg-background"
              title={article.title}
            />
          </div>
        ) : (
          <Motion.div
            key={article.file}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={MOTION_TRANSITION.normal}
            className="py-5"
          >
            {/* The title lives only in the top bar (loaded from metadata),
                mirroring the desktop reader — no duplicate h1 in the body. */}
            <MilkdownArticleView
              markdown={article.content}
              articleDir={articleDirOf(articlePath)}
              highlights={hlCtrl.highlights}
              contentRef={articleContentRef}
              className={cn(
                "library-article px-4",
                display.lineSpacing === "compact" && "osler-compact-spacing",
                article.lang === "ar" ? "osler-content-ar" : "osler-content-en",
              )}
              dir={article.lang === "ar" ? "rtl" : "ltr"}
              lang={article.lang ?? "en"}
              style={{
                fontSize: `${(display.zoom / 100) * display.fontSize}px`,
                lineHeight: LINE_HEIGHTS[display.lineSpacing],
                fontFamily:
                  display.fontFamily === "sans"
                    ? "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif"
                    : undefined,
                "--osler-reader-heading-font":
                  display.fontFamily === "sans"
                    ? "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif"
                    : undefined,
              } as React.CSSProperties}
            />
          </Motion.div>
        )}
      </div>

      {/* Floating reader toolbar — every action in one thumb-reachable pill
          while the top bar stays title-only. Slides away on scroll down and
          returns on scroll up (the platform-standard reading pattern); the
          outer frame only centers, so the pill's enter/exit transform never
          fights the centering. */}
      <AnimatePresence>
        {!toolbarHidden && (
          <Motion.div
            initial={{ y: 64, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 64, opacity: 0 }}
            transition={MOTION_TRANSITION.quick}
            className="fixed inset-x-0 bottom-[calc(min(var(--osler-bottom-inset,0px),2.5rem)+0.625rem)] z-30 flex justify-center pointer-events-none"
          >
            <nav
              aria-label={t("library.readerToolbar")}
              className="pointer-events-auto flex items-center gap-0.5 rounded-full border border-border bg-card/95 backdrop-blur-md shadow-e3 p-1"
            >
              <div data-walkthrough="library-display">
                <DisplayMenu display={display} onChange={onDisplayChange} buttonClassName={toolbarBtn} />
              </div>

              <div data-walkthrough="library-tools">
                <HighlighterToolbar
                  control={
                    article.contentType === "epub" && epub?.state
                      ? epub.state.highlight
                      : {
                          tool: hlCtrl.tool,
                          color: hlCtrl.color,
                          count: hlCtrl.highlights.length,
                          onToolChange: hlCtrl.setTool,
                          onColorChange: hlCtrl.setColor,
                          onClearAll: hlCtrl.clearAll,
                        }
                  }
                />
              </div>

              <button onClick={onShare} className={toolbarBtn} title={t("contextMenu.share")} aria-label={t("contextMenu.share")}>
                <Share2 className="size-4" />
              </button>

              <button onClick={onToggleNotes} className={toolbarBtn} title={t("qbank.notes.title")} aria-label={t("qbank.notes.title")}>
                <NotebookPen className="size-4" />
              </button>

              {article.contentType === "md" && (
                <button data-walkthrough="library-export" onClick={onExportPdf} className={toolbarBtn} title={t("pdf.exportResults")} aria-label={t("pdf.exportResults")}>
                  <Printer className="size-4" />
                </button>
              )}

              {article.fileUrl && article.contentType === "pdf" && (
                <a
                  href={article.fileUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={toolbarBtn}
                  title={t("library.pdfOpen")}
                  aria-label={t("library.pdfOpen")}
                >
                  <ExternalLink className="size-4" />
                </a>
              )}

              <button data-walkthrough="library-reporting" onClick={onReport} className={toolbarBtn} title={t("support.reportProblem")} aria-label={t("support.reportProblem")}>
                <MessageSquareWarning className="size-4" />
              </button>

              <PluginActionMenu
                surface="lesson"
                placement="top"
                buttonClassName="rounded-full"
                context={{ articleRef: articlePath ? encodeURIComponent(articlePath) : undefined }}
              />

              <button
                data-walkthrough="library-bookmark"
                onClick={onToggleBookmark}
                className={cn(
                  "size-9 rounded-full flex items-center justify-center transition-colors",
                  isBookmarked
                    ? "text-primary-bright bg-primary/15 hover:bg-primary/25"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
                )}
                title={isBookmarked ? t("article.bookmarkRemove") : t("article.bookmarkAdd")}
                aria-label={isBookmarked ? t("article.bookmarkRemove") : t("article.bookmarkAdd")}
                aria-pressed={isBookmarked}
              >
                {isBookmarked ? <BookmarkCheck className="size-4" /> : <Bookmark className="size-4" />}
              </button>
            </nav>
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ── Sidebar ─────────────────────────────────────────────────────── */

function SidebarContent({
  tree,
  articleCount,
  allArticles,
  activeFile,
  onOpenArticle,
  bookmarks,
  onToggleBookmark,
  sidebarTab,
  onTabChange,
  bookmarkedArticles,
  notionEnabled,
  onOpenNotion,
  activeNotionId,
  onCloseNotion,
  fullScreen,
  onClose,
  treeError,
  onRetry,
}: {
  tree: ContentTreeNode[];
  articleCount: number;
  allArticles: ArticleMeta[];
  activeFile: string | null;
  onOpenArticle: (file: string) => void;
  bookmarks: Set<string>;
  onToggleBookmark: (file: string) => void;
  sidebarTab: SidebarTab;
  onTabChange: (t: SidebarTab) => void;
  bookmarkedArticles: ArticleMeta[];
  /** Notion plugin installed + enabled: icon next to the bookmarks icon. */
  notionEnabled?: boolean;
  onOpenNotion: (link: NotionLink) => void;
  activeNotionId: string | null;
  onCloseNotion: () => void;
  fullScreen?: boolean;
  onClose?: () => void;
  treeError: boolean;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0` instead of `h-full` — the
    // sidebar is a flex item whose height is only definite per CSS Flexbox
    // §9.9.4 while it clips or is stretched by a definite ancestor; relying on
    // the percentage collapses to 0 on Safari <= 17.x.
    <div className="flex flex-col flex-1 min-h-0">
      <div className="px-3 pt-3 pb-2 border-b border-border space-y-2">
        {fullScreen && (
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold">{t("library.chooseArticle")}</span>
            {onClose && (
              <button
                onClick={onClose}
                className="size-8 -me-1 rounded-lg flex items-center justify-center text-muted-foreground hover:bg-muted/60 active:bg-muted/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95"
                aria-label={t("common.close")}
              >
                <ChevronRight className="size-4 rtl-flip-x" />
              </button>
            )}
          </div>
        )}
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
            <BookOpen className="size-3.5" />
            {t("library.title")}
          </h2>
          <div className="flex items-center gap-0.5" data-walkthrough="library-tabs">
            <button
              onClick={() => onTabChange("toc")}
              className={cn(
                "size-8 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target",
                sidebarTab === "toc"
                  ? "bg-primary/15 text-primary-bright"
                  : "text-muted-foreground hover:bg-muted/60 active:bg-muted/80"
              )}
              title={t("library.tableOfContents")}
              aria-label={t("library.tableOfContents")}
              aria-pressed={sidebarTab === "toc"}
            >
              <List className="size-3.5" />
            </button>
            <button
              onClick={() => onTabChange("bookmarks")}
              className={cn(
                "size-8 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target",
                sidebarTab === "bookmarks"
                  ? "bg-primary/15 text-primary-bright"
                  : "text-muted-foreground hover:bg-muted/60 active:bg-muted/80"
              )}
              title={t("library.bookmarks")}
              aria-label={t("library.bookmarks")}
              aria-pressed={sidebarTab === "bookmarks"}
            >
              <Bookmark className="size-3.5" />
            </button>
            {notionEnabled && (
              <button
                onClick={() => onTabChange("notion")}
                className={cn(
                  "size-8 rounded-md flex items-center justify-center font-serif text-xs font-bold leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target",
                  sidebarTab === "notion"
                    ? "bg-primary/15 text-primary-bright"
                    : "text-muted-foreground hover:bg-muted/60 active:bg-muted/80"
                )}
                title={t("notionLib.title")}
                aria-label={t("notionLib.title")}
                aria-pressed={sidebarTab === "notion"}
              >
                <span aria-hidden="true">N</span>
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto osler-scroll p-2 space-y-0.5 osler-tabbar-pad md:pb-2" data-walkthrough="library-tree">
        {treeError && (
          <div className="mx-0 mt-0 mb-1.5 rounded-lg border border-destructive/30 bg-destructive-soft px-3 py-2.5 text-center">
            <p className="text-xs font-medium text-destructive">{t("library.loadFailed")}</p>
            <Button
              size="sm"
              variant="outline"
              className="mt-2 h-7 text-xs"
              onClick={() => { haptic("selection"); onRetry(); }}
            >
              <RotateCcw className="size-3.5 me-1.5" />
              {t("common.retry")}
            </Button>
          </div>
        )}
        {sidebarTab === "notion" && notionEnabled ? (
          <NotionLibraryPage variant="sidebar" onOpenArticle={onOpenNotion} activeId={activeNotionId} onCloseArticle={onCloseNotion} />
        ) : sidebarTab === "bookmarks" && bookmarkedArticles.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <BookmarkX className="size-8 text-muted-foreground/40 mb-2" />
            <p className="text-xs text-muted-foreground">{t("library.noBookmarksYet")}</p>
            <p className="text-2xs text-muted-foreground/60 mt-1">
              {t("library.bookmarkHint")}
            </p>
          </div>
        ) : sidebarTab === "bookmarks" ? (
          <div className="space-y-0.5">
            {bookmarkedArticles.map((a) => (
              <button
                key={a.file}
                onClick={() => { haptic("light"); onOpenArticle(a.file); }}
                {...ctxLinkAttrs(routeFor("library", { article: a.file }), a.title)}
                className={cn(
                  "w-full flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm transition-colors text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                  "hover:bg-muted/60 active:bg-muted/80",
                  a.file === activeFile && "bg-primary/10 text-foreground font-medium"
                )}
              >
                <BookOpen className={cn("size-3.5 shrink-0", a.file === activeFile ? "text-primary" : "text-muted-foreground")} />
                <span className="flex-1 truncate" title={a.title}>{a.title}</span>
                <BookmarkCheck className="size-3 text-primary shrink-0" />
              </button>
            ))}
          </div>
        ) : (
          <FolderTreeNav
            tree={tree}
            selected={activeFile}
            onSelect={(node) => { haptic("light"); onOpenArticle(node.uid); }}
          />
        )}
      </div>

      <div className="px-3 py-2 border-t border-border text-2xs text-muted-foreground flex items-center justify-between">
        <span>{t("library.articlesCount", { n: articleCount })}</span>
        <span>{t("library.bookmarkedCount", { n: bookmarks.size })}</span>
      </div>
    </div>
  );
}

/* ── Unified display menu ────────────────────────────────────────── */
/* One popover for everything that shapes the article reading surface:
 * text size, zoom, typeface, line spacing and reading width. */

function MenuLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
      {children}
    </div>
  );
}

function StepperButton({
  onClick,
  disabled,
  children,
  label,
}: {
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="size-7 rounded-md bg-muted hover:bg-muted/70 active:bg-muted/60 disabled:opacity-40 flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95"
      aria-label={label}
      title={label}
    >
      {children}
    </button>
  );
}

function DisplayPills<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
  label: string;
}) {
  return (
    <div className="flex gap-1" role="radiogroup" aria-label={label} onKeyDown={rovingKeyDown('[role="radio"]')}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          tabIndex={value === opt.value ? 0 : -1}
          onClick={() => {
            if (opt.value === value) return;
            haptic("selection");
            onChange(opt.value);
          }}
          className={cn(
            "flex-1 h-7 rounded-md text-xs font-medium transition-colors",
            value === opt.value
              ? "bg-primary/15 text-primary-bright border border-primary/30"
              : "bg-muted/60 text-muted-foreground hover:text-foreground border border-transparent",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function DisplayMenu({
  display,
  onChange,
  buttonClassName = "osler-icon-btn size-8",
}: {
  display: ReaderDisplayPrefs;
  onChange: (patch: Partial<ReaderDisplayPrefs>) => void;
  /** Button styling override (mobile header uses a larger touch target). */
  buttonClassName?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const { t, lang } = useI18n();
  // Reading width is a desktop-only control — on phones the column is the
  // viewport, so the option does nothing.
  const isMobile = useIsMobile();

  // Radix Popover portals the panel to <body>, so it escapes the header's
  // backdrop-blur stacking context — the article body can no longer paint
  // over the menu (the old absolute-positioned panel sat underneath it).
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          onClick={() => haptic("selection")}
          className={buttonClassName}
          title={t("library.display")}
          aria-label={t("library.display")}
          aria-expanded={open}
        >
          <Type className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-64 space-y-3.5 rounded-xl p-3.5"
        // modal-a11y-ok: a Radix popover, which owns its own focus management.
        role="dialog"
        aria-label={t("library.display")}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Text size */}
        <div className="space-y-1.5">
          <MenuLabel>{t("library.fontSize")}</MenuLabel>
          <div className="flex items-center gap-2">
            <StepperButton
              onClick={() => { haptic("selection"); onChange({ fontSize: Math.max(12, display.fontSize - 1) }); }}
              disabled={display.fontSize <= 12}
              label={t("library.textSizeDecrease")}
            >
              <Minus className="size-3.5" />
            </StepperButton>
            <span className="text-xs font-mono tabular-nums flex-1 text-center">
              {display.fontSize}px
            </span>
            <StepperButton
              onClick={() => { haptic("selection"); onChange({ fontSize: Math.min(22, display.fontSize + 1) }); }}
              disabled={display.fontSize >= 22}
              label={t("library.textSizeIncrease")}
            >
              <PlusIcon className="size-3.5" />
            </StepperButton>
          </div>
        </div>

        {/* Zoom */}
        <div className="space-y-1.5">
          <MenuLabel>{t("library.zoom")}</MenuLabel>
          <div className="flex items-center gap-2">
            <StepperButton
              onClick={() => { haptic("selection"); onChange({ zoom: Math.max(80, display.zoom - 10) }); }}
              disabled={display.zoom <= 80}
              label={t("library.zoomOut")}
            >
              <ZoomOut className="size-3.5" />
            </StepperButton>
            <button
              type="button"
              onClick={() => { haptic("selection"); onChange({ zoom: 100 }); }}
              disabled={display.zoom === 100}
              className="flex-1 h-7 rounded-md text-xs font-mono tabular-nums hover:bg-muted text-muted-foreground hover:text-foreground transition-colors disabled:hover:bg-transparent"
              title={t("library.zoomReset")}
            >
              {formatPercent(lang, display.zoom)}
            </button>
            <StepperButton
              onClick={() => { haptic("selection"); onChange({ zoom: Math.min(140, display.zoom + 10) }); }}
              disabled={display.zoom >= 140}
              label={t("library.zoomIn")}
            >
              <ZoomIn className="size-3.5" />
            </StepperButton>
          </div>
        </div>

        {/* Typeface */}
        <div className="space-y-1.5">
          <MenuLabel>{t("library.fontFamily")}</MenuLabel>
          <DisplayPills
            label={t("library.fontFamily")}
            value={display.fontFamily}
            onChange={(v) => onChange({ fontFamily: v })}
            options={[
              { value: "serif" as const, label: t("library.fontSerif") },
              { value: "sans" as const, label: t("library.fontSans") },
            ]}
          />
        </div>

        {/* Line spacing */}
        <div className="space-y-1.5">
          <MenuLabel>{t("library.lineSpacing")}</MenuLabel>
          <DisplayPills
            label={t("library.lineSpacing")}
            value={display.lineSpacing}
            onChange={(v) => onChange({ lineSpacing: v })}
            options={[
              { value: "compact" as const, label: t("library.lineSpacing.compact") },
              { value: "cozy" as const, label: t("library.lineSpacing.cozy") },
              { value: "relaxed" as const, label: t("library.lineSpacing.relaxed") },
            ]}
          />
        </div>

        {/* Reading width — desktop only (on phones the column is the viewport) */}
        {!isMobile && (
          <div className="space-y-1.5">
            <MenuLabel>{t("library.readingWidth")}</MenuLabel>
            <DisplayPills
              label={t("library.readingWidth")}
              value={display.width}
              onChange={(v) => onChange({ width: v })}
              options={[
                { value: "normal" as const, label: t("library.readingWidth.normal") },
                { value: "wide" as const, label: t("library.readingWidth.wide") },
              ]}
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function ArticleHeader({
  article,
  articlePath,
  isBookmarked,
  onToggleBookmark,
  display,
  onDisplayChange,
  onToggleNotes,
  hlCtrl,
  epub,
  onExportPdf,
  onReport,
  onShare,
  onCopyLink,
}: {
  article: Article;
  articlePath: string;
  isBookmarked: boolean;
  onToggleBookmark: () => void;
  display: ReaderDisplayPrefs;
  onDisplayChange: (patch: Partial<ReaderDisplayPrefs>) => void;
  onToggleNotes: () => void;
  hlCtrl: ReturnType<typeof useArticleHighlighter>;
  /** Book chrome: the EPUB reader reports its chapters/position here so the
   *  title and the chapter menu live in one bar instead of stacking two. */
  epub: { state: EpubReaderState; onSelect: (href: string) => void } | null;
  onExportPdf: () => void;
  onReport: () => void;
  onShare: () => void;
  onCopyLink: () => void;
}) {
  const { t } = useI18n();

  const isBook = article.contentType === "epub";
  const canHighlight = article.contentType === "md" || isBook;

  return (
    <header className={cn("shrink-0 flex items-center px-3 sm:px-4 gap-2 border-b border-border bg-card/60 backdrop-blur-md relative z-20", article.contentType === "pdf" ? "osler-wco-bar osler-titlebar-safe-x osler-titlebar-pt h-[calc(3rem+var(--osler-top-inset,0px))]" : "h-12")}>
      {/* Inset ownership: md/epub/html sit BELOW the app-shell header, which
          already owns the status-bar inset + caption column — folding again
          left a dead notch strip (Eyad's iPad screenshot). PDF is the
          exception: PdfViewer sets immersive on every form factor, hiding
          the shell, so this bar IS the top owner and must fold. */}
      <div className="flex-1 min-w-0">
        {isBook ? (
          // Books render no in-body h1 (the reader owns the stage), so the
          // toolbar carries the title — same two-line pattern as the mobile
          // reader header, with the live chapter underneath when known.
          <>
            <div className="text-sm font-semibold leading-tight truncate">{article.title}</div>
            <div className="text-2xs leading-tight text-muted-foreground truncate">
              {epub ? epub.state.chapterLabel : article.specialty}
            </div>
          </>
        ) : (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium">{article.specialty}</span>
            {article.system && (
              <>
                <ChevronRight className="size-3 opacity-50 rtl-flip-x" />
                <span className="truncate">{article.system}</span>
              </>
            )}
          </div>
        )}
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {article.readTimeMin && (
          <div className="flex items-center gap-1 text-xs text-muted-foreground me-2">
            <Clock className="size-3.5" />
            <span>{t("library.readTimeShort", { n: article.readTimeMin })}</span>
          </div>
        )}

        {isBook && epub && (
          <EpubChaptersPopover data={epub.state} fallbackTitle={article.title} onSelect={epub.onSelect} />
        )}

        {canHighlight && (
          <>
            <div data-walkthrough="library-display">
              <DisplayMenu display={display} onChange={onDisplayChange} />
            </div>

            <div data-walkthrough="library-tools">
              <HighlighterToolbar
                control={
                  isBook && epub
                    ? epub.state.highlight
                    : {
                        tool: hlCtrl.tool,
                        color: hlCtrl.color,
                        count: hlCtrl.highlights.length,
                        onToolChange: hlCtrl.setTool,
                        onColorChange: hlCtrl.setColor,
                        onClearAll: hlCtrl.clearAll,
                      }
                }
              />
            </div>
          </>
        )}

        <button
          onClick={onShare}
          className="osler-icon-btn size-8"
          title={t("contextMenu.share")}
          aria-label={t("contextMenu.share")}
        >
          <Share2 className="size-4" />
        </button>

        <button
          onClick={onCopyLink}
          className="osler-icon-btn size-8"
          title={t("contextMenu.copyLink")}
          aria-label={t("contextMenu.copyLink")}
        >
          <Link2 className="size-4" />
        </button>

        <button
          onClick={onToggleNotes}
          className="osler-icon-btn size-8"
          title={t("qbank.notes.title")}
          aria-label={t("qbank.notes.title")}
        >
          <NotebookPen className="size-4" />
        </button>

        {article.contentType === "md" && (
          <button
            data-walkthrough="library-export"
            onClick={onExportPdf}
            className="osler-icon-btn size-9 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors"
            title={t("pdf.exportResults")}
          >
            <Printer className="size-4" />
          </button>
        )}

        {article.fileUrl && article.contentType === "pdf" && (
          <a
            href={article.fileUrl}
            target="_blank"
            rel="noreferrer"
            className="osler-icon-btn size-9 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors"
            title={t("library.pdfOpen")}
          >
            <ExternalLink className="size-4" />
          </a>
        )}

        <button
          data-walkthrough="library-reporting"
          onClick={onReport}
          className="osler-icon-btn size-8"
          title={t("support.reportProblem")}
          aria-label={t("support.reportProblem")}
        >
          <MessageSquareWarning className="size-4" />
        </button>

        <PluginActionMenu
          surface="lesson"
          context={{ articleRef: articlePath ? encodeURIComponent(articlePath) : undefined }}
        />

        <button
          data-walkthrough="library-bookmark"
          onClick={onToggleBookmark}
          className={cn(
            "size-9 rounded-md flex items-center justify-center transition-colors shrink-0",
            isBookmarked
              ? "text-primary-bright bg-primary/10 hover:bg-primary/15"
              : "text-muted-foreground hover:bg-muted/60"
          )}
          title={isBookmarked ? "Remove bookmark" : "Bookmark article"}
        >
          {isBookmarked ? (
            <BookmarkCheck className="size-4" />
          ) : (
            <Bookmark className="size-4" />
          )}
        </button>
      </div>
    </header>
  );
}

/* ── Empty State ──────────────────────────────────────────────────── */
/* Composes the shared `EmptyState` primitive (icon + title + body +
 * staggered entrance, same as QBank/Flashcards) and adds a Library-specific
 * "popular articles" quick-open grid via the `actions` slot, per the
 * roadmap's rule that product-specific compositions extend the shared
 * primitive rather than re-implementing it locally. */

function EmptyState({
  onOpen,
  allArticles,
}: {
  onOpen: (file: string) => void;
  allArticles: ArticleMeta[];
}) {
  const { t } = useI18n();
  const popular = allArticles.slice(0, 6);
  if (allArticles.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center">
        <InstanceEmptyState icon={LibraryIcon} title={t("library.emptyTitle")} />
      </div>
    );
  }
  return (
    <div className="flex-1 flex flex-col items-center justify-center">
      <SharedEmptyState
        icon={LibraryIcon}
        title={t("library.emptyTitle")}
        description={t("library.emptyDesc")}
        actions={
          popular.length > 0 && (
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2 max-w-lg">
              {popular.map((a) => (
                <button
                  key={a.file}
                  onClick={() => onOpen(a.file)}
                  className="text-start text-xs px-3 py-2 rounded-md border border-border bg-card hover:border-primary/40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <div dir="auto" className="truncate font-medium" title={a.title}>{a.title}</div>
                  <div dir="auto" className="text-muted-foreground text-2xs mt-0.5">
                    <bdi>{a.specialty}</bdi>{a.readTimeMin ? <> &middot; <bdi>{t("library.readTimeShort", { n: a.readTimeMin })}</bdi></> : null}
                  </div>
                </button>
              ))}
            </div>
          )
        }
      />
    </div>
  );
}
