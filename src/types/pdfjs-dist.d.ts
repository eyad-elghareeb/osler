/**
 * The slice of pdf.js the reader uses, declared here on purpose.
 *
 * pdf.js ships its code under `build/` and `web/` and its declarations under
 * `types/`, with no export map joining the two, so a direct import of the
 * runtime entry points has no types to read. Re-exporting the package's own
 * `types/` tree was worse than this: those files move between releases and the
 * re-export broke on the version CI installs. The API below is the stable,
 * documented surface the reader actually calls, and nothing else is typed.
 */
declare module "pdfjs-dist/build/pdf.mjs" {
  export const GlobalWorkerOptions: {
    workerSrc: string;
    workerPort: Worker | null;
  };
  export const AnnotationEditorType: {
    DISABLE: number;
    NONE: number;
    FREETEXT: number;
    HIGHLIGHT: number;
    STAMP: number;
    INK: number;
    SIGNATURE: number;
  };
  /** The values pdf.js expects in `updateParams`. Same numbers as its own
   *  toolbar sends, so they cannot drift from the editor's idea of a colour. */
  export const AnnotationEditorParamsType: {
    INK_COLOR: number;
    INK_THICKNESS: number;
    INK_OPACITY: number;
    HIGHLIGHT_COLOR: number;
    HIGHLIGHT_THICKNESS: number;
  };
  export interface PdfDocumentProxy {
    numPages: number;
    getPage(pageNumber: number): Promise<{ getViewport(options: { scale: number }): { width: number; height: number } }>;
    destroy(): Promise<void>;
  }
  export interface PdfLoadingTask {
    promise: Promise<PdfDocumentProxy>;
    destroy(): Promise<void>;
  }
  export function getDocument(src: { url?: string; data?: ArrayBuffer }): PdfLoadingTask;
}

declare module "pdfjs-dist/web/pdf_viewer.mjs" {
  export class EventBus {
    on(event: string, callback: (...args: any[]) => void): void;
    off(event: string, callback: (...args: any[]) => void): void;
    dispatch(event: string, payload?: unknown): void;
  }
  export class PDFLinkService {
    constructor(options: { eventBus: EventBus });
    setViewer(viewer: PDFViewer): void;
    setDocument(pdf: unknown, hash?: string | null): void;
  }
  export interface EditorManager {
    updateParams(type: number, value: unknown): void;
    getEditors(pageIndex: number): Iterable<InkEditorLike>;
    setSelected(editor: InkEditorLike): void;
    delete(): void;
  }
  export interface InkEditorLike {
    pageIndex: number;
    div: HTMLElement | null;
  }
  export class PDFViewer {
    constructor(options: {
      container: HTMLElement;
      viewer: HTMLElement;
      eventBus: EventBus;
      linkService: PDFLinkService;
      textLayerMode?: number;
      annotationEditorMode?: number;
      annotationEditorHighlightColors?: string;
      enableHighlightFloatingButton?: boolean;
    });
    pagesCount: number;
    currentPageNumber: number;
    currentScale: number;
    currentScaleValue: string;
    annotationEditorMode: { mode: number };
    /** pdf.js's editor manager: the object its own toolbar talks to. It is how
     *  a stroke learns its colour, thickness and strength. The viewer keeps it
     *  behind `_layerProperties`; the direct field is typed too because the
     *  name has been both things across versions. */
    annotationEditorUIManager?: EditorManager | null;
    _layerProperties?: { annotationEditorUIManager?: EditorManager | null };
    setDocument(pdf: unknown): void;
    getPageView(index: number): { viewport: { width: number; height: number } } | undefined;
  }
}

declare module "pdfjs-dist/web/pdf_viewer.css";
