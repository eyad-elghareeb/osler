"use client";

import { hasModalAbove, useEscapeLayer } from "@/lib/osler/escape-stack";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import * as React from "react";
import dynamic from "next/dynamic";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { withChunkBoundary } from "@/components/osler/lazy-tools";
import { m as Motion, AnimatePresence } from "framer-motion";
import { BookOpen, X, Clock, ChevronRight, Bookmark, BookmarkCheck } from "lucide-react";
import {
  loadArticleContent,
  listAllArticles,
  articleDirOf,
  withHtmlDocumentDirection,
  type Article,
  type ArticleMeta,
} from "@/lib/osler/articles";
import { cn } from "@/lib/utils";
import { useArticleHighlighter } from "@/hooks/use-article-highlighter";
// Split with the library reader (see library.tsx) — shares the same chunk.
const MilkdownArticleView = withChunkBoundary(dynamic(
  () => resilientImport(() => import("./milkdown-article-view").then((m) => ({ default: m.MilkdownArticleView }))),
  {
    ssr: false,
    loading: () => (
      <div className="library-article p-8 max-w-[920px] mx-auto flex flex-col gap-4">
        <div className="osler-skeleton h-8 w-2/3" />
        <div className="osler-skeleton h-4 w-1/3" />
        <div className="osler-skeleton h-4 w-full" />
        <div className="osler-skeleton h-4 w-full" />
        <div className="osler-skeleton h-4 w-5/6" />
      </div>
    ),
  },
));
import { PdfViewer } from "./pdf-viewer";
// Split like the library reader — the epubjs chunk loads only when a book opens.
const EpubReader = withChunkBoundary(dynamic(
  () => resilientImport(() => import("./epub-reader").then((m) => ({ default: m.EpubReader }))),
  { ssr: false, loading: () => null },
));
import { setArticleViewContext, clearArticleViewContext } from "@/lib/osler/article-view-registry";
import { routeFor } from "@/lib/osler/navigation";
import { articleBookmarks } from "@/lib/osler/storage";
import { useI18n } from "@/components/osler/i18n-provider";
import { HighlighterToolbar } from "./highlighter-toolbar";
import { usePlatform } from "@/hooks/use-platform";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";
import { AUTHORED_FRAME_SANDBOX } from "@/lib/osler/frame-sandbox";
import { toast } from "@/hooks/use-toast";
import { PluginActionMenu } from "@plugins/_host/action-menu";


interface FloatingArticleModalProps {
  articleId: string | null;
  onClose: () => void;
  onOpenArticle?: (id: string) => void;
}

