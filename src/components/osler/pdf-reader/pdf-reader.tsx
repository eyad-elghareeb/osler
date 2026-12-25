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
import { Loader2, Minus, Plus, Rows3, X } from "lucide-react";
import { AnnotationsBar, BAR_MATERIAL, type BarTool } from "./annotations-bar";
import { InkLayer, type HighlightMark, type InkMark, type LayerTool, type TextMark } from "./ink-layer";
import { boxHeight, moveTextBox, pageDirection, placeTextBox, readTextBox, type BoxAnchor } from "@/lib/osler/text-box";
import { MarksPanel } from "./marks-panel";
import { markRows } from "@/lib/osler/annotation-marks";
import { digestFilename, marksMarkdown } from "@/lib/osler/annotation-export";
import { annotationsStore } from "@/lib/osler/annotations-store";
import { canonicalSourcePath, markIdFromRecordId, markRecordId, noteIdFor } from "@/lib/osler/annotations";
import {
  ANNOTATION_TOOL_IDS,
  DEFAULT_TOOL_SETTINGS,
  FINGER_DRAW_KEY,
  TOOL_SETTINGS_KEY,
  readToolSettings,
  serialiseToolSettings,
  type AnnotationToolId,
  type ToolSettings,
} from "@/lib/osler/annotation-tools";
import { notes as notesStore, settings } from "@/lib/osler/storage";
import { toolDrawsInk } from "@/lib/osler/ink-input";
import { formatPercent } from "@/lib/number-format";
import { cn } from "@/lib/utils";

import type { InkAnchor, InkStroke } from "@/lib/osler/annotations";
import { useI18n } from "../i18n-provider";
import { SCROLL_SETTLE_MS, clampScale, fitScale, stepZoom } from "./pdf-scale";

type PdfJsModule = typeof import("pdfjs-dist/build/pdf.mjs");
type ViewerModule = typeof import("pdfjs-dist/web/pdf_viewer.mjs");

interface ViewerHandle {
  pdfjs: PdfJsModule;
  viewer: InstanceType<ViewerModule["PDFViewer"]>;
  /** The document, for page sizes: ink is stored in the page's own points. */
  pdf: Awaited<ReturnType<PdfJsModule["getDocument"]>["promise"]>;
  destroy: () => void;
}

/** The tool id pdf.js wants for each of ours. Read from the module at runtime
 *  so a version bump cannot silently change what "highlight" means. */
/** The tools our own ink layer draws. pdf.js's editors stay off for all of
 *  them: it can draw a stroke but cannot answer a question about one, which is
 *  what the eraser, the lasso and the ruler are made of. */
const INK_TOOLS: BarTool[] = ["pen", "chisel", "mono", "pencil", "eraser", "lasso", "ruler", "pan", "text", "marker"];

/** A box's height as a fraction of its page: the same arithmetic the layer
 *  needs to draw it, so a lasso and a tap use the rectangle that is on screen
 *  rather than a guess from the number of characters. */
function boxHeightFraction(box: BoxAnchor, text: string): number {
  return boxHeight(text, box.width, box.size) / box.heightPt;
}

function editorModeFor(pdfjs: PdfJsModule, _tool: BarTool): number {
  // Nothing goes through pdf.js's editors any more: its highlight colours are
  // fixed when the viewer is built, so the dots could never reach a mark that
  // is already on the page. Our layer owns ink and highlights both.
  return pdfjs.AnnotationEditorType.NONE;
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
  /** The page to open on, 1-based. A note made from a mark carries the page it
   *  was made on, and following it back should land on that page rather than
   *  at the top of the document. */
  startPage?: number;
  /** The file's path inside its category ("cardio/ch3.pdf"). Marks belong to
   *  that, not to the URL this page was served from, so they survive a change
   *  of origin or deployment. */
  sourcePath?: string;
  /** The document could not be opened here. The caller decides what the
   *  student sees instead; the reader's own error is the last resort for a
   *  caller that offers nothing. */
  onFailed?: () => void;
  /** Told when a tool that puts ink on the page is in the hand, so the host
   *  can hold its own horizontal gestures off while the pencil works. */
  onDrawingChange?: (drawing: boolean) => void;
}

