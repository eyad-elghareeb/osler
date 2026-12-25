# PDF reader

Osler's own reader, on every device. pdf.js (`pdfjs-dist`) parses and
rasterises; everything the student touches is ours.

EmbedPDF was removed in December 2026 by Eyad's decision: live on iPad
Safari its WASM engine never started under the deployed CSP and the
surface silently fell back to the old reader. The dependency, component,
annotation bridge and the CSP `'wasm-unsafe-eval'` allowance are all gone
(nothing in the page compiles WebAssembly; the search kernel is
Worker-side). `npm run test:pdf-viewer-default` pins the absence.

## Architecture

- `src/components/osler/pdf-viewer.tsx` — the surface: mounts the reader,
  falls back to the browser viewer (desktop) or open/download (phone) for
  a document the reader cannot open.
- `src/components/osler/pdf-reader/pdf-reader.tsx` — the reader core,
  rewritten from scratch:
  - Page sizes for the whole document are learned up front (metadata
    only), so the column has its final height from the first frame.
  - Virtualised rendering: a page holds a canvas + text layer only near
    the viewport (IntersectionObserver, ±120%); far pages are exact-size
    placeholders and their rasters are freed (±260%). Raster scale is
    device pixels capped at 2x and ~6MP per page.
  - Zoom: Safari gesture events (iPad pinch) and ctrl/cmd-wheel preview
    on the compositor via a transform around the focal point, then commit
    once when the gesture settles and re-raster the visible pages. Zoom
    buttons step a ladder; fit-to-width is one tap.
  - Search (document text, streamed results), outline (PDF destinations)
    and thumbnails in one panel; page counter and zoom in a floating top
    chrome in Osler's popover material.
- `pdf-reader/ink-layer.tsx` — annotation over the pages, decoupled from
  scrolling: **the pen writes, the finger scrolls**, with every tool.
  The finger-writing toggle in the tray is the only exception, for a
  device with no pen. Palm rejection, pressure/tilt via perfect-freehand
  (MIT, by the tldraw author — not the tldraw SDK), eraser, lasso, ruler,
  marker highlights from text selection, typed text boxes. Only pages
  near the viewport carry an ink SVG.
- `pdf-reader/annotations-bar.tsx` — the mark-up tray, redrawn: one
  floating pill at the bottom, Apple Notes-like, in Osler's material.
  Undo/redo, pens standing in the tray (armed one lifted, ringed in its
  ink), flat tools, colour dots, finger-writing toggle, add/more.
  Compact widths fold the rest behind a chevron.
- Marks persist in `annotationsStore` in the established format
  (highlight/ink/textbox records, per-mark ids), so existing marks and
  sync are untouched.

## Rules

- Touch never annotates unless the finger-writing toggle is on
  (`src/lib/osler/ink-input.ts`, pinned by `npm run test:ink-input`).
- One finger always scrolls natively with momentum; the reader never
  preventDefaults a touch that is not writing.
- Stroke preview and committed stroke use the same perfect-freehand
  outline; per-sample arrays are decimated with one stride so pressure
  stays aligned with points.