export function FloatingArticleModal({
  articleId,
  onClose,
  onOpenArticle,
}: FloatingArticleModalProps) {
  const [activeId, setActiveId] = React.useState(articleId);
  const [showSidebar, setShowSidebar] = React.useState(false);
  const [bookmarks, setBookmarks] = React.useState<Set<string>>(new Set());
  const [article, setArticle] = React.useState<Article | null>(null);
  const [allArticles, setAllArticles] = React.useState<ArticleMeta[]>([]);
  // A PDF tool in the hand holds the drag-dismiss off: a stroke that
  // travels down the page is annotation, not a dismissal.
  const [pdfToolArmed, setPdfToolArmed] = React.useState(false);

  const hlCtrl = useArticleHighlighter({
    source: "library",
    articleId: activeId,
    enabled: true,
  });

  // Article body ref — selection capture + eraser need a stable container.
  const bodyRef = React.useRef<HTMLDivElement | null>(null);

  // Capture text selections while a highlight tool is active. Mirrors the
  // library reader: `selectionchange` debounced so mouse and touch both
  // land after the OS finalises the range.
  React.useEffect(() => {
    if (!hlCtrl.highlightMode || !activeId) return;
    const el = bodyRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const applySelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (!el.contains(range.commonAncestorContainer)) return;
      const raw = sel.toString();
      const text = raw.trim();
      if (!text) return;

      const headRange = document.createRange();
      headRange.selectNodeContents(el);
      const endRange = range.cloneRange();
      endRange.collapse(false);
      headRange.setEnd(endRange.startContainer, endRange.startOffset);
      const trailingWs = raw.length - raw.trimEnd().length;
      const absEnd = headRange.toString().length - trailingWs;
      const absStart = absEnd - text.length;
      if (absStart < 0) return;
      const ranges = [{ start: absStart, end: absEnd }];

      hlCtrl.onAdd(text, hlCtrl.highlightColor, ranges);
      sel.removeAllRanges();
    };

    const onSelectionChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(applySelection, 350);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [hlCtrl.highlightMode, hlCtrl.highlightColor, hlCtrl.onAdd, activeId]);

  // Eraser: click/tap a highlight span to remove it.
  React.useEffect(() => {
    if (!activeId) return;
    const el = bodyRef.current;
    if (!el) return;
    el.classList.toggle("osler-hl-eraser", hlCtrl.tool === "eraser" && !hlCtrl.highlightMode);

    const handleTarget = (t: EventTarget | null): boolean => {
      const span = (t as HTMLElement)?.closest?.("[data-osler-hl-id]") as HTMLElement | null;
      const id = span?.getAttribute("data-osler-hl-id");
      if (id) { hlCtrl.onRemove(id); return true; }
      return false;
    };
    const onClick = (e: MouseEvent) => {
      if (hlCtrl.highlightMode) return;
      if (handleTarget(e.target)) { e.preventDefault(); e.stopPropagation(); }
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (hlCtrl.highlightMode) return;
      const touch = e.changedTouches[0];
      if (!touch) return;
      const t = document.elementFromPoint(touch.clientX, touch.clientY);
      if (t && handleTarget(t)) e.preventDefault();
    };
    el.addEventListener("click", onClick);
    el.addEventListener("touchend", onTouchEnd);
    return () => {
      el.removeEventListener("click", onClick);
      el.removeEventListener("touchend", onTouchEnd);
      el.classList.remove("osler-hl-eraser");
    };
  }, [hlCtrl.tool, hlCtrl.highlightMode, hlCtrl.onRemove, activeId]);

  React.useEffect(() => {
    setActiveId(articleId);
    if (articleId) setShowSidebar(false);
  }, [articleId]);

  // Context-menu registration: the modal contributes its title + deep link
  // for share/copy-link while it is open (no PDF export flow here).
  React.useEffect(() => {
    if (!article || !activeId) return;
    const ctx = {
      title: article.title,
      specialty: article.specialty,
      link: routeFor("library", { article: activeId }),
    };
    setArticleViewContext(ctx);
    return () => clearArticleViewContext(ctx);
  }, [article, activeId]);

  // Load article content when activeId changes
  React.useEffect(() => {
    if (!activeId) {
      setArticle(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const loaded = await loadArticleContent(activeId);
        if (cancelled) return;
        setArticle(loaded);
      } catch {
        // A stalled or failed fetch must NOT escape as an unhandled rejection:
        // the floating IIFE's promise has no handler, so the rejection reached
        // window.onunhandledrejection and was reported as an Osler client
        // error on the page that hosts the modal (the QBank). Swallow it here
        // — the modal simply has nothing to show.
        if (!cancelled) setArticle(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  // Load bookmarks
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    setBookmarks(new Set(articleBookmarks.live()));
    const reload = () => setBookmarks(new Set(articleBookmarks.live()));
    window.addEventListener("osler-bookmarks-changed", reload);
    return () => window.removeEventListener("osler-bookmarks-changed", reload);
  }, []);

  // Load all articles for sidebar
  React.useEffect(() => {
    listAllArticles()
      .then(setAllArticles)
      .catch(() => {
        // Best-effort sidebar list. The walk fetches every library article and
        // rejects as a whole when one of them stalls, so without a catch the
        // rejection floated as an unhandled rejection and landed in the
        // client-error panel on whichever page opened the modal.
      });
  }, []);

  const handleOpen = (id: string) => {
    setActiveId(id);
    setShowSidebar(false);
    onOpenArticle?.(id);
  };

  const { t, rtl } = useI18n();
  const toggleBookmark = React.useCallback(() => {
    if (!activeId) return;
    const wasBookmarked = bookmarks.has(activeId);
    // Deletion is a first-class LWW tombstone (storage layer), so an
    // un-bookmark survives cross-device sync instead of resurrecting.
    articleBookmarks.toggle(activeId);
    // Read the store back instead of trusting the toggle's return: when the
    // write is refused the store keeps the old state, and the icon must not
    // claim a bookmark the browser never kept.
    const next = new Set(articleBookmarks.live());
    setBookmarks(next);
    if (next.has(activeId) === wasBookmarked) {
      toast({ title: t("library.bookmarkSaveFailed"), variant: "destructive" });
    }
  }, [activeId, bookmarks, t]);

  const modalRef = useModalFocus<HTMLDivElement>(!!articleId, {
    initialFocus: "container",
    restoreFocus: !articleId,
  });
  useEscapeLayer(!!articleId, () => {
    if (showSidebar) setShowSidebar(false);
    else if (hlCtrl.highlightMode) hlCtrl.setHighlightMode(false);
    else onClose();
    return true;
  }, modalRef);
  React.useEffect(() => {
    if (!articleId) return;
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "d") {
        if (hasModalAbove(modalRef.current)) return;
        e.preventDefault();
        toggleBookmark();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [articleId, toggleBookmark]);

  // Sync activeId with articleId when closed
  React.useEffect(() => {
    if (!articleId) {
      hlCtrl.setHighlightMode(false);
      setPdfToolArmed(false);
    }
  }, [articleId]);

  const platform = usePlatform();
  const isPhone = platform.isPhone;

  // ── Swipe-to-dismiss (mirrors Settings NavigationStack pattern) ──────
  // On phones the article modal slides up from the bottom → vertical
  // drag-down dismisses. On desktop the modal is a centered scale-in
  // overlay, so a horizontal swipe doesn't map cleanly to a "back"
  // direction — we disable swipe on desktop and rely on the X button /
  // Escape / backdrop-click instead.
  const dismissProps = useSwipeBackDismiss({
    onDismiss: () => onClose(),
    direction: "vertical",
    rtl,
    disabled: !isPhone || showSidebar || pdfToolArmed,
  });

  return (
    <AnimatePresence>
      {articleId && (
        <Motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm"
          onClick={() => {
            if (hlCtrl.highlightMode) { hlCtrl.setHighlightMode(false); }
            else { onClose(); }
          }}
        >
          <Motion.div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-label={article?.title ?? t("article.reader")}
            tabIndex={-1}
            initial={isPhone ? { y: "100%", opacity: 0 } : { scale: 0.95, opacity: 0, y: 12 }}
            animate={isPhone ? { y: 0, opacity: 1 } : { scale: 1, opacity: 1, y: 0 }}
            exit={isPhone ? { y: "100%", opacity: 0 } : { scale: 0.95, opacity: 0, y: 12 }}
            transition={isPhone ? MOTION_SPRING.snappy : MOTION_SPRING.soft}
            onClick={(e) => e.stopPropagation()}
            {...dismissProps}
            className={isPhone
              // Phone panel is fullscreen fixed: it owns the top + bottom
              // insets itself (the header below must NOT re-add safe-pt).
              ? "bg-card flex flex-col overflow-hidden h-full w-full safe-pt safe-pb safe-px"
              : "bg-card border border-border rounded-xl shadow-e4 w-full max-w-5xl h-[85dvh] flex flex-col overflow-hidden"
            }
          >
            {/* Header */}
            <header className="shrink-0 border-b border-border bg-card backdrop-blur-sm px-4 py-2.5 flex items-center gap-3">
              <button
                onClick={() => setShowSidebar((s) => !s)}
                className="size-8 rounded-lg hover:bg-muted active:bg-muted/80 flex items-center justify-center shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95"
                title={t("article.toggleList")}
                aria-label={t("article.toggleList")}
              >
                <BookOpen className="size-4" />
              </button>
              {article && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground flex-1 min-w-0">
                  <span className="font-medium">{article.specialty}</span>
                  <ChevronRight className="size-3 opacity-50 rtl-flip-x" />
                  <span className="truncate">{article.system}</span>
                  <span>·</span>
                  <span className="flex items-center gap-1">
                    <Clock className="size-3" />
                    {article.readTimeMin} min
                  </span>
                </div>
              )}
              <div className="flex items-center gap-1 shrink-0">
                <HighlighterToolbar
                  control={{
                    tool: hlCtrl.tool,
                    color: hlCtrl.color,
                    count: hlCtrl.highlights.length,
                    onToolChange: hlCtrl.setTool,
                    onColorChange: hlCtrl.setColor,
                    onClearAll: hlCtrl.clearAll,
                  }}
                />
                <PluginActionMenu
                  surface="lesson"
                  context={{ articleRef: activeId ? encodeURIComponent(activeId) : undefined }}
                />
                <button
                  onClick={toggleBookmark}
                  className={cn(
                    "size-8 rounded-lg flex items-center justify-center transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95",
                    activeId && bookmarks.has(activeId)
                      ? "text-primary-bright bg-primary/10 hover:bg-primary/15"
                      : "text-muted-foreground hover:bg-muted active:bg-muted/80"
                  )}
                  title={activeId && bookmarks.has(activeId) ? t("article.bookmarkRemove") : t("article.bookmarkAdd")}
                  aria-label={activeId && bookmarks.has(activeId) ? t("article.bookmarkRemove") : t("article.bookmarkAdd")}
                >
                  {activeId && bookmarks.has(activeId) ? (
                    <BookmarkCheck className="size-4" />
                  ) : (
                    <Bookmark className="size-4" />
                  )}
                </button>
                <button
                  onClick={onClose}
                  className="size-8 rounded-lg hover:bg-muted active:bg-muted/80 flex items-center justify-center shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95"
                  title={t("common.close")}
                  aria-label={t("common.close")}
                >
                  <X className="size-4" />
                </button>
              </div>
            </header>

            <div className="flex-1 flex min-h-0">
              {/* Sidebar with article list / search */}
              <AnimatePresence>
                {showSidebar && (
                  <Motion.aside
                    initial={{ width: 0, opacity: 0 }}
                    animate={{ width: "min(280px, 85vw)", opacity: 1 }}
                    exit={{ width: 0, opacity: 0 }}
                    transition={MOTION_TRANSITION.quick}
                    className="border-e border-border bg-sidebar overflow-hidden flex flex-col"
                  >
                    <div className="flex-1 overflow-y-auto osler-scroll p-2">
                      {(() => {
                        const groups = new Map<string, ArticleMeta[]>();
                        for (const a of allArticles) {
                          const key = a.specialty || a.file.split("/")[0] || "";
                          groups.set(key, [...(groups.get(key) ?? []), a]);
                        }
                        return [...groups.entries()].map(([group, items]) => (
                          <div key={group} className="mb-2">
                            {group && (
                              <div className="px-2 pb-1 pt-2 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                                {group}
                              </div>
                            )}
                            <div className="space-y-0.5">
                              {items.map((a) => (
                                <button
                                  key={a.file}
                                  onClick={() => handleOpen(a.file)}
                                  aria-current={a.file === activeId ? "true" : undefined}
                                  className={`flex w-full items-start gap-2 rounded-lg px-2 py-2 text-start text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                                    a.file === activeId
                                      ? "bg-primary/10 font-medium text-primary-bright"
                                      : "text-foreground hover:bg-muted/60"
                                  }`}
                                >
                                  <BookOpen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate">{a.title}</span>
                                    <span className="block text-2xs text-muted-foreground">
                                      {[a.system, a.readTimeMin ? `${a.readTimeMin} min` : null].filter(Boolean).join(" · ")}
                                    </span>
                                  </span>
                                  {bookmarks.has(a.file) && <BookmarkCheck className="mt-0.5 size-3.5 shrink-0 text-primary" />}
                                </button>
                              ))}
                            </div>
                          </div>
                        ));
                      })()}
                    </div>
                  </Motion.aside>
                )}
              </AnimatePresence>

              {/* Article content — a book owns its own scroller (standalone
                  chrome renders the chapter bar + footer), so the epub branch
                  must NOT sit inside another `overflow-y-auto`. */}
              <div
                className={cn(
                  "flex-1 min-h-0",
                  article?.contentType === "epub" ? "flex flex-col overflow-hidden" : "overflow-y-auto osler-scroll",
                )}
              >
                {article ? (
                  article.contentType === "pdf" ? (
                    <PdfViewer url={article.fileUrl!} title={article.title} onDrawingChange={setPdfToolArmed} />
                  ) : article.contentType === "epub" ? (
                    <div className="flex-1 min-h-0 flex flex-col">
                      <EpubReader
                        fileUrl={article.fileUrl!}
                        fileKey={activeId ?? article.file}
                        title={article.title}
                        fontSize={16}
                        lineHeight={1.7}
                        maxWidth={768}
                      />
                    </div>
                  ) : article.contentType === "html" ? (
                    <iframe
                      srcDoc={withHtmlDocumentDirection(article.content, article.lang)}
                      sandbox={AUTHORED_FRAME_SANDBOX}
                      className="w-full h-full border-0 bg-background"
                      title={article.title}
                    />
                  ) : (
                    <div className="library-article p-8 max-w-[920px] mx-auto">
                      <MilkdownArticleView
                        markdown={article.content}
                        articleDir={articleDirOf(activeId ?? "")}
                        highlights={hlCtrl.highlights}
                        contentRef={bodyRef}
                        dir={article.lang === "ar" ? "rtl" : "ltr"}
                        lang={article.lang ?? "en"}
                      />
                    </div>
                  )
                ) : (
                  <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
                    {t("article.notFound")}
                  </div>
                )}
              </div>
            </div>
          </Motion.div>
        </Motion.div>
      )}
    </AnimatePresence>
  );
}


