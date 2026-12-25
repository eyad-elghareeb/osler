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
- `src/components/osler/pdf-reader/pdf-reader.tsx` — the reader core:
  - Page sizes for the whole document are learned up front (metadata
    only), so the column has its final height from the first frame.
  - Virtualised rendering: a page holds a canvas + text layer only near
    the viewport (IntersectionObserver, ±120%); far pages are exact-size
    placeholders and their rasters are freed (±260%). Raster scale is
    device pixels capped at 2x and ~6MP per page.
  - The page gets the screen: opening a PDF hides the app's main bar
    (immersive mode, the way Library reading does, on every form
    factor), there is no header bar above the document — back, title,
    download and open ride in the reader's floating top chrome — fit
    keeps 6px a side, pages sit 6px apart, and the first page starts
    under the floating chrome instead of below a reserved band.
  - Zoom: Safari gesture events (iPad pinch) and ctrl/cmd-wheel preview
    on the compositor via a transform around the focal point, then commit
    once when the gesture settles and re-raster the visible pages. Zoom
    buttons step a ladder; fit-to-width is one tap. Two fingers on the
    page move and pinch it even while a tool is armed.
  - Search (document text, streamed results), outline (PDF destinations)
    and thumbnails in one panel; page counter and zoom in the floating
    top chrome in Osler's popover material.
- `pdf-reader/ink-layer.tsx` — annotation over the pages. **Drawing is
  touch-exclusive**: while a tool is armed, one finger or the pencil
  works that tool and the page does not scroll under the stroke; tap
  the tool again to put it down and scrolling is native again. Two
  fingers always move/pinch the page (a stroke in progress is
  abandoned, never committed). A touch while the pencil is down, or
  just after it hovered, is a palm and is ignored. The eraser takes
  whole marks — stroke, highlight or text box entire, never pixels.
  Only pages near the viewport carry an ink SVG.
  - Strokes are constant width, by Eyad's decision: the weight picked
    is the weight from first sample to last; pressure/tilt/speed are
    recorded with the stroke but never rendered. Smoothness comes from
    perfect-freehand (MIT, by the tldraw author — not the tldraw SDK)
    with smoothing/streamline tuned for handwriting, the outline drawn
    as midpoint quadratic curves rather than straight segments,
    coalesced samples kept, and the wet stroke previewed one predicted
    sample ahead so ink stays attached to the nib. Wet and committed
    strokes share the same outline, so nothing changes shape at lift.
    Strokes recorded before constant width keep their recorded profile.
- `pdf-reader/annotations-bar.tsx` — the mark-up bar: one floating pill
  at the bottom, in Osler's material, carrying pen, highlighter, eraser
  and text; undo only (no redo); preset colours plus a custom picker.
  Second tap on pen/highlighter opens weight/opacity; a third puts the
  tool down. Compact widths fold the colours behind the current-colour
  swatch. The marks list opens from the more menu; there is no
  permanent marks chip over the page.
- `pdf-reader/tool-icons.tsx` — the reader's icon set, drawn from
  scratch: one 24 grid, one 1.8 stroke, round caps, `currentColor`
  with the armed ink as the single accent.
- Marks persist in `annotationsStore` in the established format
  (highlight/ink/textbox records, per-mark ids), so existing marks and
  sync are untouched.

## Rules

- An armed tool owns one finger (`src/lib/osler/ink-input.ts`, pinned
  by `npm run test:ink-input`); no tool armed means native scroll and
  pinch, and two fingers move the page in either state.
- Stroke preview and committed stroke use the same perfect-freehand
  outline; per-sample arrays are decimated with one stride so pressure
  stays aligned with points.
