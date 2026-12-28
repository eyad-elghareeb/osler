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
  - Zoom: every pinch path — Safari gesture events, the ink layer's
    two-finger gesture while a tool is armed, ctrl/cmd-wheel — previews
    on the compositor via a transform around the focal point and commits
    the real scale exactly once when the gesture ends, then re-rasters
    the visible pages. Nothing re-lays out, scrolls or re-rasters per
    move, and pages render offscreen and swap atomically (the old
    raster stretches over the gap), so no frame shows a blank page.
    Committing per pinch step and blanking the visible canvas to
    re-raster was the iPad flicker. Zoom buttons step a ladder;
    fit-to-width is one tap. Two fingers on the page move and pinch it
    even while a tool is armed.
  - Leaving returns where the PDF was opened from: opening one from
    another view carries `?from=` (set by `navigate()`), and the
    reader's back pops history to that view — Library folder, course,
    tracker, with its scroll memory — instead of landing on the PDFs
    list. Opened from the shelf, the reader pushes one history entry so
    browser/PWA back closes it onto the shelf. `from` is validated to a
    same-origin path (`safeReturnPath`), never an open redirect.
  - Search (document text, streamed results), outline (PDF destinations)
    and thumbnails in one panel; page counter and zoom in the floating
    top chrome in Osler's popover material.
- `pdf-reader/ink-layer.tsx` — annotation over the pages. **Two input
  modes** (`ink-input.ts`, remembered in settings): touch drawing —
  while a tool is armed, one finger or the pencil works it and the page
  does not scroll under the stroke; and pencil-only — only the pencil
  (or a mouse) works the tool, one finger always moves the page with a
  hand-rolled pan + momentum glide, tool armed or not. The pan tool
  moves the page in either mode (finger natively, pencil/mouse by
  hand). Two fingers always move/pinch the page (a stroke in progress
  is abandoned, never committed). A touch while the pencil is down, or
  just after it hovered, is a palm and is ignored — it neither paints
  nor pans. The eraser takes whole marks — stroke, highlight or text
  box entire, never pixels. Only pages near the viewport that actually
  carry marks hold an ink SVG.
  - Strokes are constant width, by Eyad's decision: the weight picked
    is the weight from first sample to last; pressure/tilt/speed are
    recorded with the stroke but never rendered. Smoothness comes from
    perfect-freehand (MIT, by the tldraw author — not the tldraw SDK)
    with smoothing/streamline balanced between calm and responsive
    (0.72/0.42, denser samples), the outline drawn
    as midpoint quadratic curves rather than straight segments,
    coalesced samples kept, and the wet stroke previewed one predicted
    sample ahead so ink stays attached to the nib. Wet and committed
    strokes share the same outline, so nothing changes shape at lift.
    A fast hand lands samples 12–25px apart, and the streamline alone
    chorded the outline across every curve until the stroke broke up
    at speed, so long segments are densified along a Catmull-Rom
    through the samples before the outline is built (the flat nib's
    swept quads always subdivided this way; the round nib now does
    too, render-only — stored points are the hand's own).
    Strokes recorded before constant width keep their recorded profile.
- `pdf-reader/annotations-bar.tsx` — the mark-up bar: one floating pill
  in Osler's material, carrying pan, pen, highlighter,
  eraser and text; undo only (no redo); preset colours plus a custom
  picker. Second tap on pen/highlighter opens weight/opacity; a third
  puts the tool down. Compact widths fold the colours behind the
  current-colour swatch. The more menu holds the input-mode switch
  (pencil only / touch drawing), clear-this-page (asked first, one
  undo step back), and the marks list; there is no permanent marks
  chip over the page. The bar is adjustable: its grip drags it and it
  snaps to the nearest of twelve anchors (middle and ends of the four
  edges, corners included — `src/lib/osler/pdf-toolbar-dock.ts`,
  pinned by `npm run test:pdf-toolbar-dock`), standing vertical on the
  left/right and horizontal on the top/bottom. The minimised icon
  opens on a tap and moves on a drag, snapping the same way. The dock
  is remembered in the synced settings store, so it follows the
  account between devices; anchors are named, never pixels.
  - The highlighter is a free, translucent wide pen (8/12/16pt by
    weight, opacity capped at 0.55), drawn and stored as ink like the
    pen. It used to ride the native text selection, which on the iPad
    never started and read as a broken tool; older selection
    highlights still render and erase. A tap with the text tool
    places the box synchronously and opens writing at once, in either
    input mode — the async placement meant no keyboard and a tool
    that looked dead.
- `pdf-reader/tool-icons.tsx` — the reader's icon set, drawn from
  scratch: filled, coloured, one bold silhouette per tool on a 24
  grid (at most two shapes, nothing that turns to mush at the bar's
  20–23px); the pen family wears its ink colour and is told apart
  by width and tip. Directional icons mirror in RTL.
- Marks persist in `annotationsStore` in the established format
  (highlight/ink/textbox records, per-mark ids), so existing marks and
  sync are untouched.

## Rules

- Who owns one finger is the input mode (`src/lib/osler/ink-input.ts`,
  pinned by `npm run test:ink-input`): touch drawing gives it to the
  armed tool, pencil-only gives it to the page; the pan tool and no
  tool mean native scroll, and two fingers move/pinch the page in
  every state — previewed on the compositor, committed once.
- Stroke preview and committed stroke use the same perfect-freehand
  outline; per-sample arrays are decimated with one stride so pressure
  stays aligned with points.
- Smart inking (`src/lib/osler/ink-smart.ts`, pinned by
  `npm run test:ink-smart`): resting the pencil still for ~450ms at
  the end of a stroke is the intent signal, as in Apple Notes.
  A rough line, ellipse, rectangle, triangle or arrow snaps clean
  (near-horizontal/vertical lines level to the axis; moving after
  the snap hands the freehand original back), and a scratch-out
  scribble held over existing ink erases the whole strokes it
  covers — one undo step, the scribble itself never stored.
  Lifting straight away keeps the freehand stroke, so handwriting
  is never rewritten; a clear pause ended by lifting counts as the
  hold. The recogniser is plain geometry ($1-style resampling,
  fit-error scoring against a PCA line, a bounding ellipse and an
  RDP polygon, reversal counting for the scribble), not a model,
  and it forgives how hands actually draw: closure gaps (a wide
  oval stopped short from the top ends far from its start along the
  long axis, so the gap is judged against the long side too, with
  angular coverage and fit error keeping a C-arc out), overshoot
  past the start corner, fast jitter (travel is measured on a
  smoothed path, so zigzag samples cannot inflate it past the
  perimeter bar and hand a rough circle to the quadrilateral), and
  the jitter cluster the hold itself leaves. Every ink pen takes part — pen, pencil, technical pen,
  chisel and marker (the shape is stored in the tool's own nib).
  Hold detection is a dwell tracker whose anchor follows settling
  drift, so a resting hand's jitter cannot postpone the snap; the
  stroke pointer is captured so a hold at the page edge cannot lose
  its samples. On by default, switchable in the bar's more menu
  ("Smart shapes", remembered in settings); an unsnapped stroke
  gets one light corner-preserving smoothing pass on commit.
