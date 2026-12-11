"use client";

/**
 * The Osler PDF reader — our page, not the browser's viewer.
 *
 * pdf.js renders and owns the document; everything the student touches is
 * ours: the bar at the bottom, the zoom, the page counter, the colours. pdf.js's
 * own editor toolbar is hidden on purpose (see the `pdf-chrome` rule below) and
 * its editor is driven through the viewer's public `annotationEditorMode`
 * setter, so there is no fork and no second toolbar to explain.
 *
 * Loaded only when a PDF is opened and the annotations experiment is on: the
 * pdf.js library and its worker are two extra downloads, and no article page
 * should pay for them.
 *
 * The ink layer of the next milestone mounts into the `.page` nodes pdf.js
 * creates, which is why `attachInkSlots` exists now rather than later: the
 * place a stroke will live should be reserved before the first stroke is drawn.
 */

import * as React from "react";
import { Highlighter, Minus, Move, Pen, Plus, Rows3 } from "lucide-react";
import { useI18n } from "../i18n-provider";
import { clampScale, fitScale, stepZoom } from "./pdf-scale";

type PdfJsModule = typeof import("pdfjs-dist/build/pdf.mjs");
type ViewerModule = typeof import("pdfjs-dist/web/pdf_viewer.mjs");

type Tool = "select" | "highlight" | "pen";

interface ViewerHandle {
  pdfjs: PdfJsModule;
  viewer: InstanceType<ViewerModule["PDFViewer"]>;
  destroy: () => void;
}

/** The tool id pdf.js wants for each of ours. Read from the module at runtime
 *  so a version bump cannot silently change what "highlight" means. */
function editorModeFor(pdfjs: PdfJsModule, tool: Tool): number {
  const types = pdfjs.AnnotationEditorType;
  if (tool === "highlight") return types.HIGHLIGHT;
  if (tool === "pen") return types.INK;
  return types.NONE;
}

/**
 * Reserve a transparent layer over every rendered page for the pressure ink
 * that lands next. Empty today; the point is that the page geometry, the
 * coordinate space and the pointer routing are already in the DOM.
 */
function attachInkSlots(container: HTMLElement): void {
  for (const page of Array.from(container.querySelectorAll<HTMLElement>(".pdfViewer .page"))) {
    if (page.querySelector("[data-osler-ink-slot]")) continue;
    const slot = document.createElement("div");
    slot.dataset.oslerInkSlot = "1";
    slot.className = "osler-pdf-ink-slot";
    page.appendChild(slot);
  }
}

export interface PdfReaderProps {
  url: string;
  title: string;
}

