"use client";

/**
 * The Osler PDF reader — our page, not the browser's viewer, and not a
 * foreign engine either.
 *
 * pdf.js parses and rasterises; everything else is ours and written for
 * this surface: a virtualised column of pages (only the pages near the
 * viewport hold a canvas, so a 60-page handout scrolls like a 6-page one),
 * pinch and ctrl-wheel zoom that preview on the compositor and re-raster
 * once when the gesture settles, search, outline and thumbnails, and the
 * mark-up tray at the bottom. The pen writes, the finger scrolls: ink
 * lives in its own layer over the pages and never competes with the
 * scroller for a gesture (see ink-layer / ink-input).
 *
 * Loaded only when a PDF is opened: pdf.js and its worker are heavy, and
 * no article page should pay for them.
 */

import * as React from "react";
import { Eye, Loader2 } from "lucide-react";
import { ReaderIcon } from "./tool-icons";
import { setImmersiveMode } from "../immersive-mode";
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
  TOOL_SETTINGS_KEY,
  readPenPresets,
  readToolSettings,
  serialiseToolSettings,
  type AnnotationToolId,
  type PenPreset,
  type ToolSettings,
} from "@/lib/osler/annotation-tools";
import { notes as notesStore, settings } from "@/lib/osler/storage";
import { DRAW_INPUT_MODE_KEY, pointerMayPaint, readDrawInputMode, readerOwnsContextMenu, toolDrawsInk, toolHoldsHostGestures, type DrawInputMode } from "@/lib/osler/ink-input";
import { SMART_INK_KEY, readSmartInk } from "@/lib/osler/ink-smart";
import { CHROME_SCROLL_END_MS, chromeReducer, initialChromeState } from "@/lib/osler/pdf-chrome";
import { DEFAULT_TOOLBAR_DOCK, TOOLBAR_DOCK_KEY, readToolbarDock, serialiseToolbarDock, type ToolbarDock } from "@/lib/osler/pdf-toolbar-dock";
import { formatPercent } from "@/lib/number-format";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";

import type { InkAnchor, InkStroke } from "@/lib/osler/annotations";
import { useI18n } from "../i18n-provider";
import { clampScale, fitScale, stepZoom } from "./pdf-scale";

type PdfJsModule = typeof import("pdfjs-dist/build/pdf.mjs");
// pdfjs-dist's shipped types for the .mjs entry omit half the document API
// this reader uses; name the surface we depend on rather than casting at
// every call site.
type PdfPageProxy = any;
type PdfDoc = Omit<Awaited<ReturnType<PdfJsModule["getDocument"]>["promise"]>, "getPage"> & {
  getPage(pageNumber: number): Promise<PdfPageProxy>;
  getOutline(): Promise<any[] | null>;
  getDestination(id: string): Promise<any[] | null>;
  getPageIndex(ref: any): Promise<number>;
};

interface ViewerHandle {
  pdfjs: PdfJsModule;
  /** The document, for page sizes: ink is stored in the page's own points. */
  pdf: PdfDoc;
  destroy: () => void;
}

interface OutlineItem { title: string; page: number; depth: number }
interface SearchHit { page: number; snippet: string }

/** A box's height as a fraction of its page, so a lasso and a tap use the
 *  rectangle that is on screen rather than a guess. */
function boxHeightFraction(box: BoxAnchor, text: string): number {
  return boxHeight(text, box.width, box.size) / box.heightPt;
}

/** The tools our own ink layer answers for. */
const INK_TOOLS: BarTool[] = ["pen", "chisel", "mono", "pencil", "eraser", "lasso", "ruler", "pan", "text", "marker"];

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
  /** Told when any tool is in the hand — pen, highlighter, eraser, lasso,
   *  ruler, text, pan — so the host can hold its own swipe-back/dismiss
   *  gesture off while the tool works. False again when the tool is put
   *  down and when the reader unmounts. */
  onDrawingChange?: (drawing: boolean) => void;
  /** Back to wherever the document was opened from. When present the
   *  reader's floating chrome carries it, and the host needs no header
   *  bar of its own above the page. */
  onBack?: () => void;
  /** Download / open-in-new-tab for the file itself, in the same chrome. */
  showFileActions?: boolean;
}