export function PdfReader({ url, title, startPage, sourcePath, onFailed, onDrawingChange }: PdfReaderProps) {
  // What marks are filed under. Falls back to the URL for a caller that has no
  // path, which the store then canonicalises.
  const source = React.useMemo(() => canonicalSourcePath(sourcePath ?? url) || url, [sourcePath, url]);
  const { t, lang } = useI18n();
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const viewerRef = React.useRef<HTMLDivElement | null>(null);
  const handleRef = React.useRef<ViewerHandle | null>(null);

  const [status, setStatus] = React.useState<"loading" | "ready" | "failed">("loading");
  // The failure callback, held in a ref so a new identity from the caller does
  // not tear down and re-boot the document.
  const onFailedRef = React.useRef(onFailed);
  onFailedRef.current = onFailed;
  const [tool, setTool] = React.useState<BarTool>("none");
  // A tool that puts ink on the page holds the page's own horizontal gestures
  // off while it is in the hand: a pencil stroke must never be read as a swipe
  // back. The host owns that gesture, so it is told rather than guessed.
  const drawingTool = toolDrawsInk(tool);
  React.useEffect(() => {
    onDrawingChange?.(drawingTool);
  }, [drawingTool, onDrawingChange]);
  // Each pen keeps its own size, colour, opacity and switches. The bar shows
  // the armed pen's set; with no pen in hand it shows the last one used, so
  // the colour dots never go blank between strokes.
  const [toolSettings, setToolSettings] =
    React.useState<Record<AnnotationToolId, ToolSettings>>(DEFAULT_TOOL_SETTINGS);
  const [lastPen, setLastPen] = React.useState<AnnotationToolId>("pen");
  const penInHand: AnnotationToolId = ANNOTATION_TOOL_IDS.includes(tool as AnnotationToolId)
    ? (tool as AnnotationToolId)
    : lastPen;
  const activePen = toolSettings[penInHand];
  const [inkRevision, setInkRevision] = React.useState(0);
  const [inkSelection, setInkSelection] = React.useState(0);
  const selectionActions = React.useRef<{ remove: () => void; clear: () => void } | null>(null);
  // Whether the list of this document's marks is open.
  const [marksOpen, setMarksOpen] = React.useState(false);
  // False until the document's marks have been read: a chip that says zero
  // while a big document loads reads as "your marks are gone".
  const [marksReady, setMarksReady] = React.useState(false);
  // The note each mark carries, by the record the mark is stored as. Read from
  // the store rather than kept beside the marks: a note belongs to the record,
  // so it survives a reload, a restore and a merge from another device.
  const [notes, setNotes] = React.useState<Record<string, string>>({});
  const [notesRevision, setNotesRevision] = React.useState(0);
  // A write that failed is the one thing the reader must not hide: the marks
  // are still on the page, but they are not on the disk yet.
  const [saveFailed, setSaveFailed] = React.useState(false);
  // The mark object each stroke was last written from, so a save writes the
  // strokes that changed rather than every stroke on every change.
  const savedMarks = React.useRef(new Map<string, InkMark>());
  const savedHighlights = React.useRef(new Map<string, HighlightMark>());
  /** Runs the pending save at once, for when the page is going away. */
  const flushSave = React.useRef<(() => void) | null>(null);
  /** The pdf.js viewer itself, for the raster scale the scroll sets. */
  // Undo and redo belong to the marks now: pdf.js used to own them, but it no
  // longer draws anything, so its history was empty and the bar's buttons did
  // nothing. A snapshot is the whole set of marks, which is small enough that
  // keeping a hundred of them costs less than tracking deltas.
  // A snapshot is everything a student can put on a page and take off again:
  // strokes, highlights, typed boxes, and the anchors the boxes are stored as.
  // A box that could be dragged but not undone would be the one kind of mark
  // that has to be fixed by hand, which is worse than not moving it at all.
  type MarksSnapshot = { marks: InkMark[]; highlights: HighlightMark[]; texts: TextMark[]; boxes: Map<string, BoxAnchor> };
  const past = React.useRef<MarksSnapshot[]>([]);
  const future = React.useRef<MarksSnapshot[]>([]);
  const marksRef = React.useRef<InkMark[]>([]);
  const highlightsRef = React.useRef<HighlightMark[]>([]);
  const [historyDepth, setHistoryDepth] = React.useState({ past: 0, future: 0 });
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null);
  const [inkMarks, setInkMarks] = React.useState<InkMark[]>([]);
  // Typed boxes: the mark the layer draws, and the anchor in PDF points the
  // record is stored as. Both are needed, so both are kept.
  const [texts, setTexts] = React.useState<TextMark[]>([]);
  const textsRef = React.useRef<TextMark[]>([]);
  const textBoxes = React.useRef<Map<string, BoxAnchor>>(new Map());
  /** The box a drag is moving, so one drag is one undo step. */
  const movingText = React.useRef<string | null>(null);
  const [editingText, setEditingText] = React.useState<string | null>(null);
  const [highlights, setHighlights] = React.useState<HighlightMark[]>([]);
  const inkLoaded = React.useRef(false);
  const [scale, setScale] = React.useState(1);
  const [page, setPage] = React.useState(1);
  const [pageCount, setPageCount] = React.useState(0);
  const [fitWidth, setFitWidth] = React.useState(true);
  const firstPageWidth = React.useRef<number>(0);
  // Read once, when the pages first lay out: the prop says where the document
  // starts, it is not a page the reader keeps jumping back to.
  const startPageRef = React.useRef(startPage);
  startPageRef.current = startPage;

  // The pens are preferences, not records: they load once, and they are written
  // back only after that load, so a first visit cannot overwrite what is stored
  // with the defaults it started from.
  const pensLoaded = React.useRef(false);
  React.useEffect(() => {
    let cancelled = false;
    void settings
      .get(TOOL_SETTINGS_KEY)
      .then((raw) => {
        if (cancelled) return;
        pensLoaded.current = true;
        setToolSettings(readToolSettings(raw));
      })
      .catch(() => { pensLoaded.current = true; });
    return () => { cancelled = true; };
  }, []);
  React.useEffect(() => {
    if (!pensLoaded.current) return;
    // The pens are preferences: one settings record, never an annotation
    // record, so a sync merge or a restore of the marks cannot touch them and
    // they cannot touch a stroke.
    void settings.set(TOOL_SETTINGS_KEY, serialiseToolSettings(toolSettings)).catch(() => {});
  }, [toolSettings]);
  // A finger that draws is a preference of its own, and it is off until it is
  // turned on: on a phone or a tablet without a pencil it is the only way to
  // write, and on one with a pencil it is the palm's way in.
  const [fingerDraws, setFingerDraws] = React.useState(false);
  const fingerLoaded = React.useRef(false);
  React.useEffect(() => {
    let cancelled = false;
    void settings
      .get(FINGER_DRAW_KEY)
      .then((raw) => {
        if (cancelled) return;
        fingerLoaded.current = true;
        setFingerDraws(raw === "1");
      })
      .catch(() => { fingerLoaded.current = true; });
    return () => { cancelled = true; };
  }, []);
  React.useEffect(() => {
    if (!fingerLoaded.current) return;
    void settings.set(FINGER_DRAW_KEY, fingerDraws ? "1" : "0").catch(() => {});
  }, [fingerDraws]);

  // The record a typed box is stored as. One function, because three paths
  // write it now: the end of typing, the end of a drag, and an undo that puts
  // a box back where it was.
  const textRecord = React.useCallback(
    (id: string, mark: TextMark, box: BoxAnchor) => ({
      id: markRecordId(source, "text", mark.page, id),
      kind: "text" as const,
      source: { type: "pdf" as const, path: source, title },
      anchor: {
        kind: "textbox" as const,
        page: box.page,
        widthPt: box.widthPt,
        heightPt: box.heightPt,
        x: box.x,
        y: box.y,
        width: box.width,
        size: box.size,
        dir: box.dir,
        text: mark.text,
      },
      color: mark.colour,
    }),
    [source, title],
  );

  // Everything on the page right now, as one snapshot.
  const snapshotNow = React.useCallback((): MarksSnapshot => ({
    marks: marksRef.current,
    highlights: highlightsRef.current,
    texts: textsRef.current,
    boxes: new Map(textBoxes.current),
  }), []);

  const remember = React.useCallback(() => {
    past.current.push(snapshotNow());
    if (past.current.length > 100) past.current.shift();
    future.current = [];
    setHistoryDepth({ past: past.current.length, future: 0 });
  }, [snapshotNow]);

  const commit = React.useCallback((nextMarks: InkMark[], nextHighlights: HighlightMark[]) => {
    remember();
    marksRef.current = nextMarks;
    highlightsRef.current = nextHighlights;
    setInkMarks(nextMarks);
    setHighlights(nextHighlights);
  }, [remember]);

  // Putting a snapshot back is one step for all four sets, and the boxes it
  // restores are written back to the store: an undo that only repainted the
  // page would come back undone on the next reload.
  const restore = React.useCallback((snapshot: MarksSnapshot) => {
    marksRef.current = snapshot.marks;
    highlightsRef.current = snapshot.highlights;
    textsRef.current = snapshot.texts;
    textBoxes.current = new Map(snapshot.boxes);
    setInkMarks(snapshot.marks);
    setHighlights(snapshot.highlights);
    setTexts(snapshot.texts);
    for (const mark of snapshot.texts) {
      const box = snapshot.boxes.get(mark.id);
      if (!box) continue;
      void annotationsStore
        .save(textRecord(mark.id, mark, box))
        .catch(() => {});
    }
    setHistoryDepth({ past: past.current.length, future: future.current.length });
  }, []);

  const undo = React.useCallback(() => {
    const previous = past.current.pop();
    if (!previous) return;
    future.current.push(snapshotNow());
    restore(previous);
  }, [restore, snapshotNow]);

  const redo = React.useCallback(() => {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(snapshotNow());
    restore(next);
  }, [restore, snapshotNow]);

  // A typed box: placed where the tap was, then typed into. The record is
  // written when the typing stops, and a box left empty is a box thrown away,
  // so a stray tap does not leave a blank rectangle on the page.
  const placeText = React.useCallback(
    async (page: number, u: number, v: number) => {
      const handle = handleRef.current;
      if (!handle) return;
      // Only these two questions are asked of the page here, so only these two
      // are named: the size the box is stored in, and the text that says which
      // way the page reads.
      const proxy = (await handle.pdf.getPage(page)) as unknown as {
        getViewport(options: { scale: number }): { width: number; height: number };
        getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
      };
      const view = proxy.getViewport({ scale: 1 });
      // The box reads the way the page reads, so an Arabic chapter gets a box
      // that starts at the right edge and wraps leftwards. The page's own text
      // says which way that is; a page it cannot be read from stays left to
      // right, which is what it looked like before.
      const content = await proxy.getTextContent().catch(() => null);
      const dir = pageDirection((content?.items ?? []).map((item) => item.str ?? "").join(" "));
      const box = placeTextBox(
        { x: u * view.width, y: v * view.height },
        { widthPt: view.width, heightPt: view.height, page: page - 1 },
        dir,
      );
      const id = `t${Date.now().toString(36)}`;
      textBoxes.current.set(id, box);
      const mark: TextMark = {
        id,
        page,
        left: box.x / box.widthPt,
        top: box.y / box.heightPt,
        width: box.width / box.widthPt,
        size: box.size / box.heightPt,
        text: "",
        colour: activePen.colour,
        height: boxHeightFraction(box, ""),
        dir: box.dir,
      };
      textsRef.current = [...textsRef.current, mark];
      setTexts(textsRef.current);
      setEditingText(id);
    },
    [activePen.colour],
  );

  const changeText = React.useCallback((id: string, text: string) => {
    const box = textBoxes.current.get(id);
    textsRef.current = textsRef.current.map((mark) =>
      mark.id === id
        ? { ...mark, text, ...(box ? { height: boxHeightFraction(box, text) } : {}) }
        : mark,
    );
    setTexts(textsRef.current);
  }, []);

  // A box moved by a drag: the anchor is what the box is stored as, so it moves
  // with the mark and the record is written when the finger lifts.
  const moveText = React.useCallback((id: string, du: number, dv: number) => {
    const box = textBoxes.current.get(id);
    const mark = textsRef.current.find((candidate) => candidate.id === id);
    if (!box || !mark) return;
    // One drag is one undo step, so the snapshot is taken when the box first
    // moves rather than on every pointer move.
    if (movingText.current !== id) {
      remember();
      movingText.current = id;
    }
    const next = moveTextBox(box, mark.text, du * box.widthPt, dv * box.heightPt);
    textBoxes.current.set(id, next);
    textsRef.current = textsRef.current.map((candidate) =>
      candidate.id === id
        ? { ...candidate, left: next.x / next.widthPt, top: next.y / next.heightPt }
        : candidate,
    );
    setTexts(textsRef.current);
  }, [remember]);

  // Deleting boxes the student selected: the records go with them, because a
  // box hidden only in this state would come back on the next reload.
  const removeTexts = React.useCallback(
    (ids: string[]) => {
      if (!ids.length) return;
      const gone = textsRef.current.filter((mark) => ids.includes(mark.id));
      if (!gone.length) return;
      textsRef.current = textsRef.current.filter((mark) => !ids.includes(mark.id));
      setTexts(textsRef.current);
      for (const mark of gone) {
        textBoxes.current.delete(mark.id);
        void annotationsStore.remove(markRecordId(source, "text", mark.page, mark.id)).catch(() => {});
      }
    },
    [source],
  );

  const commitText = React.useCallback(
    (id: string) => {
      setEditingText(null);
      movingText.current = null;
      const mark = textsRef.current.find((candidate) => candidate.id === id);
      const box = textBoxes.current.get(id);
      if (!mark || !box) return;
      const recordId = markRecordId(source, "text", mark.page, id);
      if (!mark.text.trim()) {
        textBoxes.current.delete(id);
        textsRef.current = textsRef.current.filter((candidate) => candidate.id !== id);
        setTexts(textsRef.current);
        void annotationsStore.remove(recordId).catch(() => {});
        return;
      }
      void annotationsStore.save(textRecord(id, mark, box)).catch(() => {});
    },
    [textRecord],
  );

  // Whichever pen is armed becomes the one the bar is showing.
  React.useEffect(() => {
    if (ANNOTATION_TOOL_IDS.includes(tool as AnnotationToolId)) setLastPen(tool as AnnotationToolId);
  }, [tool]);

  const patchPen = React.useCallback(
    (patch: Partial<ToolSettings>) => {
      setToolSettings((prev) => ({ ...prev, [penInHand]: { ...prev[penInHand], ...patch } }));
    },
    [penInHand],
  );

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
          // Jump after the fit, so the page is at its final height when the
          // scroll happens and the reader lands on the page rather than near it.
          const wanted = startPageRef.current ?? 0;
          if (wanted > 1 && wanted <= viewer.pagesCount) {
            requestAnimationFrame(() => {
              if (cancelled) return;
              viewer.currentPageNumber = wanted;
            });
          }
        });
        eventBus.on("pagechanging", (event: { pageNumber: number }) => {
          if (!cancelled) setPage(event.pageNumber);
        });
        eventBus.on("scalechanging", (event: { scale: number }) => {
          if (cancelled) return;
          setScale(event.scale);
          setInkRevision((n) => n + 1);
        });
        eventBus.on("pagerendered", () => {
          if (cancelled) return;
          attachInkSlots(container);
          setInkRevision((n) => n + 1);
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
          pdf,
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
          // A student who cannot read the document here may still be able to
          // read it by tapping a button, so the caller is told before the
          // reader settles on its own error screen.
          onFailedRef.current?.();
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

  // Ink is stored per page, in the page's own points, so it comes back in the
  // same place at the same widths after a reload, a zoom or a different screen.
  React.useEffect(() => {
    if (status !== "ready") return;
    let cancelled = false;
    inkLoaded.current = false;
    void (async () => {
      const items = await annotationsStore.listForSource(source);
      const marks: InkMark[] = [];
      const found: HighlightMark[] = [];
      for (const item of items) {
        if (item.kind !== "highlight" || item.anchor.kind !== "rects") continue;
        const page = item.anchor;
        const width = page.widthPt || 612;
        const height = page.heightPt || 792;
        const rects: number[] = [];
        for (let i = 0; i + 3 < page.rects.length; i += 4) {
          rects.push(
            page.rects[i] / width,
            page.rects[i + 1] / height,
            page.rects[i + 2] / width,
            page.rects[i + 3] / height,
          );
        }
        if (!rects.length) continue;
        found.push({
          id: markIdFromRecordId(item.id, "highlight"),
          page: page.page + 1,
          rects,
          colour: item.color ?? "#fef08a",
          opacity: 0.6,
          quote: page.quote,
        });
      }
      for (const item of items) {
        if (item.kind !== "ink" || item.anchor.kind !== "ink") continue;
        const page = item.anchor;
        const width = page.widthPt || 612;
        const height = page.heightPt || 792;
        // A record is one stroke now, so its id is the stroke's own id: the
        // same stroke keeps the same id across reloads and devices.
        const strokeId = item.id.includes("#") ? item.id.slice(item.id.lastIndexOf("#") + 1) : item.id;
        const count = (page.strokes ?? []).length;
        for (const [index, stroke] of (page.strokes ?? []).entries()) {
          const points: number[] = [];
          for (let i = 0; i + 1 < stroke.points.length; i += 2) {
            points.push(stroke.points[i] / width, stroke.points[i + 1] / height);
          }
          if (points.length < 2) continue;
          marks.push({
            id: count > 1 ? `${strokeId}-${index}` : strokeId,
            page: page.page + 1,
            points,
            pressures: stroke.pressures ?? [],
            tilts: stroke.tilts ?? [],
            azimuths: stroke.azimuths ?? [],
            colour: stroke.color ?? item.color ?? "#1f2329",
            tool: stroke.tool ?? "pen",
            nib: stroke.nib,
            tapered: stroke.tapered,
            width: stroke.width ?? 2 / 612,
            opacity: 1,
          });
        }
      }
      if (cancelled) return;
      marksRef.current = marks;
      highlightsRef.current = found;
      past.current = [];
      future.current = [];
      setHistoryDepth({ past: 0, future: 0 });
      setInkMarks(marks);
      const boxes: TextMark[] = [];
      for (const item of items) {
        const read = readTextBox(item);
        if (!read) continue;
        const id = markIdFromRecordId(item.id, "text") || item.id;
        textBoxes.current.set(id, read.box);
        boxes.push({
          id,
          page: read.box.page + 1,
          left: read.box.x / read.box.widthPt,
          top: read.box.y / read.box.heightPt,
          width: read.box.width / read.box.widthPt,
          size: read.box.size / read.box.heightPt,
          text: read.text,
          colour: read.colour,
          height: boxHeightFraction(read.box, read.text),
          dir: read.box.dir,
        });
      }
      textsRef.current = boxes;
      setTexts(boxes);
      setHighlights(found);
      inkLoaded.current = true;
      setMarksReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [status, url]);

  // Hiding the canvases that are far away is the whole of our scroll work, and
  // this is what it buys: a page rasterised at the display's full 2x is a three
  // to five megapixel surface, pdf.js keeps about nine of them alive as the
  // document scrolls, and keeping them all composited measured 55-66ms median
  // per scroll frame on a 40-page document against 27.5ms with the far ones
  // hidden, and nothing blank on screen.
  //
  // Raster scale is not ours to set: pdf.js draws each page at the scale we ask
  // for, which here is the full 2x, and it does not downshift while the
  // document is moving. So the tail that survives - the first paint of a newly
  // entering surface, measured at 141-182ms on a machine with no GPU - is the
  // sharpness-versus-smoothness trade, and we have not made it. Lowering the
  // scale while scrolling would remove that tail and soften the page; deferring
  // the paint instead would risk a blank page. Neither is a change to make
  // without deciding, in front of a device, that the current trade is wrong.
  //
  // Nothing here touches the ink: the layer draws in page fractions, so a
  // stroke lands in the same place at either raster scale.
  React.useEffect(() => {
    if (status !== "ready") return;
    const el = containerRef.current;
    if (!el) return;
    let frame: number | null = null;
    let idle: number | null = null;

    const canvases = () => Array.from(el.querySelectorAll<HTMLCanvasElement>(".pdfViewer .page canvas"));

    const paintVisibility = () => {
      frame = null;
      const view = el.getBoundingClientRect();
      for (const canvas of canvases()) {
        const rect = canvas.getBoundingClientRect();
        // One viewport of slack: a page is painted long before it is read, so
        // nothing ever scrolls into view blank.
        const near = rect.bottom > view.top - view.height && rect.top < view.bottom + view.height;
        canvas.style.visibility = near ? "" : "hidden";
      }
    };

    const showAll = () => {
      for (const canvas of canvases()) canvas.style.visibility = "";
    };

    const onScroll = () => {
      if (frame === null) frame = requestAnimationFrame(paintVisibility);
      if (idle !== null) window.clearTimeout(idle);
      idle = window.setTimeout(() => {
        showAll();
      }, SCROLL_SETTLE_MS);
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
      if (idle !== null) window.clearTimeout(idle);
      showAll();
    };
  }, [status]);

  // Saving waits for the hand to stop: a stroke is one write, not one per
  // pointer move. A page with no strokes loses its record, so an erased page
  // stays erased after a reload instead of coming back.
  React.useEffect(() => {
    if (status !== "ready" || !inkLoaded.current) return;
    const saveOnce = () => {
      const handle = handleRef.current;
      if (!handle) return;
      const runSave = async () => {
        // One record per stroke, so two devices marking the same page merge
        // instead of the newest write taking the whole page.
        const kept = new Set<string>();
        for (const mark of inkMarks) {
          const proxy = await handle.pdf.getPage(mark.page);
          const view = proxy.getViewport({ scale: 1 });
          const points: number[] = [];
          for (let i = 0; i + 1 < mark.points.length; i += 2) {
            points.push(mark.points[i] * view.width, mark.points[i + 1] * view.height);
          }
          const stroke: InkStroke = {
            points,
            pressures: mark.pressures,
            tilts: mark.tilts,
            azimuths: mark.azimuths,
            width: mark.width,
            color: mark.colour,
            tool: mark.tool,
            tapered: mark.tapered,
            nib: mark.nib,
          };
          const id = markRecordId(source, "ink", mark.page, mark.id);
          kept.add(id);
          // Already on disk, unchanged since: nothing to write.
          if (savedMarks.current.get(mark.id) === mark) continue;
          await annotationsStore.save({
            id,
            kind: "ink",
            source: { type: "pdf", path: source, title },
            anchor: {
              kind: "ink",
              page: mark.page - 1,
              widthPt: view.width,
              heightPt: view.height,
              strokes: [stroke],
            },
            color: mark.colour,
          });
          savedMarks.current.set(mark.id, mark);
        }
        for (const id of Array.from(savedMarks.current.keys())) {
          if (!inkMarks.some((mark) => mark.id === id)) savedMarks.current.delete(id);
        }
        // One record per highlight mark, not per page: two colours on the same
        // page have to merge and delete separately, the same rule the strokes
        // follow. A page record written by an older build is left for the
        // removal pass below, which tombstones it once its mark is saved again.
        const keptHighlights = new Set<string>();
        for (const mark of highlights) {
          const proxy = await handle.pdf.getPage(mark.page);
          const view = proxy.getViewport({ scale: 1 });
          const rects: number[] = [];
          for (let i = 0; i + 3 < mark.rects.length; i += 4) {
            rects.push(
              mark.rects[i] * view.width,
              mark.rects[i + 1] * view.height,
              mark.rects[i + 2] * view.width,
              mark.rects[i + 3] * view.height,
            );
          }
          const id = markRecordId(source, "highlight", mark.page, mark.id);
          keptHighlights.add(id);
          if (savedHighlights.current.get(mark.id) === mark) continue;
          await annotationsStore.save({
            id,
            kind: "highlight",
            source: { type: "pdf", path: source, title },
            anchor: {
              kind: "rects",
              page: mark.page - 1,
              widthPt: view.width,
              heightPt: view.height,
              rects,
              quote: mark.quote || undefined,
            },
            color: mark.colour,
          });
          savedHighlights.current.set(mark.id, mark);
        }
        for (const id of Array.from(savedHighlights.current.keys())) {
          if (!highlights.some((mark) => mark.id === id)) savedHighlights.current.delete(id);
        }
        const existing = await annotationsStore.listForSource(source);
        for (const item of existing) {
          // An erased stroke loses its record, which is the whole record now.
          if (item.kind === "ink" && !kept.has(item.id)) {
            await annotationsStore.remove(item.id);
          }
          if (item.kind === "highlight" && !keptHighlights.has(item.id)) {
            await annotationsStore.remove(item.id);
          }
        }
      };
      // One retry before saying anything: a locked upgrade or a disk that was
      // momentarily full should not cost the student their stroke.
      void runSave()
        .then(() => { setSaveFailed(false); setNotesRevision((n) => n + 1); })
        .catch(() => runSave().then(() => setSaveFailed(false)).catch(() => setSaveFailed(true)));
    };
    // Short enough that a stroke is durable before the hand has moved to the
    // next one, long enough that a fast sequence of strokes is one pass.
    const timer = window.setTimeout(saveOnce, 200);
    // A reload, a closed tab or an app sent to the background inside that 700ms
    // used to lose the stroke: the write had not started. The same save runs at
    // once when the page is going away, and the timer is dropped so it cannot
    // run twice.
    flushSave.current = () => {
      window.clearTimeout(timer);
      saveOnce();
    };
    return () => {
      window.clearTimeout(timer);
      flushSave.current = null;
    };
  }, [inkMarks, highlights, status, url, title]);

  // pagehide and a hidden document are the pair that actually fire on iOS
  // Safari when a tab is closed or the app is backgrounded; beforeunload does
  // not fire there at all.
  React.useEffect(() => {
    const flush = () => flushSave.current?.();
    const onHide = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, []);

  // Read the notes off this document's records. Cheap enough to redo after each
  // save pass, and it means a note written on the iPad shows up here as soon as
  // the sync brings the record over.
  React.useEffect(() => {
    if (status !== "ready") return;
    let cancelled = false;
    void annotationsStore
      .listForSource(source)
      .then((items) => {
        if (cancelled) return;
        const next: Record<string, string> = {};
        for (const item of items) {
          if (item.note && item.note.trim()) next[item.id] = item.note;
        }
        setNotes(next);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [source, status, notesRevision]);

  // The marks as a text file: the JSON backup brings them back into Osler, this
  // is for reading them anywhere else.
  const exportMarks = React.useCallback(() => {
    const rows = markRows(source, marksRef.current, highlightsRef.current, notes, textsRef.current);
    const text = marksMarkdown(title, rows);
    const blob = new Blob([text], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = digestFilename(title);
    link.click();
    URL.revokeObjectURL(url);
  }, [source, title, notes]);

  const writeNote = React.useCallback((recordId: string, note: string) => {
    setNotes((prev) => {
      const next = { ...prev };
      if (note) next[recordId] = note;
      else delete next[recordId];
      return next;
    });
    void annotationsStore
      .updateNote(recordId, note)
      .catch(() => setNotesRevision((n) => n + 1));
  }, []);

  // The marks list: going to a page, and taking one mark off it. A delete is a
  // commit like any other, so it is one undo away and the save pass writes the
  // tombstone for the record it left behind.
  const goToPage = React.useCallback((page: number) => {
    const handle = handleRef.current;
    if (!handle) return;
    if (page < 1 || page > handle.viewer.pagesCount) return;
    handle.viewer.currentPageNumber = page;
    setPage(page);
  }, []);

  const removeMark = React.useCallback(
    (row: { id: string; recordId: string }) => {
      commit(
        marksRef.current.filter((mark) => mark.id !== row.id),
        highlightsRef.current.filter((mark) => mark.id !== row.id),
      );
      // A note made from this mark is about this mark. Left behind it becomes a
      // page of prose with nothing to open it from, so it goes with the mark,
      // as a tombstone, the same way the mark's own record does.
      void notesStore.delete(noteIdFor(row.recordId)).catch(() => {});
    },
    [commit],
  );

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

  return (
    <div className="osler-pdf-reader relative flex flex-1 min-h-0 flex-col bg-muted/40 dark:bg-black/30">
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
          margin: 12px auto;
          border: none;
          border-radius: 12px;
          box-shadow: 0 1px 2px rgba(0,0,0,.10), 0 12px 32px rgba(0,0,0,.14);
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
        /* The layer sits over the pages but takes the pointer only when a tool
           that draws is armed: reading and scrolling are untouched. */
        .osler-pdf-reader .pdfViewer {
          position: relative;
        }
        .osler-ink-layer {
          position: absolute;
          inset: 0;
          pointer-events: none;
          z-index: 3;
        }
        .osler-ink-page {
          position: absolute;
          overflow: visible;
        }
        .osler-ink-selected {
          filter: drop-shadow(0 0 1px rgba(79, 140, 255, 0.9));
          stroke-dasharray: none;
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
          ref={(node) => {
            containerRef.current = node;
            setContainer(node);
          }}
          // `osler-page` is how the shared hide-on-scroll controller finds a
          // scroller; `!pb-0` keeps the app's mobile tab-bar reserve out of the
          // document, which already sits above that bar.
          className="osler-pdf-scroll osler-page absolute inset-0 overflow-auto overscroll-contain !pb-0"
          style={{ touchAction: "pan-y pinch-zoom", WebkitOverflowScrolling: "touch" }}
          aria-label={title}
        >
          <div ref={viewerRef} className="pdfViewer" />
          <InkLayer
            container={container}
            revision={inkRevision}
            tool={INK_TOOLS.includes(tool) ? (tool as LayerTool) : "none"}
            onUndoTap={undo}
            colour={activePen.colour}
            weight={activePen.size}
            opacity={activePen.opacity}
            pressure={activePen.pressure}
            tilt={activePen.tilt}
            fingerDraws={fingerDraws}
            texts={texts}
            editingText={editingText}
            onPlaceText={placeText}
            onEditText={setEditingText}
            onMoveText={moveText}
            onTextMoved={commitText}
            onRemoveTexts={removeTexts}
            onTextChange={changeText}
            onTextCommit={commitText}
            nibAngle={activePen.nibAngle}
            marks={inkMarks}
            onMarks={(next) => commit(next, highlightsRef.current)}
            highlights={highlights}
            onHighlights={(next) => commit(marksRef.current, next)}
            onReplace={(next) => commit(next.marks, next.highlights)}
            onSelection={setInkSelection}
            onSelectionActions={(actions) => { selectionActions.current = actions; }}
            labels={{ lassoHint: t("pdf.reader.tool.lasso") }}
          />
        </div>
        {inkSelection > 0 && (
          <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center">
            <div className={cn(BAR_MATERIAL, "pointer-events-auto flex items-center gap-1 rounded-full px-2 py-1 text-[13px]")}>
              <span className="px-1.5 tabular-nums text-foreground/65">
                {t("pdf.reader.selection", { count: inkSelection })}
              </span>
              <button
                type="button"
                onClick={() => selectionActions.current?.remove()}
                className="rounded-full bg-destructive px-3 py-1 text-xs font-medium text-white outline-none transition-transform focus-visible:ring-2 focus-visible:ring-ring active:scale-95"
              >
                {t("pdf.reader.selectionDelete")}
              </button>
              <button
                type="button"
                onClick={() => selectionActions.current?.clear()}
                aria-label={t("pdf.reader.selectionClear")}
                title={t("pdf.reader.selectionClear")}
                className="grid size-7 place-items-center rounded-full text-foreground/55 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
        )}
        {status === "ready" && (
          <MarksPanel
            rows={markRows(source, inkMarks, highlights, notes, texts)}
            ready={marksReady}
            open={marksOpen}
            onToggle={() => setMarksOpen((was) => !was)}
            onJump={goToPage}
            onDelete={removeMark}
            onNote={writeNote}
            onExport={exportMarks}
            labels={{
              title: t("pdf.reader.marks"),
              empty: t("pdf.reader.marks.empty"),
              page: t("pdf.reader.marks.page"),
              ink: t("pdf.reader.marks.ink"),
              highlight: t("pdf.reader.marks.highlight"),
              go: t("pdf.reader.marks.go"),
              remove: t("pdf.reader.marks.remove"),
              close: t("pdf.reader.marks.close"),
              note: t("pdf.reader.marks.note"),
              noteSave: t("pdf.reader.marks.noteSave"),
              noteCancel: t("pdf.reader.marks.noteCancel"),
              notePlaceholder: t("pdf.reader.marks.notePlaceholder"),
              export: t("pdf.reader.marks.export"),
            }}
          />
        )}
        {saveFailed && status === "ready" && (          <div role="status" className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center">
            <p className="rounded-full bg-warning-soft px-3 py-1 text-xs font-medium text-warning">
              {t("pdf.reader.saveFailed")}
            </p>
          </div>
        )}
        {status === "loading" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("pdf.reader.loading")}</p>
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
        <AnnotationsBar
          tool={tool}
          onTool={setTool}
          settings={activePen}
          onSettings={patchPen}
          toolColours={{
            pen: toolSettings.pen.colour,
            chisel: toolSettings.chisel.colour,
            mono: toolSettings.mono.colour,
            marker: toolSettings.marker.colour,
            pencil: toolSettings.pencil.colour,
          }}
          fingerDraws={fingerDraws}
          onFingerDraws={setFingerDraws}
          onToggleMarks={() => setMarksOpen((was) => !was)}
          canUndo={historyDepth.past > 0}
          canRedo={historyDepth.future > 0}
          onUndo={undo}
          onRedo={redo}
          labels={{
            toolbar: t("pdf.reader.toolbar"),
            add: t("pdf.reader.add"),
            addText: t("pdf.reader.addText"),
            addHighlight: t("pdf.reader.addHighlight"),
            marks: t("pdf.reader.marks"),
            customColour: t("pdf.reader.customColour"),
            colours: {
              ink: t("pdf.reader.colour.ink"),
              blue: t("pdf.reader.colour.blue"),
              green: t("pdf.reader.colour.green"),
              amber: t("pdf.reader.colour.amber"),
              coral: t("pdf.reader.colour.coral"),
              violet: t("pdf.reader.colour.violet"),
            },
            barPosition: t("pdf.reader.barPosition"),
            dock: {
              bottom: t("pdf.reader.dock.bottom"),
              top: t("pdf.reader.dock.top"),
              left: t("pdf.reader.dock.left"),
              right: t("pdf.reader.dock.right"),
            },
            undo: t("pdf.reader.undo"),
            redo: t("pdf.reader.redo"),
            weight: t("pdf.reader.weight"),
            opacity: t("pdf.reader.opacity"),
            pressure: t("pdf.reader.pressure"),
            tilt: t("pdf.reader.tilt"),
            nibAngle: t("pdf.reader.nibAngle"),
            minimise: t("pdf.reader.minimise"),
            expand: t("pdf.reader.expand"),
            more: t("pdf.reader.more"),
            notYet: t("pdf.reader.tool.notYet"),
            finger: t("pdf.reader.finger"),
            fingerHint: t("pdf.reader.fingerHint"),
            tools: {
              pen: t("pdf.reader.tool.pen"),
              chisel: t("pdf.reader.tool.chisel"),
              mono: t("pdf.reader.tool.mono"),
              marker: t("pdf.reader.tool.marker"),
              eraser: t("pdf.reader.tool.eraser"),
              lasso: t("pdf.reader.tool.lasso"),
              ruler: t("pdf.reader.tool.ruler"),
              pan: t("pdf.reader.tool.pan"),
              text: t("pdf.reader.tool.text"),
              pencil: t("pdf.reader.tool.pencil"),
            },
          }}
          meta={
            <>
              <button
                type="button"
                onClick={() => applyScale(stepZoom(scale, -1))}
                aria-label={t("pdf.reader.zoomOut")}
                title={t("pdf.reader.zoomOut")}
                className="grid size-9 place-items-center rounded-xl text-foreground/60 outline-none transition-[background-color,color,transform] duration-150 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none"
              >
                <Minus className="size-4" />
              </button>
              <button
                type="button"
                onClick={fitToWidth}
                aria-label={t("pdf.reader.fitWidth")}
                title={t("pdf.reader.fitWidth")}
                className="flex h-9 items-center gap-1 rounded-xl px-2 text-xs font-medium tabular-nums text-foreground/65 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Rows3 className="size-4" />
                {fitWidth ? t("pdf.reader.fit") : formatPercent(lang, Math.round(scale * 100))}
              </button>
              <button
                type="button"
                onClick={() => applyScale(stepZoom(scale, 1))}
                aria-label={t("pdf.reader.zoomIn")}
                title={t("pdf.reader.zoomIn")}
                className="grid size-9 place-items-center rounded-xl text-foreground/60 outline-none transition-[background-color,color,transform] duration-150 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none"
              >
                <Plus className="size-4" />
              </button>
              <span className="px-1.5 text-xs font-medium tabular-nums text-foreground/55">
                {t("pdf.reader.pageOf", { page, total: pageCount })}
              </span>
            </>
          }
        />
      )}
    </div>
  );
}