export function PdfReader({ url, title }: PdfReaderProps) {
  const { t } = useI18n();
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const viewerRef = React.useRef<HTMLDivElement | null>(null);
  const handleRef = React.useRef<ViewerHandle | null>(null);

  const [status, setStatus] = React.useState<"loading" | "ready" | "failed">("loading");
  const [tool, setTool] = React.useState<Tool>("select");
  const [scale, setScale] = React.useState(1);
  const [page, setPage] = React.useState(1);
  const [pageCount, setPageCount] = React.useState(0);
  const [fitWidth, setFitWidth] = React.useState(true);
  const firstPageWidth = React.useRef<number>(0);

  // Load pdf.js, mount the viewer, and keep it alive for the life of the page.
  React.useEffect(() => {
    const container = containerRef.current;
    const viewerEl = viewerRef.current;
    if (!container || !viewerEl) return;

    let cancelled = false;
    let handle: ViewerHandle | null = null;

    const boot = async () => {
      try {
        const pdfjs = await import("pdfjs-dist/build/pdf.mjs");
        const viewerModule = await import("pdfjs-dist/web/pdf_viewer.mjs");
        await import("pdfjs-dist/web/pdf_viewer.css");
        if (cancelled) return;

        pdfjs.GlobalWorkerOptions.workerPort = new Worker(
          new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
          { type: "module" }
        );

        const eventBus = new viewerModule.EventBus();
        const linkService = new viewerModule.PDFLinkService({ eventBus });
        const viewer = new viewerModule.PDFViewer({
          container,
          viewer: viewerEl,
          eventBus,
          linkService,
          textLayerMode: 1,
          annotationEditorMode: pdfjs.AnnotationEditorType.NONE,
          // A single string is the shape pdf.js wants. Passing an object
          // throws inside its editor layer and the layer silently never draws.
          annotationEditorHighlightColors:
            "yellow=#fef08a,green=#86efac,blue=#93c5fd,pink=#fbcfe8",
          // Its floating "Highlight" button is hidden with the rest of its
          // chrome, so the selection itself has to be the gesture: without
          // this, selecting text in highlight mode would do nothing at all.
          enableHighlightFloatingButton: false,
        });
        linkService.setViewer(viewer);

        // Fit ourselves rather than asking pdf.js for "page-width": its
        // measurement runs against a container that may not have laid out yet,
        // and a page that is a few pixels too wide scrolls sideways, which is
        // the one thing a document must never do.
        const fitNow = () => {
          const width = container.clientWidth;
          if (!width || !firstPageWidth.current) return;
          const next = fitScale({ width: firstPageWidth.current, height: 0 }, width);
          if (Math.abs(viewer.currentScale - next) > 0.001) viewer.currentScale = next;
          setScale(viewer.currentScale);
        };

        eventBus.on("pagesinit", () => {
          if (cancelled) return;
          const first = viewer.getPageView(0);
          firstPageWidth.current = first?.viewport?.width ?? 0;
          setPageCount(viewer.pagesCount);
          setStatus("ready");
          fitNow();
          requestAnimationFrame(fitNow);
          attachInkSlots(container);
        });
        eventBus.on("pagechanging", (event: { pageNumber: number }) => {
          if (!cancelled) setPage(event.pageNumber);
        });
        eventBus.on("scalechanging", (event: { scale: number }) => {
          if (!cancelled) setScale(event.scale);
        });
        eventBus.on("pagerendered", () => {
          if (!cancelled) attachInkSlots(container);
        });

        const task = pdfjs.getDocument({ url });
        const pdf = await task.promise;
        if (cancelled) {
          await task.destroy();
          return;
        }
        viewer.setDocument(pdf);
        linkService.setDocument(pdf, null);

        handle = {
          pdfjs,
          viewer,
          destroy: () => {
            try {
              viewer.setDocument(null);
            } catch {
              /* the viewer may already be torn down */
            }
          },
        };
        handleRef.current = handle;
      } catch (error) {
        if (!cancelled) {
          console.error("[osler/pdf-reader] could not open the document", error);
          setStatus("failed");
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
      handle?.destroy();
      handleRef.current = null;
    };
  }, [url]);

  // A tool change is a mode change on the viewer: pdf.js owns the gesture.
  React.useEffect(() => {
    const handle = handleRef.current;
    if (!handle || status !== "ready") return;
    handle.viewer.annotationEditorMode = { mode: editorModeFor(handle.pdfjs, tool) };
  }, [tool, status]);

  // pdf.js keeps the highlight it just drew selected. Its selection paints an
  // outline, and on a touch screen the pointer never leaves the highlight, so
  // the hover ring would stick too: a finished mark then looks framed. Clear
  // the selection the moment the stroke ends, which is what tapping elsewhere
  // does, and keep the tool armed.
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || tool !== "highlight") return;
    const clear = () => {
      window.requestAnimationFrame(() => {
        if (!container.querySelector(".annotationEditorLayer .selectedEditor")) return;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    };
    container.addEventListener("pointerup", clear);
    container.addEventListener("pointercancel", clear);
    return () => {
      container.removeEventListener("pointerup", clear);
      container.removeEventListener("pointercancel", clear);
    };
  }, [tool]);

  const applyScale = React.useCallback((next: number) => {
    const handle = handleRef.current;
    if (!handle) return;
    const clamped = clampScale(next);
    handle.viewer.currentScale = clamped;
    setFitWidth(false);
    setScale(clamped);
  }, []);

  const fitToWidth = React.useCallback(() => {
    const handle = handleRef.current;
    const container = containerRef.current;
    if (!handle || !container || !firstPageWidth.current) return;
    const first = handle.viewer.getPageView(0);
    const size = { width: firstPageWidth.current, height: first?.viewport?.height ?? 0 };
    applyScale(fitScale(size, container.clientWidth));
    setFitWidth(true);
  }, [applyScale]);

  // Keep a fitted page fitted when the window turns or the sidebar closes.
  React.useEffect(() => {
    if (!fitWidth) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => fitToWidth());
    observer.observe(container);
    return () => observer.disconnect();
  }, [fitWidth, fitToWidth]);

  const toolButton = (id: Tool, label: string, Icon: typeof Pen) => (
    <button
      type="button"
      onClick={() => setTool(id)}
      aria-pressed={tool === id}
      aria-label={label}
      title={label}
      className={
        "flex h-9 min-w-9 items-center justify-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors " +
        (tool === id
          ? "bg-primary text-primary-foreground"
          : "text-muted-foreground hover:bg-muted/70 hover:text-foreground")
      }
    >
      <Icon className="size-4" />
      <span className="hidden sm:inline">{label}</span>
    </button>
  );

  return (
    <div className="osler-pdf-reader relative flex flex-1 min-h-0 flex-col bg-muted/20">
      <style>{`
        /* pdf.js brings its own editor toolbar and floating button. Ours is the
           only chrome the student should see, so its chrome is hidden here
           rather than restyled in twenty places. */
        .osler-pdf-reader .editToolbar,
        .osler-pdf-reader #editorHighlightParamsToolbar,
        .osler-pdf-reader .annotationEditorParams,
        .osler-pdf-reader .highlightButton {
          display: none !important;
        }
        .osler-pdf-reader .pdfViewer .page {
          margin: 10px auto;
          border: none;
          border-radius: 10px;
          box-shadow: 0 1px 2px rgba(0,0,0,.18), 0 8px 24px rgba(0,0,0,.12);
          overflow: hidden;
        }
        /* A finished highlight is flat colour. pdf.js leaves the editor it
           just created selected, and its selection paints an outline; the
           selection is cleared as soon as the stroke ends (see the effect
           below), so this only has to catch the frame in between. */
        .osler-pdf-reader .annotationEditorLayer .highlightEditor,
        .osler-pdf-reader .annotationEditorLayer .highlightEditor *,
        .osler-pdf-reader .annotationEditorLayer .highlightEditor::before,
        .osler-pdf-reader .annotationEditorLayer .highlightEditor *::before {
          outline: none !important;
          border: none !important;
        }
        /* The hover affordance is for a mouse. On a touch screen the pointer
           stays where the pencil lifted, so a plain :hover leaves a ring stuck
           on the highlight that was just drawn — which reads as "selected". */
        @media (hover: hover) and (pointer: fine) {
          .osler-pdf-reader .annotationEditorLayer .highlightEditor:hover {
            box-shadow: 0 0 0 1px rgba(79, 140, 255, 0.45) !important;
          }
        }
        .osler-pdf-ink-slot {
          position: absolute;
          inset: 0;
          pointer-events: none;
          touch-action: none;
        }
      `}</style>

      <div className="relative flex-1 min-h-0">
        {/* pdf.js refuses a scroll container that is not absolutely
            positioned: it measures the pages against it. */}
        <div
          ref={containerRef}
          className="osler-pdf-scroll absolute inset-0 overflow-auto overscroll-contain"
          style={{ touchAction: "pan-y pinch-zoom", WebkitOverflowScrolling: "touch" }}
          aria-label={title}
        >
          <div ref={viewerRef} className="pdfViewer" />
        </div>
        {status === "loading" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <p className="text-xs text-muted-foreground">{t("pdf.reader.loading")}</p>
          </div>
        )}
        {status === "failed" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-sm font-medium">{t("pdf.reader.failed")}</p>
            <p className="text-xs text-muted-foreground">{t("pdf.reader.failedDesc")}</p>
          </div>
        )}
      </div>

      {status === "ready" && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center p-3">
          <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-border bg-card/95 px-1.5 py-1 shadow-lg backdrop-blur">
            {toolButton("select", t("pdf.reader.tool.select"), Move)}
            {toolButton("highlight", t("pdf.reader.tool.highlight"), Highlighter)}
            {toolButton("pen", t("pdf.reader.tool.pen"), Pen)}
            <span className="mx-1 h-6 w-px bg-border" aria-hidden />
            <button
              type="button"
              onClick={() => applyScale(stepZoom(scale, -1))}
              aria-label={t("pdf.reader.zoomOut")}
              title={t("pdf.reader.zoomOut")}
              className="flex size-9 items-center justify-center rounded-full text-muted-foreground hover:bg-muted/70 hover:text-foreground"
            >
              <Minus className="size-4" />
            </button>
            <button
              type="button"
              onClick={fitToWidth}
              aria-label={t("pdf.reader.fitWidth")}
              title={t("pdf.reader.fitWidth")}
              className="flex h-9 items-center gap-1 rounded-full px-2 text-[11px] font-medium tabular-nums text-muted-foreground hover:bg-muted/70 hover:text-foreground"
            >
              <Rows3 className="size-4" />
              {fitWidth ? t("pdf.reader.fit") : `${Math.round(scale * 100)}%`}
            </button>
            <button
              type="button"
              onClick={() => applyScale(stepZoom(scale, 1))}
              aria-label={t("pdf.reader.zoomIn")}
              title={t("pdf.reader.zoomIn")}
              className="flex size-9 items-center justify-center rounded-full text-muted-foreground hover:bg-muted/70 hover:text-foreground"
            >
              <Plus className="size-4" />
            </button>
            <span className="mx-1 h-6 w-px bg-border" aria-hidden />
            <span className="px-2 text-[11px] font-medium tabular-nums text-muted-foreground">
              {t("pdf.reader.pageOf", { page, total: pageCount })}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
