/**
 * pdf.js ships its declarations under `types/` and its code under `build/` and
 * `web/`, with no export map to join them. The app imports the two runtime
 * entry points directly (so the bundler picks the ESM build and the worker URL
 * resolves), which leaves TypeScript with no declaration for those paths. This
 * file points each one at the declarations the package already ships.
 */
declare module "pdfjs-dist/build/pdf.mjs" {
  export * from "pdfjs-dist/types/src/pdf";
}

declare module "pdfjs-dist/web/pdf_viewer.mjs" {
  export * from "pdfjs-dist/types/web/pdf_viewer";
  export { EventBus } from "pdfjs-dist/types/web/event_utils";
  export { PDFLinkService } from "pdfjs-dist/types/web/pdf_link_service";
}

declare module "pdfjs-dist/web/pdf_viewer.css";