export function PdfReader({ url, title, startPage, sourcePath, onFailed, onDrawingChange, onBack, showFileActions }: PdfReaderProps) {
  // What marks are filed under. Falls back to the URL for a caller that has no
  // path, which the store then canonicalises.
  const source = React.useMemo(() => canonicalSourcePath(sourcePath ?? url) || url, [sourcePath, url]);
  const { t, lang } = useI18n();
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const columnRef = React.useRef<HTMLDivElement | null>(null);
  const handleRef = React.useRef<ViewerHandle | null>(null);

  const [status, setStatus] = React.useState<"loading" | "ready" | "failed">("loading");
  const [retryNonce, setRetryNonce] = React.useState(0);
  // The failure callback, held in a ref so a new identity from the caller does
  // not tear down and re-boot the document.
  const onFailedRef = React.useRef(onFailed);
  onFailedRef.current = onFailed;
  const [tool, setTool] = React.useState<BarTool>("none");
  // Who may work an armed tool: pencil only (a finger moves the page) or
  // touch drawing (a finger marks it). A preference, remembered like the
  // pens; touch is the default it has always behaved as.
  const [inputMode, setInputMode] = React.useState<DrawInputMode>("touch");
  const inputModeLoaded = React.useRef(false);
  React.useEffect(() => {
    let cancelled = false;
    void settings.get(DRAW_INPUT_MODE_KEY).then((raw) => {
      if (cancelled) return;
      inputModeLoaded.current = true;
      setInputMode(readDrawInputMode(raw));
    }).catch(() => { inputModeLoaded.current = true; });
    return () => { cancelled = true; };
  }, []);
  const changeInputMode = React.useCallback((mode: DrawInputMode) => {
    setInputMode(mode);
    if (inputModeLoaded.current) void settings.set(DRAW_INPUT_MODE_KEY, mode).catch(() => {});
  }, []);
  // Smart shapes and scribble-to-erase: on unless switched off in the
  // bar's more menu. The hold is the intent signal, so the default
  // cannot rewrite handwriting; the switch is remembered like the
  // input mode, on the account.
  const [smartInk, setSmartInk] = React.useState(true);
  const smartInkLoaded = React.useRef(false);
  React.useEffect(() => {
    let cancelled = false;
    void settings.get(SMART_INK_KEY).then((raw) => {
      if (cancelled) return;
      smartInkLoaded.current = true;
      setSmartInk(readSmartInk(raw));
    }).catch(() => { smartInkLoaded.current = true; });
    return () => { cancelled = true; };
  }, []);
  const changeSmartInk = React.useCallback((on: boolean) => {
    setSmartInk(on);
    if (smartInkLoaded.current) void settings.set(SMART_INK_KEY, on ? "on" : "off").catch(() => {});
  }, []);
  // Where the mark-up bar is docked: a preference on the account, in
  // the synced settings store like the pens, so the bar is where the
  // student left it on the next device. Re-read when a sync merge
  // lands new settings, so a move made elsewhere arrives here too.
  const [toolbarDock, setToolbarDock] = React.useState<ToolbarDock>(DEFAULT_TOOLBAR_DOCK);
  const dockLoaded = React.useRef(false);
  React.useEffect(() => {
    let cancelled = false;
    const load = () => {
      void settings.get(TOOLBAR_DOCK_KEY).then((raw) => {
        if (cancelled) return;
        dockLoaded.current = true;
        setToolbarDock(readToolbarDock(raw));
      }).catch(() => { dockLoaded.current = true; });
    };
    load();
    window.addEventListener("osler-settings-changed", load);
    return () => { cancelled = true; window.removeEventListener("osler-settings-changed", load); };
  }, []);
  const changeToolbarDock = React.useCallback((dock: ToolbarDock) => {
    setToolbarDock(dock);
    if (dockLoaded.current) void settings.set(TOOLBAR_DOCK_KEY, serialiseToolbarDock(dock)).catch(() => {});
  }, []);
  // Any tool in the hand holds the host's horizontal gestures off: a stroke,
  // a lasso loop, a ruled line or an edge pan must never be read as a swipe
  // back. The host owns that gesture, so it is told rather than guessed —
  // about every tool, not only the ones that put ink down (the lasso, ruler
  // and pan used to slip through and dismiss the page mid-gesture).
  // Reading a PDF hides the app's main bar, the way reading an article
  // in the Library does — on every form factor, because the iPad is
  // where the bar costs the most page. The reader's own floating chrome
  // carries back, page and zoom, so nothing is stranded.
  React.useEffect(() => {
    setImmersiveMode(true);
    return () => setImmersiveMode(false);
  }, []);
  const toolArmed = toolHoldsHostGestures(tool);
  React.useEffect(() => {
    onDrawingChange?.(toolArmed);
  }, [toolArmed, onDrawingChange]);
  // Unmount hands the gesture back even if a tool was still in hand, so a
  // host never stays swipe-disabled behind a reader that is gone. A ref,
  // because the callback's identity is the host's to change.
  const onDrawingChangeRef = React.useRef(onDrawingChange);
  onDrawingChangeRef.current = onDrawingChange;
  React.useEffect(() => () => onDrawingChangeRef.current?.(false), []);
  // Each pen keeps its own size, colour, opacity and switches. The bar shows
  // the armed pen's set; with no pen in hand it shows the last one used, so
  // the colour dots never go blank between strokes.
  const [toolSettings, setToolSettings] =
    React.useState<Record<AnnotationToolId, ToolSettings>>(DEFAULT_TOOL_SETTINGS);
  const [lastPen, setLastPen] = React.useState<AnnotationToolId>("pen");
  // Extra pens the student added, unlimited, persisted with the pens.
  const [penPresets, setPenPresets] = React.useState<PenPreset[]>([]);
  const [activePresetId, setActivePresetId] = React.useState<string | null>(null);
  const penInHand: AnnotationToolId = ANNOTATION_TOOL_IDS.includes(tool as AnnotationToolId)
    ? (tool as AnnotationToolId)
    : lastPen;
  const activePen = toolSettings[penInHand];
  const [inkSelection, setInkSelection] = React.useState(0);
  const selectionActions = React.useRef<{ remove: () => void; clear: () => void } | null>(null);
  // Whether the list of this document's marks is open.
  const [marksOpen, setMarksOpen] = React.useState(false);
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
  // Undo belongs to the marks now: pdf.js used to own them, but it no
  // longer draws anything, so its history was empty and the bar's buttons did
  // nothing. A snapshot is the whole set of marks, which is small enough that
  // keeping a hundred of them costs less than tracking deltas.
  // A snapshot is everything a student can put on a page and take off again:
  // strokes, highlights, typed boxes, and the anchors the boxes are stored as.
  // A box that could be dragged but not undone would be the one kind of mark
  // that has to be fixed by hand, which is worse than not moving it at all.
  type MarksSnapshot = { marks: InkMark[]; highlights: HighlightMark[]; texts: TextMark[]; boxes: Map<string, BoxAnchor> };
  const past = React.useRef<MarksSnapshot[]>([]);
  const marksRef = React.useRef<InkMark[]>([]);
  const highlightsRef = React.useRef<HighlightMark[]>([]);
  const [historyDepth, setHistoryDepth] = React.useState({ past: 0 });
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
  const pageRef = React.useRef(1);
  pageRef.current = page;
  const [pageCount, setPageCount] = React.useState(0);
  const [fitWidth, setFitWidth] = React.useState(true);
  // Every page's size in PDF points, known before any page rasterises, so
  // the column has its final height from the first frame and scrolling
  // never jumps as pages arrive.
  const [pageSizes, setPageSizes] = React.useState<Array<{ width: number; height: number }>>([]);
  const [panel, setPanel] = React.useState<"none" | "outline" | "thumbs" | "search">("none");
  // Chrome hides while writing or scrolling and stays hidden until the
  // student asks for it: one finger tap, or the eye in the corner that
  // appears only while the chrome is hidden. No idle timer brings it
  // back (Eyad, 2026-12-27:
  // waiting two seconds every time was the hassle). The decision is the
  // pdf-chrome state machine; here we only feed it events.
  const [chrome, dispatchChrome] = React.useReducer(chromeReducer, initialChromeState);
  const chromeHidden = chrome.hidden;
  const chromeRef = React.useRef(chrome);
  chromeRef.current = chrome;
  const [barPanelsOpen, setBarPanelsOpen] = React.useState(false);
  const [focusInChrome, setFocusInChrome] = React.useState(false);
  const chromeHeld = panel !== "none" || marksOpen || editingText !== null || barPanelsOpen || focusInChrome;
  React.useEffect(() => {
    dispatchChrome({ type: "hold", held: chromeHeld });
  }, [chromeHeld]);
  // Belt and braces with the page CSS: a selection must not start on the
  // page surface at all — the page, the margins around it, the ink (a drag
  // that began on paper used to highlight glyphs under the ink, and one
  // that began in a margin still raised the callout). Editors are exempt —
  // a typed box, a search field, anything editable selects exactly as
  // before, here and outside the page. React has no onSelectStart prop, so
  // this is a plain listener on the scroller.
  React.useEffect(() => {
    if (!container) return;
    const onSelectStart = (event: Event) => {
      const target = event.target as HTMLElement;
      if (target.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
    };
    container.addEventListener("selectstart", onSelectStart);
    return () => container.removeEventListener("selectstart", onSelectStart);
  }, [container]);
  const userScrollAt = React.useRef(0);
  const lastScrollTop = React.useRef(0);
  const lastScrollEventAt = React.useRef(0);
  const scrollEndTimer = React.useRef<number | null>(null);
  React.useEffect(() => () => {
    if (scrollEndTimer.current !== null) window.clearTimeout(scrollEndTimer.current);
  }, []);
  // Pointers on the page, for telling a stroke from a tap from a pinch. A
  // touch arriving while the pen is down is a palm, not a second finger.
  const chromePointers = React.useRef(new Map<number, string>());
  const chromePointer = React.useRef<{ id: number; x: number; y: number; at: number; stroke: boolean; moved: boolean } | null>(null);
  const chromePinch = React.useRef(false);
  const [outline, setOutline] = React.useState<OutlineItem[]>([]);
  const [query, setQuery] = React.useState("");
  const [hits, setHits] = React.useState<SearchHit[]>([]);
  const [searching, setSearching] = React.useState(false);
  const pageEls = React.useRef(new Map<number, HTMLDivElement>());
  const scaleRef = React.useRef(1);
  scaleRef.current = scale;
  const firstPageWidth = React.useRef<number>(0);
  // Applied once per document, when the pages first lay out: the prop says
  // where the document starts, it is not a page the reader keeps jumping
  // back to. Keyed by url+page so a new document (or a late-arriving prop)
  // still lands on its page, and scrolling away is never undone.
  const startPageApplied = React.useRef<string | null>(null);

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
        setPenPresets(readPenPresets(raw));
      })
      .catch(() => { pensLoaded.current = true; });
    return () => { cancelled = true; };
  }, []);
  React.useEffect(() => {
    if (!pensLoaded.current) return;
    // The pens are preferences: one settings record, never an annotation
    // record, so a sync merge or a restore of the marks cannot touch them and
    // they cannot touch a stroke.
    void settings.set(TOOL_SETTINGS_KEY, serialiseToolSettings(toolSettings, penPresets)).catch(() => {});
  }, [toolSettings, penPresets]);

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
    setHistoryDepth({ past: past.current.length });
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
    setHistoryDepth({ past: past.current.length });
  }, []);

  // Undo only, by Eyad's decision: no redo in the bar, so no redo stack.
  const undo = React.useCallback(() => {
    const previous = past.current.pop();
    if (!previous) return;
    restore(previous);
  }, [restore]);

  // Clear the page being read: every stroke, highlight and typed box on
  // it, as one undo step. The save pass tombstones the ink/highlight
  // records it no longer sees; typed boxes lose theirs here, the same
  // way removeTexts does it, so a cleared page stays cleared on reload
  // and undo brings the records back with the marks.
  const clearCurrentPage = React.useCallback(() => {
    const target = pageRef.current;
    const goneTexts = textsRef.current.filter((mark) => mark.page === target);
    if (
      !marksRef.current.some((mark) => mark.page === target) &&
      !highlightsRef.current.some((mark) => mark.page === target) &&
      !goneTexts.length
    ) return;
    remember();
    marksRef.current = marksRef.current.filter((mark) => mark.page !== target);
    highlightsRef.current = highlightsRef.current.filter((mark) => mark.page !== target);
    textsRef.current = textsRef.current.filter((mark) => mark.page !== target);
    setInkMarks(marksRef.current);
    setHighlights(highlightsRef.current);
    setTexts(textsRef.current);
    for (const mark of goneTexts) {
      textBoxes.current.delete(mark.id);
      void annotationsStore.remove(markRecordId(source, "text", mark.page, mark.id)).catch(() => {});
    }
  }, [remember, source]);

  // A typed box: placed where the tap was, then typed into. The record is
  // written when the typing stops, and a box left empty is a box thrown away,
  // so a stray tap does not leave a blank rectangle on the page.
  const placeText = React.useCallback(
    (page: number, u: number, v: number) => {
      // Synchronous, on purpose: a tap with the text tool opens
      // writing at once. The async version awaited the page's text
      // before placing anything, so the tap landed, nothing appeared,
      // the keyboard never opened (iOS only opens it inside the
      // gesture), and the tool read as broken. The page's size is
      // already known, and its reading direction is on its text layer.
      const size = pageSizes[page - 1];
      if (!size) return;
      const pageEl = pageEls.current.get(page);
      const pageText = pageEl?.querySelector(".textLayer")?.textContent ?? "";
      const dir = pageDirection(pageText);
      const box = placeTextBox(
        { x: u * size.width, y: v * size.height },
        { widthPt: size.width, heightPt: size.height, page: page - 1 },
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
    [activePen.colour, pageSizes],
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
      // Editing colour/weight while a preset is active edits that preset,
      // so the chip the student taps next time is the pen they left.
      setPenPresets((prev) => prev.map((preset) => (
        preset.id === activePresetId && preset.tool === penInHand
          ? { ...preset, colour: patch.colour ?? preset.colour, size: patch.size ?? preset.size, opacity: patch.opacity ?? preset.opacity, nibAngle: patch.nibAngle ?? preset.nibAngle }
          : preset
      )));
    },
    [penInHand, activePresetId],
  );

  const applyPreset = React.useCallback((id: string) => {
    const preset = penPresets.find((p) => p.id === id);
    if (!preset) return;
    setActivePresetId(id);
    setTool(preset.tool);
    setToolSettings((prev) => ({
      ...prev,
      [preset.tool]: { ...prev[preset.tool], colour: preset.colour, size: preset.size, opacity: preset.opacity, nibAngle: preset.nibAngle },
    }));
  }, [penPresets]);

  const addPreset = React.useCallback(() => {
    const preset: PenPreset = {
      id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      tool: penInHand,
      colour: activePen.colour,
      size: activePen.size,
      opacity: activePen.opacity,
      nibAngle: activePen.nibAngle,
    };
    setPenPresets((prev) => [...prev, preset]);
    setActivePresetId(preset.id);
  }, [penInHand, activePen]);

  const removePreset = React.useCallback((id: string) => {
    setPenPresets((prev) => prev.filter((p) => p.id !== id));
    setActivePresetId((was) => (was === id ? null : was));
  }, []);

  // Load pdf.js and the document, learn every page's size, then hand the
  // column to the virtualised renderer below. Page sizes come first and
  // rasterisation second: a column that grows as pages arrive is a column
  // that jumps under the finger.
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    let handle: ViewerHandle | null = null;

    const boot = async () => {
      try {
        const pdfjs = await import("pdfjs-dist/build/pdf.mjs");
        if (cancelled) return;
        pdfjs.GlobalWorkerOptions.workerPort = new Worker(
          new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
          { type: "module" }
        );
        const task = pdfjs.getDocument({ url });
        const pdf = await task.promise;
        if (cancelled) {
          await task.destroy();
          return;
        }
        // Sizes in batches: metadata only, no rasterising, and a long
        // handout does not serialise sixty round trips to the worker.
        const sizes: Array<{ width: number; height: number }> = [];
        for (let start = 1; start <= pdf.numPages; start += 16) {
          const batch = await Promise.all(
            Array.from({ length: Math.min(16, pdf.numPages - start + 1) }, (_, i) =>
              pdf.getPage(start + i).then((proxy) => {
                const view = proxy.getViewport({ scale: 1 });
                return { width: view.width, height: view.height };
              }),
            ),
          );
          sizes.push(...batch);
          if (cancelled) return;
        }
        handle = {
          pdfjs,
          pdf: pdf as PdfDoc,
          destroy: () => { void task.destroy().catch(() => {}); },
        };
        handleRef.current = handle;
        firstPageWidth.current = sizes[0]?.width ?? 0;
        setPageSizes(sizes);
        setPageCount(pdf.numPages);
        const width = container.clientWidth;
        if (width && sizes[0]) {
          const fitted = fitScale(sizes[0], width);
          scaleRef.current = fitted;
          setScale(fitted);
          setFitWidth(true);
        }
        setStatus("ready");
        // The outline is a nicety, never a gate: a document without one
        // still opens, and a broken destination drops its row.
        void (pdf as PdfDoc).getOutline().then(async (items) => {
          if (cancelled || !items?.length) return;
          const flat: OutlineItem[] = [];
          const walk = async (nodes: typeof items, depth: number): Promise<void> => {
            for (const node of nodes) {
              try {
                const dest = typeof node.dest === "string" ? await (pdf as PdfDoc).getDestination(node.dest) : node.dest;
                const ref = dest?.[0];
                const index = typeof ref === "object" && ref ? await (pdf as PdfDoc).getPageIndex(ref) : Number(ref);
                if (Number.isFinite(index)) flat.push({ title: node.title, page: index + 1, depth });
              } catch { /* one bad destination is one missing row */ }
              if (node.items?.length) await walk(node.items, depth + 1);
            }
          };
          await walk(items, 0);
          if (!cancelled) setOutline(flat);
        }).catch(() => {});
      } catch (error) {
        if (!cancelled) {
          console.error("[osler/pdf-reader] could not open the document", error);
          setStatus("failed");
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
  }, [url, retryNonce]);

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
            opacity: stroke.opacity ?? (stroke.tool === "marker" ? 0.55 : 1),
          });
        }
      }
      if (cancelled) return;
      marksRef.current = marks;
      highlightsRef.current = found;
      past.current = [];
      setHistoryDepth({ past: 0 });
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
    })();
    return () => {
      cancelled = true;
    };
  }, [status, url]);

  // The virtualised renderer. A page holds a canvas and a text layer only
  // while it is near the viewport; far pages are exact-size placeholders.
  // That is the whole scroll story: the compositor moves a column of
  // boxes, and at most a handful of rasters exist at any moment, however
  // long the document is. Re-rasterising happens at the settled scale —
  // during a pinch the existing raster is transform-scaled (see the zoom
  // gesture below), so no frame ever waits on pdf.js.
  const renderState = React.useRef(new Map<number, { scale: number; cancel: () => void }>());
  React.useEffect(() => {
    if (status !== "ready" || !pageSizes.length) return;
    const container = containerRef.current;
    const handle = handleRef.current;
    if (!container || !handle) return;
    let disposed = false;

    const renderPage = async (pageNumber: number) => {
      const el = pageEls.current.get(pageNumber);
      if (!el || disposed) return;
      const wanted = scaleRef.current;
      const existing = renderState.current.get(pageNumber);
      if (existing && Math.abs(existing.scale - wanted) < 0.001) return;
      existing?.cancel();
      const state = { scale: wanted, cancel: () => {} };
      renderState.current.set(pageNumber, state);
      try {
        const proxy = await handle.pdf.getPage(pageNumber);
        if (disposed || renderState.current.get(pageNumber) !== state) return;
        const size = pageSizes[pageNumber - 1];
        // Cap the raster: full device pixels up to 2x, and never a surface
        // so large the iPad's compositor pays for it on every frame.
        let dpr = Math.min(window.devicePixelRatio || 1, 2);
        const pixels = size.width * wanted * dpr * (size.height * wanted * dpr);
        if (pixels > 6_000_000) dpr *= Math.sqrt(6_000_000 / pixels);
        const viewport = proxy.getViewport({ scale: wanted * dpr });
        const canvas = el.querySelector<HTMLCanvasElement>("canvas");
        const textEl = el.querySelector<HTMLDivElement>(".textLayer");
        if (!canvas || !textEl) return;
        // Render offscreen, swap atomically. Setting canvas.width on the
        // visible canvas blanks it instantly, and pdf.js takes frames to
        // repaint — that white flash per page, on every zoom commit and
        // every page scrolled into view, is the flicker. The old raster
        // (CSS-stretched to the new box) covers the gap instead, and the
        // resize + drawImage below happen in one task, so no frame ever
        // shows an empty page. The text layer is built detached for the
        // same reason: its spans swap in one replaceChildren.
        const offscreen = document.createElement("canvas");
        offscreen.width = Math.floor(viewport.width);
        offscreen.height = Math.floor(viewport.height);
        const detachedText = document.createElement("div");
        const task = proxy.render({ canvas: offscreen, viewport });
        const textLayer = new (handle.pdfjs as unknown as { TextLayer: new (options: unknown) => { render(): Promise<unknown>; cancel(): void } }).TextLayer({
          textContentSource: proxy.streamTextContent(),
          container: detachedText,
          viewport: proxy.getViewport({ scale: wanted }),
        });
        state.cancel = () => {
          try { task.cancel(); } catch { /* already settled */ }
          try { textLayer.cancel(); } catch { /* already settled */ }
        };
        const [raster] = await Promise.allSettled([task.promise, textLayer.render()]);
        if (!disposed && renderState.current.get(pageNumber) === state && raster.status === "fulfilled") {
          canvas.width = offscreen.width;
          canvas.height = offscreen.height;
          canvas.getContext("2d")?.drawImage(offscreen, 0, 0);
          textEl.replaceChildren(...Array.from(detachedText.childNodes));
          el.dataset.rendered = "1";
        }
      } catch {
        // A cancelled render is the normal path during a fast scroll.
      }
    };

    const clearPage = (pageNumber: number) => {
      const state = renderState.current.get(pageNumber);
      if (!state) return;
      state.cancel();
      renderState.current.delete(pageNumber);
      const el = pageEls.current.get(pageNumber);
      const canvas = el?.querySelector<HTMLCanvasElement>("canvas");
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      const textEl = el?.querySelector<HTMLDivElement>(".textLayer");
      if (textEl) textEl.replaceChildren();
      if (el) delete el.dataset.rendered;
    };

    const near = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) void renderPage(Number((entry.target as HTMLElement).dataset.pageNumber));
        }
      },
      { root: container, rootMargin: "120% 0px" },
    );
    const far = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) clearPage(Number((entry.target as HTMLElement).dataset.pageNumber));
        }
      },
      { root: container, rootMargin: "260% 0px" },
    );
    for (const el of pageEls.current.values()) { near.observe(el); far.observe(el); }
    return () => {
      disposed = true;
      near.disconnect();
      far.disconnect();
      for (const state of renderState.current.values()) state.cancel();
      renderState.current.clear();
    };
  }, [status, pageSizes, scale]);

  // Which page is being read: the one whose top has passed the upper
  // third of the viewport. One rAF-throttled scroll listener, no layout
  // reads beyond the page offsets the column already knows.
  React.useEffect(() => {
    if (status !== "ready") return;
    const container = containerRef.current;
    if (!container) return;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const line = container.scrollTop + container.clientHeight / 3;
      let current = 1;
      for (const [pageNumber, el] of pageEls.current) {
        if (el.offsetTop <= line) current = Math.max(current, pageNumber);
      }
      setPage((was) => (was === current ? was : current));
    };
    const onScroll = () => { if (frame === null) frame = requestAnimationFrame(measure); };
    container.addEventListener("scroll", onScroll, { passive: true });
    measure();
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [status, pageSizes, scale]);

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
            opacity: mark.opacity,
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
  const removeMark = React.useCallback(
    (row: { id: string; recordId: string }) => {
      commit(
        marksRef.current.filter((mark) => mark.id !== row.id),
        highlightsRef.current.filter((mark) => mark.id !== row.id),
      );
      void notesStore.delete(noteIdFor(row.recordId)).catch(() => {});
    },
    [commit],
  );

  const goToPage = React.useCallback((target: number, behavior: ScrollBehavior = "smooth") => {
    const container = containerRef.current;
    const el = pageEls.current.get(target);
    if (!container || !el) return false;
    container.scrollTo({ top: Math.max(0, el.offsetTop - 6), behavior });
    setPage(target);
    return true;
  }, []);

  // Land on the deep-linked page once the column exists. This used to be a
  // single requestAnimationFrame fired from the boot promise, before React
  // had necessarily committed the page elements: goToPage found no element,
  // returned silently, and the document stayed on page 1 for good (CI
  // 160396464576, reader mounted showing "1 of 2" for a page=2 link). An
  // effect runs after the commit that mounts the pages, and the retry only
  // ends when the jump has actually happened.
  React.useEffect(() => {
    if (status !== "ready" || !startPage || startPage <= 1 || startPage > pageCount) return;
    const key = `${url}#${startPage}`;
    if (startPageApplied.current === key) return;
    let frame: number | null = null;
    let attempts = 0;
    const attempt = () => {
      frame = null;
      if (goToPage(startPage, "auto")) {
        startPageApplied.current = key;
        return;
      }
      attempts += 1;
      if (attempts < 120) frame = requestAnimationFrame(attempt);
    };
    frame = requestAnimationFrame(attempt);
    return () => { if (frame !== null) cancelAnimationFrame(frame); };
  }, [status, pageSizes, pageCount, startPage, url, goToPage]);

  // Zoom around a point: the content under the fingers (or the cursor, or
  // the centre) stays under them. The scale state re-lays the column out;
  // the scroll offsets are corrected by the same ratio in the same frame,
  // and the renderer re-rasters the visible pages at the new scale while
  // the old raster, stretched by CSS, covers the gap. No blank page, no
  // jump, at any zoom.
  const applyScale = React.useCallback((next: number, focal?: { x: number; y: number }) => {
    const container = containerRef.current;
    const clamped = clampScale(next);
    const previous = scaleRef.current;
    if (!container || Math.abs(clamped - previous) < 0.0005) return;
    const rect = container.getBoundingClientRect();
    const fx = focal ? focal.x - rect.left : rect.width / 2;
    const fy = focal ? focal.y - rect.top : rect.height / 2;
    const contentX = container.scrollLeft + fx;
    const contentY = container.scrollTop + fy;
    const ratio = clamped / previous;
    scaleRef.current = clamped;
    setFitWidth(false);
    setScale(clamped);
    requestAnimationFrame(() => {
      container.scrollLeft = contentX * ratio - fx;
      container.scrollTop = contentY * ratio - fy;
    });
  }, []);

  const fitToWidth = React.useCallback(() => {
    const container = containerRef.current;
    if (!container || !firstPageWidth.current) return;
    applyScale(fitScale({ width: firstPageWidth.current, height: 0 }, container.clientWidth));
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

  // Zoom preview/commit, shared by every pinch path: Safari gesture
  // events (no tool armed, or the pan tool), the ink layer's two-finger
  // gesture (a tool armed), and ctrl-wheel. During the gesture the
  // column is transform-scaled/translated around the focal point —
  // compositor work only, no layout, no raster, no scroll writes — and
  // the real scale commits exactly once when the gesture ends, so
  // pdf.js re-rasters a handful of pages instead of chasing every
  // frame. Committing per step (the ink layer used to, every 2% of
  // pinch travel) re-laid the whole column and blanked the visible
  // canvases each time: that was the flicker.
  const previewRef = React.useRef<{
    ratio: number;
    startFocal: { x: number; y: number };
    focal: { x: number; y: number };
    contentFocal: { x: number; y: number };
  } | null>(null);

  const showPreview = React.useCallback((ratio: number, startFocal: { x: number; y: number }, focal: { x: number; y: number }) => {
    const container = containerRef.current;
    const column = columnRef.current;
    if (!container || !column) return;
    const clamped = clampScale(scaleRef.current * ratio) / scaleRef.current;
    const rect = container.getBoundingClientRect();
    // The content point under the fingers when they landed stays under
    // them: origin there, translate by how far the midpoint travelled.
    const contentFocal = previewRef.current?.contentFocal ?? {
      x: container.scrollLeft + (startFocal.x - rect.left),
      y: container.scrollTop + (startFocal.y - rect.top),
    };
    previewRef.current = { ratio: clamped, startFocal, focal, contentFocal };
    column.style.willChange = "transform";
    column.style.transformOrigin = `${contentFocal.x}px ${contentFocal.y}px`;
    column.style.transform = `translate(${focal.x - startFocal.x}px, ${focal.y - startFocal.y}px) scale(${clamped})`;
  }, []);

  const commitPreview = React.useCallback(() => {
    const container = containerRef.current;
    const column = columnRef.current;
    const preview = previewRef.current;
    previewRef.current = null;
    if (column) {
      column.style.transform = "";
      column.style.transformOrigin = "";
      column.style.willChange = "";
    }
    if (!container || !preview) return;
    const { ratio, focal, contentFocal } = preview;
    const next = clampScale(scaleRef.current * ratio);
    const applied = next / scaleRef.current;
    if (Math.abs(applied - 1) < 0.001 && Math.abs(focal.x - preview.startFocal.x) < 1 && Math.abs(focal.y - preview.startFocal.y) < 1) return;
    const rect = container.getBoundingClientRect();
    scaleRef.current = next;
    setFitWidth(false);
    setScale(next);
    // Land the focal content point where the fingers left it. The column
    // re-lays out at the new scale in the same frame the transform
    // clears, and the old rasters stretch over the gap until the
    // offscreen swaps land — no blank page, no jump.
    requestAnimationFrame(() => {
      container.scrollLeft = contentFocal.x * applied - (focal.x - rect.left);
      container.scrollTop = contentFocal.y * applied - (focal.y - rect.top);
    });
  }, []);

  React.useEffect(() => {
    if (status !== "ready") return;
    const container = containerRef.current;
    if (!container) return;
    let settle: number | null = null;
    let wheelRatio = 1;
    let wheelFocal = { x: 0, y: 0 };
    let gestureStart = { x: 0, y: 0 };
    let gesturing = false;

    const armWheelSettle = () => {
      if (settle !== null) window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        settle = null;
        wheelRatio = 1;
        commitPreview();
      }, 140);
    };

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      wheelFocal = { x: event.clientX, y: event.clientY };
      wheelRatio *= Math.exp(-event.deltaY * 0.01);
      showPreview(wheelRatio, wheelFocal, wheelFocal);
      armWheelSettle();
    };
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      const g = event as Event & { clientX: number; clientY: number };
      gesturing = true;
      gestureStart = { x: g.clientX, y: g.clientY };
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const g = event as Event & { scale: number; clientX: number; clientY: number };
      // No settle timer here: a pause mid-pinch used to commit under
      // fingers that were still down, then keep previewing from a stale
      // origin — a jump on top of the flicker. Gesture end commits.
      showPreview(g.scale, gestureStart, { x: g.clientX, y: g.clientY });
    };
    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      if (!gesturing) return;
      gesturing = false;
      commitPreview();
    };

    container.addEventListener("wheel", onWheel, { passive: false });
    container.addEventListener("gesturestart", onGestureStart);
    container.addEventListener("gesturechange", onGestureChange);
    container.addEventListener("gestureend", onGestureEnd);
    return () => {
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("gesturestart", onGestureStart);
      container.removeEventListener("gesturechange", onGestureChange);
      container.removeEventListener("gestureend", onGestureEnd);
      if (settle !== null) window.clearTimeout(settle);
    };
  }, [status, showPreview, commitPreview]);

  // Search the document's own text, page by page, in the worker's time
  // rather than the reader's: results stream in as pages answer, and a
  // new query abandons the old walk.
  const searchRun = React.useRef(0);
  const runSearch = React.useCallback(async (raw: string) => {
    const handle = handleRef.current;
    const needle = raw.trim().toLowerCase();
    const run = ++searchRun.current;
    setHits([]);
    if (!handle || needle.length < 2) { setSearching(false); return; }
    setSearching(true);
    const found: SearchHit[] = [];
    for (let pageNumber = 1; pageNumber <= handle.pdf.numPages; pageNumber += 1) {
      if (searchRun.current !== run) return;
      try {
        const proxy = await handle.pdf.getPage(pageNumber);
        const content = await proxy.getTextContent();
        const text = content.items.map((item) => ("str" in item ? item.str : "")).join(" ");
        const lower = text.toLowerCase();
        let at = lower.indexOf(needle);
        while (at >= 0 && found.length < 200) {
          const from = Math.max(0, at - 42);
          found.push({
            page: pageNumber,
            snippet: `${from > 0 ? "…" : ""}${text.slice(from, at + needle.length + 42).trim()}…`,
          });
          at = lower.indexOf(needle, at + needle.length);
        }
      } catch { /* a page with no text layer simply has no hits */ }
      if (pageNumber % 8 === 0) setHits([...found]);
    }
    if (searchRun.current === run) {
      setHits(found);
      setSearching(false);
    }
  }, []);

  // Thumbnails render at postage-stamp scale, only for the rows on
  // screen, into the canvases the panel mounts.
  const renderThumb = React.useCallback(async (pageNumber: number, canvas: HTMLCanvasElement | null) => {
    const handle = handleRef.current;
    if (!handle || !canvas || canvas.dataset.done) return;
    canvas.dataset.done = "1";
    try {
      const proxy = await handle.pdf.getPage(pageNumber);
      const viewport = proxy.getViewport({ scale: 0.22 });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await proxy.render({ canvas, viewport }).promise;
    } catch { /* a thumb that fails is a blank tile, not a broken panel */ }
  }, []);

  // Stable props for the memoised ink layer, bar and marks panel: a page
  // turn while scrolling re-renders this component, and none of those
  // three has anything to say about it. Inline closures here would
  // re-render every ink SVG on screen per page crossed.
  const inkOnMarks = React.useCallback((next: InkMark[]) => commit(next, highlightsRef.current), [commit]);
  const inkOnHighlights = React.useCallback((next: HighlightMark[]) => commit(marksRef.current, next), [commit]);
  const inkOnReplace = React.useCallback(
    (next: { marks: InkMark[]; highlights: HighlightMark[] }) => commit(next.marks, next.highlights),
    [commit],
  );
  const inkOnSelectionActions = React.useCallback(
    (actions: { remove: () => void; clear: () => void } | null) => { selectionActions.current = actions; },
    [],
  );
  const inkLabels = React.useMemo(() => ({ lassoHint: t("pdf.reader.tool.lasso") }), [t]);
  const markRowList = React.useMemo(
    () => markRows(source, inkMarks, highlights, notes, texts),
    [source, inkMarks, highlights, notes, texts],
  );
  const marksLabels = React.useMemo(() => ({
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
  }), [t]);
  const barLabels = React.useMemo(() => ({
    toolbar: t("pdf.reader.toolbar"),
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
    undo: t("pdf.reader.undo"),
    weight: t("pdf.reader.weight"),
    opacity: t("pdf.reader.opacity"),
    minimise: t("pdf.reader.minimise"),
    expand: t("pdf.reader.expand"),
    moveBar: t("pdf.reader.moveBar"),
    more: t("pdf.reader.more"),
    scrollHint: t(inputMode === "pencil-only" ? "pdf.reader.scrollHintPencilOnly" : "pdf.reader.scrollHint"),
    inputMode: t("pdf.reader.inputMode"),
    pencilOnly: t("pdf.reader.inputMode.pencilOnly"),
    touchDrawing: t("pdf.reader.inputMode.touch"),
    smartInk: t("pdf.reader.smartInk"),
    smartInkHint: t("pdf.reader.smartInkHint"),
    clearPage: t("pdf.reader.clearPage"),
    clearPageConfirm: t("pdf.reader.clearPageConfirm", { page }),
    clearPageAction: t("pdf.reader.clearPageAction"),
    cancel: t("pdf.reader.cancel"),
    nibAngle: t("pdf.reader.nibAngle"),
    addPen: t("pdf.reader.addPen"),
    removePen: t("pdf.reader.removePen"),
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
  }), [t, inputMode, page]);
  const barToolColours = React.useMemo(
    () => ({
      pen: toolSettings.pen.colour,
      chisel: toolSettings.chisel.colour,
      mono: toolSettings.mono.colour,
      pencil: toolSettings.pencil.colour,
      marker: toolSettings.marker.colour,
    }),
    [toolSettings],
  );
  const toggleMarks = React.useCallback(() => setMarksOpen((was) => !was), []);
  const canClearPage =
    inkMarks.some((mark) => mark.page === page) ||
    highlights.some((mark) => mark.page === page) ||
    texts.some((mark) => mark.page === page);

  return (
    <div
      className="osler-pdf-reader relative flex flex-1 min-h-0 flex-col bg-muted/40 dark:bg-black/30"
      // The armed state the gesture CSS below keys off: while a tool is in
      // hand the whole surface is the tool's, chrome included.
      data-osler-tool-armed={toolArmed || undefined}
      // The app-wide long-press menu (ContentContextMenu synthesizes one
      // from a 500ms touch hold, since iOS Safari fires no contextmenu)
      // stands down while a tool is armed: a smart-ink draw-and-hold, a
      // resting palm or a careful eraser press is annotation, not a menu
      // request. Reading keeps the menu, editors keep theirs either way.
      data-suppress-ctx-longpress={toolArmed || undefined}
      onContextMenu={(event) => {
        // A long press (or a right click) mid-annotation must not pop the
        // browser's menu/callout over the work — on the page, in the
        // margins, or on the chrome while a tool is armed. Editors keep
        // their own menu; the chrome keeps its native one while reading.
        // Only the menu is refused: the event still bubbles, so hosts and
        // panels that listen for it are untouched.
        const target = event.target as HTMLElement;
        if (readerOwnsContextMenu({
          tool,
          editable: Boolean(target.closest("input, textarea, select, [contenteditable]")),
          onPageSurface: Boolean(target.closest(".osler-pdf-scroll")),
        })) event.preventDefault();
      }}
      onDragStart={(event) => {
        // The same ownership for HTML5 drag: a page, a thumbnail or a
        // chrome link must not lift as a drag ghost under the pencil.
        // The bar's own dock drag is pointer events, not this, and
        // editors keep their text drag.
        const target = event.target as HTMLElement;
        if (readerOwnsContextMenu({
          tool,
          editable: Boolean(target.closest("input, textarea, select, [contenteditable]")),
          onPageSurface: Boolean(target.closest(".osler-pdf-scroll")),
        })) event.preventDefault();
      }}
    >
      <style>{`
        /* Our pages, our chrome. The page is paper: white in both themes,
           because the document's own ink was composed on white. */
        .osler-pdf-reader .pdfViewer .page {
          position: relative;
          margin: 6px auto;
          background: #fff;
          border-radius: 4px;
          box-shadow: 0 1px 2px rgba(0,0,0,.10), 0 6px 18px rgba(0,0,0,.12);
          overflow: hidden;
          flex: none;
        }
        .osler-pdf-reader .pdfViewer .page canvas {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          display: block;
        }
        /* pdf.js's text layer, styled by us: transparent glyphs over the
           raster. The page is paper to read and write on, not text to
           select (Eyad, 2026-12-27: the page kept getting selected by
           accident while reading/writing), so the page, its canvas and
           its text layer take no selection and no touch callout. The
           glyphs stay in the DOM for search and assistive tech; only
           selecting them is off. Typed text boxes and every input
           outside the page keep their own selection. */
        .osler-pdf-reader .textLayer {
          position: absolute;
          inset: 0;
          overflow: clip;
          line-height: 1;
          text-align: initial;
          -webkit-text-size-adjust: none;
          text-size-adjust: none;
          forced-color-adjust: none;
          transform-origin: 0 0;
          caret-color: CanvasText;
          z-index: 2;
        }
        .osler-pdf-reader .pdfViewer .page,
        .osler-pdf-reader .pdfViewer .page canvas,
        .osler-pdf-reader .textLayer,
        .osler-pdf-reader .textLayer :is(span, br) {
          -webkit-user-select: none;
          user-select: none;
          -webkit-touch-callout: none;
        }
        .osler-pdf-reader .textLayer :is(span, br) {
          color: transparent;
          position: absolute;
          white-space: pre;
          cursor: default;
          transform-origin: 0% 0%;
        }
        .osler-pdf-reader .textLayer span.markedContent {
          top: 0;
          height: 0;
        }
        .osler-pdf-reader .pdfViewer {
          position: relative;
        }
        .osler-ink-layer {
          position: absolute;
          inset: 0;
          pointer-events: none;
          z-index: 3;
          -webkit-user-select: none;
          user-select: none;
          -webkit-touch-callout: none;
        }
        /* A typed box being edited is an editor, not paper. */
        .osler-ink-layer textarea {
          -webkit-user-select: text;
          user-select: text;
          -webkit-touch-callout: default;
        }
        .osler-ink-page {
          position: absolute;
          overflow: visible;
        }
        .osler-ink-selected {
          filter: drop-shadow(0 0 1px rgba(79, 140, 255, 0.9));
          stroke-dasharray: none;
        }
        /* The margins are paper too. The no-selection/no-callout rules
           above covered the page; a long press in the gap around it, or
           between pages, still raised the callout (Eyad, 2026-12-28:
           the context menu sometimes triggers — where the finger landed
           decided). The whole scroller now refuses both, and chains no
           overscroll to the host or the browser's swipe navigation.
           Editors inside it keep their own selection (the typed-box rule
           above, and its inline style, outrank this). */
        .osler-pdf-reader .osler-pdf-scroll {
          -webkit-user-select: none;
          user-select: none;
          -webkit-touch-callout: none;
          overscroll-behavior: contain;
        }
        /* While a tool is in hand the chrome is the tool's surface too:
           no selection or callout anywhere in the reader, and a
           horizontal swipe that starts on a bar or panel is not handed
           to the browser as a navigation gesture. pan-y, not none: a
           panel still scrolls vertically under the finger, the bar's
           own tool row still scrolls horizontally (its scroller is
           nearer the finger than this root, so this value never enters
           that intersection), and the page's pan/pinch are untouched —
           the scroller's own touch-action decides those, as before.
           Editors are exempt, here as everywhere in the reader. */
        .osler-pdf-reader[data-osler-tool-armed] {
          touch-action: pan-y;
          -webkit-touch-callout: none;
        }
        .osler-pdf-reader[data-osler-tool-armed] :not(input, textarea, select, [contenteditable]) {
          -webkit-user-select: none;
          user-select: none;
          -webkit-touch-callout: none;
          -webkit-user-drag: none;
        }
      `}</style>

      <div
        className="relative flex-1 min-h-0"
        onFocusCapture={(event) => {
          // Keyboard focus (or a text field) inside the chrome holds it: it
          // must not fade from under someone tabbing through it. A mouse
          // click's focus does not hold — selecting a pen then writing
          // still hides the chrome, as it should.
          const target = event.target as HTMLElement;
          if (!target.closest("[data-osler-chrome]")) return;
          if (target.matches("input, textarea, select") || target.matches(":focus-visible")) {
            setFocusInChrome(true);
          }
        }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget as HTMLElement | null;
          if (!next?.closest("[data-osler-chrome]")) setFocusInChrome(false);
        }}
      >
        <div
          ref={(node) => {
            containerRef.current = node;
            setContainer(node);
          }}
          onWheel={() => { userScrollAt.current = Date.now(); }}
          onTouchMove={() => { userScrollAt.current = Date.now(); }}
          onKeyDown={(event) => {
            if (["PageDown", "PageUp", "ArrowDown", "ArrowUp", " ", "Home", "End"].includes(event.key)) {
              userScrollAt.current = Date.now();
            }
          }}
          onScroll={(event) => {
            const top = event.currentTarget.scrollTop;
            const delta = top - lastScrollTop.current;
            lastScrollTop.current = top;
            // Only the student's own scroll hides the chrome: zoom and
            // page-jump buttons scroll programmatically, and hiding the
            // chrome (and its focus) right after the tap strands them. A
            // pinch is not a scroll either, however far it drags the page.
            if (Date.now() - userScrollAt.current >= 1200 || chromePinch.current) return;
            lastScrollEventAt.current = Date.now();
            if (scrollEndTimer.current !== null) window.clearTimeout(scrollEndTimer.current);
            scrollEndTimer.current = window.setTimeout(() => {
              scrollEndTimer.current = null;
              dispatchChrome({ type: "scroll-end" });
            }, CHROME_SCROLL_END_MS);
            // Already hidden and scrolling: the machine has nothing to
            // decide until the scroll ends, so do not re-render per event.
            if (chromeRef.current.hidden && chromeRef.current.scrolling) return;
            dispatchChrome({ type: "scroll", delta, now: lastScrollEventAt.current });
          }}
          onPointerDown={(event) => {
            if (event.pointerType === "mouse" && event.button !== 0) return;
            const pointers = chromePointers.current;
            if (event.pointerType === "touch" && [...pointers.values()].includes("pen")) return;
            pointers.set(event.pointerId, event.pointerType);
            if (pointers.size > 1) {
              // A pinch: neither a stroke nor a tap, and it must not leave
              // a reveal counting down under the gesture.
              chromePinch.current = true;
              if (chromePointer.current?.stroke) dispatchChrome({ type: "stroke-end" });
              chromePointer.current = null;
              return;
            }
            // A stroke is a pointer the ink layer would paint with, held by
            // a tool that works the page. The text tool only taps a box
            // open; reading tools only tap. Neither hides the chrome.
            const stroke =
              tool !== "text" &&
              (toolDrawsInk(tool) || tool === "eraser" || tool === "lasso" || tool === "ruler") &&
              pointerMayPaint({ pointerType: event.pointerType, tool, pencilDown: false, mode: inputMode });
            chromePointer.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              at: Date.now(),
              stroke,
              moved: false,
            };
            if (stroke) dispatchChrome({ type: "stroke-start" });
          }}
          onPointerMove={(event) => {
            const tracked = chromePointer.current;
            if (tracked && tracked.id === event.pointerId && event.buttons > 0) {
              const travel = Math.hypot(event.clientX - tracked.x, event.clientY - tracked.y);
              if (travel > 10) tracked.moved = true;
              // Dispatch only until it hides: after that the machine has
              // nothing to decide until the pen lifts, however long the
              // stroke runs or rests.
              if (tracked.stroke && !chromeRef.current.hidden) {
                dispatchChrome({ type: "stroke-move", travel });
              }
              return;
            }
            // A mouse arriving at an edge is asking for the chrome back.
            if (event.pointerType === "mouse" && event.buttons === 0 && chromeRef.current.hidden) {
              const rect = event.currentTarget.getBoundingClientRect();
              const x = event.clientX - rect.left;
              const y = event.clientY - rect.top;
              if (y < 56 || y > rect.height - 72 || x < 40 || x > rect.width - 40) {
                dispatchChrome({ type: "reveal" });
              }
            }
          }}
          onPointerUp={(event) => {
            const pointers = chromePointers.current;
            const wasPinch = chromePinch.current;
            pointers.delete(event.pointerId);
            if (pointers.size === 0) chromePinch.current = false;
            const tracked = chromePointer.current;
            if (!tracked || tracked.id !== event.pointerId) return;
            chromePointer.current = null;
            const tap = !wasPinch && !tracked.moved && Date.now() - tracked.at < 500;
            if (tracked.stroke) dispatchChrome({ type: "stroke-end" });
            if (tap && event.pointerType === "touch") {
              // One finger, no pen: the chrome comes back at once, even
              // when that finger also left a dot in touch-drawing mode.
              // A pen tap is ink, never this; a drag that scrolled is
              // not a tap and does not ask.
              dispatchChrome({ type: "finger-tap" });
            } else if (tap && event.pointerType === "mouse" && !tracked.stroke) {
              dispatchChrome({ type: "reveal" });
            }
          }}
          onPointerCancel={(event) => {
            chromePointers.current.delete(event.pointerId);
            if (chromePointers.current.size === 0) chromePinch.current = false;
            const tracked = chromePointer.current;
            if (tracked && tracked.id === event.pointerId) {
              chromePointer.current = null;
              if (tracked.stroke) dispatchChrome({ type: "stroke-end" });
            }
          }}
          className="osler-pdf-scroll osler-page absolute inset-0 overflow-auto overscroll-contain !pb-0"
          style={{ touchAction: "pan-x pan-y", WebkitOverflowScrolling: "touch" }}
          aria-label={title}
        >
          {/* No permanent will-change: it promoted the whole document
              column to one giant composited layer the iPad re-tiled on
              every scroll frame. The zoom preview sets it for the
              gesture and clears it on commit. */}
          <div ref={columnRef} className="relative mx-auto w-fit min-w-full pb-24 pt-1.5">
            <div className="pdfViewer flex flex-col items-center">
              {pageSizes.map((size, index) => (
                <div
                  key={index + 1}
                  ref={(node) => {
                    if (node) pageEls.current.set(index + 1, node);
                    else pageEls.current.delete(index + 1);
                  }}
                  className="page"
                  // The page is paper, not UI: an RTL interface must not
                  // hand the canvas a right-to-left text direction, which
                  // mangles Latin glyph positioning in the raster.
                  dir="ltr"
                  data-page-number={index + 1}
                  style={{
                    width: Math.round(size.width * scale),
                    height: Math.round(size.height * scale),
                    ["--scale-factor" as string]: scale,
                    ["--total-scale-factor" as string]: scale,
                  }}
                >
                  <canvas aria-hidden />
                  <div className="textLayer" />
                </div>
              ))}
            </div>
            <InkLayer
            container={container}
            revision={pageCount * 100000 + Math.round(scale * 1000)}
            tool={INK_TOOLS.includes(tool) ? (tool as LayerTool) : "none"}
            onUndoTap={undo}
            colour={activePen.colour}
            weight={activePen.size}
            opacity={activePen.opacity}
            inputMode={inputMode}
            smartInk={smartInk}
            onPinchPreview={showPreview}
            onPinchEnd={commitPreview}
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
            onMarks={inkOnMarks}
            highlights={highlights}
            onHighlights={inkOnHighlights}
            onReplace={inkOnReplace}
            onSelection={setInkSelection}
            onSelectionActions={inkOnSelectionActions}
            labels={inkLabels}
            />
          </div>
        </div>
        {status === "ready" && (
          <div
            aria-hidden={chromeHidden || undefined}
            inert={chromeHidden || undefined}
            data-osler-chrome=""
            className={cn(
              // Same timing as the mark-up bar, drifting up toward its edge
              // as it leaves; visibility flips after the fade out and back
              // as the fade in starts, so it never blocks or flashes.
              "pointer-events-none absolute inset-x-0 z-20 flex items-start justify-between gap-2 px-2 [transition:opacity_320ms_ease-out,transform_320ms_ease-out,visibility_0s] motion-reduce:transition-none",
              chromeHidden &&
                "invisible -translate-y-2 opacity-0 [transition:opacity_200ms_ease,transform_200ms_ease,visibility_0s_linear_200ms] [&_*]:!pointer-events-none",
            )}
            style={{ top: "calc(var(--osler-top-inset, 0px) + 0.5rem)" }}
          >
            <div className={cn(BAR_MATERIAL, "pointer-events-auto flex min-w-0 items-center gap-0.5 rounded-full px-1 py-0.5")}>
              {onBack && (
                <button
                  type="button"
                  onClick={onBack}
                  aria-label={t("pdfs.reader.back")}
                  title={t("pdfs.reader.back")}
                  className="grid size-10 shrink-0 place-items-center rounded-full text-foreground/70 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring rtl:-scale-x-100"
                >
                  <ReaderIcon name="back" size={21} />
                </button>
              )}
              {onBack && (
                <span className="hidden max-w-44 truncate pe-1 text-[13px] font-semibold min-[640px]:block" title={title}>
                  <bdi>{title}</bdi>
                </span>
              )}
              <button
                type="button"
                onClick={() => setPanel(panel === "outline" ? "none" : "outline")}
                aria-pressed={panel === "outline"}
                aria-label={t("pdf.reader.outline")}
                title={t("pdf.reader.outline")}
                className={cn("grid size-10 place-items-center rounded-full outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring", panel === "outline" ? "bg-foreground/[0.09] text-foreground" : "text-foreground/60")}
              >
                <ReaderIcon name="outline" size={20} />
              </button>
              <button
                type="button"
                onClick={() => setPanel(panel === "thumbs" ? "none" : "thumbs")}
                aria-pressed={panel === "thumbs"}
                aria-label={t("pdf.reader.thumbnails")}
                title={t("pdf.reader.thumbnails")}
                className={cn("hidden size-10 place-items-center rounded-full outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring min-[560px]:grid", panel === "thumbs" ? "bg-foreground/[0.09] text-foreground" : "text-foreground/60")}
              >
                <ReaderIcon name="pages" size={20} />
              </button>
              <button
                type="button"
                onClick={() => setPanel(panel === "search" ? "none" : "search")}
                aria-pressed={panel === "search"}
                aria-label={t("pdf.reader.search")}
                title={t("pdf.reader.search")}
                className={cn("grid size-10 place-items-center rounded-full outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring", panel === "search" ? "bg-foreground/[0.09] text-foreground" : "text-foreground/60")}
              >
                <ReaderIcon name="search" size={20} />
              </button>
            </div>
            <div className={cn(BAR_MATERIAL, "pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-full px-1 py-0.5 text-xs")}>
              <button
                type="button"
                onClick={() => goToPage(Math.max(1, page - 1))}
                disabled={page <= 1}
                aria-label={t("pdf.reader.prevPage")}
                title={t("pdf.reader.prevPage")}
                className="hidden size-10 place-items-center rounded-full text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30 min-[560px]:grid"
              >
                <ReaderIcon name="chevron-up" size={20} />
              </button>
              <span className="min-w-11 text-center font-medium tabular-nums text-foreground/70 min-[560px]:min-w-14">
                {t("pdf.reader.pageOf", { page, total: pageCount })}
              </span>
              <button
                type="button"
                onClick={() => goToPage(Math.min(pageCount, page + 1))}
                disabled={page >= pageCount}
                aria-label={t("pdf.reader.nextPage")}
                title={t("pdf.reader.nextPage")}
                className="hidden size-10 place-items-center rounded-full text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30 min-[560px]:grid"
              >
                <ReaderIcon name="chevron-down" size={20} />
              </button>
              <span className="mx-0.5 h-5 w-px bg-border/80" aria-hidden />
              <button
                type="button"
                onClick={() => applyScale(stepZoom(scale, -1))}
                aria-label={t("pdf.reader.zoomOut")}
                title={t("pdf.reader.zoomOut")}
                className="grid size-10 place-items-center rounded-full text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ReaderIcon name="minus" size={20} />
              </button>
              <button
                type="button"
                onClick={fitToWidth}
                aria-label={t("pdf.reader.fitWidth")}
                title={t("pdf.reader.fitWidth")}
                className="flex h-10 items-center gap-1 rounded-full px-2 font-medium tabular-nums text-foreground/65 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ReaderIcon name="fit" size={20} />
                <span className="hidden min-[560px]:inline">
                  {fitWidth ? t("pdf.reader.fit") : formatPercent(lang, Math.round(scale * 100))}
                </span>
              </button>
              <button
                type="button"
                onClick={() => applyScale(stepZoom(scale, 1))}
                aria-label={t("pdf.reader.zoomIn")}
                title={t("pdf.reader.zoomIn")}
                className="grid size-10 place-items-center rounded-full text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ReaderIcon name="plus" size={20} />
              </button>
              {showFileActions && (
                <span className="hidden items-center min-[640px]:flex">
                  <span className="mx-0.5 h-5 w-px bg-border/80" aria-hidden />
                  <a
                    href={url}
                    download
                    aria-label={t("library.pdfDownload")}
                    title={t("library.pdfDownload")}
                    className="grid size-10 place-items-center rounded-full text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ReaderIcon name="download" size={20} />
                  </a>
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={t("library.pdfOpen")}
                    title={t("library.pdfOpen")}
                    className="grid size-10 place-items-center rounded-full text-foreground/60 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ReaderIcon name="external" size={20} />
                  </a>
                </span>
              )}
            </div>
          </div>
        )}
        {status === "ready" && panel !== "none" && (
          <div className={cn(BAR_MATERIAL, "absolute start-2 top-14 z-20 flex max-h-[calc(100%-8rem)] w-72 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-[20px]")}>
            {panel === "search" && (
              <div className="border-b border-border/70 p-2.5">
                <input
                  autoFocus
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    void runSearch(event.target.value);
                  }}
                  placeholder={t("pdf.reader.searchPlaceholder")}
                  aria-label={t("pdf.reader.search")}
                  className="h-9 w-full rounded-xl bg-foreground/[0.05] px-3 text-sm outline-none placeholder:text-foreground/40 focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
            )}
            <div className="min-h-0 overflow-y-auto p-1.5">
              {panel === "outline" && (
                outline.length ? outline.map((item, index) => (
                  <button
                    key={`${item.page}-${index}`}
                    type="button"
                    onClick={() => { goToPage(item.page); setPanel("none"); }}
                    className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-start text-[13px] outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
                    style={{ paddingInlineStart: 10 + item.depth * 14 }}
                  >
                    <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    <span className="shrink-0 text-xs tabular-nums text-foreground/45">{item.page}</span>
                  </button>
                )) : <p className="px-2.5 py-3 text-[13px] text-foreground/55">{t("pdf.reader.outlineEmpty")}</p>
              )}
              {panel === "thumbs" && (
                <div className="grid grid-cols-3 gap-2 p-1">
                  {pageSizes.map((_, index) => (
                    <button
                      key={index + 1}
                      type="button"
                      onClick={() => { goToPage(index + 1); setPanel("none"); }}
                      aria-label={t("pdf.reader.marks.page", { page: index + 1 })}
                      className={cn("flex flex-col items-center gap-1 rounded-xl p-1 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring", page === index + 1 && "bg-primary/12")}
                    >
                      <canvas ref={(node) => { void renderThumb(index + 1, node); }} className="w-full rounded border border-border/60 bg-white" aria-hidden />
                      <span className="text-[11px] tabular-nums text-foreground/55">{index + 1}</span>
                    </button>
                  ))}
                </div>
              )}
              {panel === "search" && (
                searching && !hits.length
                  ? <p className="px-2.5 py-3 text-[13px] text-foreground/55">{t("pdf.reader.searching")}</p>
                  : hits.length
                    ? hits.map((hit, index) => (
                      <button
                        key={`${hit.page}-${index}`}
                        type="button"
                        onClick={() => { goToPage(hit.page); setPanel("none"); }}
                        className="flex w-full flex-col gap-0.5 rounded-[10px] px-2.5 py-2 text-start outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="text-[11px] font-medium tabular-nums text-foreground/45">{t("pdf.reader.marks.page", { page: hit.page })}</span>
                        <span className="line-clamp-2 text-[13px] leading-snug">{hit.snippet}</span>
                      </button>
                    ))
                    : query.trim().length >= 2
                      ? <p className="px-2.5 py-3 text-[13px] text-foreground/55">{t("pdf.reader.searchEmpty")}</p>
                      : null
              )}
            </div>
          </div>
        )}
        {inkSelection > 0 && (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center">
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
                <ReaderIcon name="close" size={16} />
              </button>
            </div>
          </div>
        )}
        {status === "ready" && (
          <MarksPanel
            rows={markRowList}
            open={marksOpen}
            dock={toolbarDock}
            onToggle={toggleMarks}
            onJump={goToPage}
            onDelete={removeMark}
            onNote={writeNote}
            onExport={exportMarks}
            labels={marksLabels}
          />
        )}
        {saveFailed && status === "ready" && (          <div role="status" className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center">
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
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
              {onBack && (
                <button type="button" onClick={onBack} className="min-h-11 rounded-full border border-border bg-card px-4 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {t("common.back")}
                </button>
              )}
              <button
                type="button"
                onClick={() => { setStatus("loading"); setRetryNonce((n) => n + 1); }}
                className="min-h-11 rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t("common.retry")}
              </button>
              <a href={url} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center rounded-full border border-border bg-card px-4 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {t("pdf.reader.openExternal")}
              </a>
            </div>
          </div>
        )}
      </div>

      {status === "ready" && (
        <AnnotationsBar
          tool={tool}
          onTool={(next) => { setActivePresetId(null); setTool(next); }}
          settings={activePen}
          onSettings={patchPen}
          toolColours={barToolColours}
          onToggleMarks={toggleMarks}
          canUndo={historyDepth.past > 0}
          onUndo={undo}
          inputMode={inputMode}
          onInputMode={changeInputMode}
          smartInk={smartInk}
          onSmartInk={changeSmartInk}
          canClearPage={canClearPage}
          onClearPage={clearCurrentPage}
          page={page}
          dock={toolbarDock}
          onDock={changeToolbarDock}
          presets={penPresets}
          activePresetId={activePresetId}
          onPreset={applyPreset}
          onAddPreset={addPreset}
          onRemovePreset={removePreset}
          hidden={chromeHidden}
          onPanelsOpenChange={setBarPanelsOpen}
          labels={barLabels}
        />
      )}

      {/* The way back, only while there is something to bring back: an eye
          in the corner, 44px, rendered solely when the chrome is hidden —
          while the tools are on screen it is not on the page at all, so
          nothing floats over the paper for no reason (Eyad, 2026-12-27).
          Writing or scrolling hides the bars; this eye (or one finger tap)
          brings them back at once — nothing waits on a timer. It keeps its
          corner whatever edge the mark-up bar is docked to, and the bar's
          dock, minimised state and extra pens are untouched by it. */}
      {status === "ready" && chromeHidden && (
        <button
          type="button"
          data-osler-chrome-corner=""
          aria-expanded={false}
          aria-label={t("pdf.reader.expand")}
          title={t("pdf.reader.expand")}
          onClick={() => {
            haptic("selection");
            dispatchChrome({ type: "corner-button" });
          }}
          className={cn(
            BAR_MATERIAL,
            "absolute end-3 z-30 grid size-11 place-items-center rounded-full text-foreground/80 outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none",
          )}
          style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 0.75rem)" }}
        >
          <Eye className="size-6" strokeWidth={2} aria-hidden />
        </button>
      )}
    </div>
  );
}
