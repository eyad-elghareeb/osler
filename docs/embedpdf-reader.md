# EmbedPDF reader — default surface, findings and annotation bridge

Status: **the default PDF reader** on `dev`. Eyad approved the ~8 MB
first-open cost (7.99 MB WASM, 3.25 MB gzipped, plus worker and viewer JS)
as the default, with the condition that it reads as part of Osler's own
interface — Osler theme (colours, fonts, radius, dark/light, RTL), toolbars
and panels consistent with the rest of the page, foreign EmbedPDF elements
hidden or recoloured. The spike that proved that (flag-gated `/pdf-spike`
route, screenshots 1280/390 Arabic/English dark/light) is recorded below;
the route and flag are gone now that the reader itself ships.

How it is wired:

- `src/components/osler/pdf-viewer.tsx` mounts
  `pdf-reader/embedpdf-reader.tsx` first (dynamic import, so no article
  page pays for the engine), falls back to the pdf.js reader when EmbedPDF
  reports an open failure, and to the browser viewer / open-download pair
  behind that.
- The WASM and worker land under `/_next/static/`, which the service worker
  already runtime-caches CacheFirst and `_headers` serves immutable — first
  open online caches them, later opens work offline. Paid/no-store bytes
  are never cached by that path (`isNeverStore` in `src/sw.ts`).
- Marks are Osler records, projected on open and written back on edit
  through `src/lib/osler/embedpdf-bridge.ts` (tested by
  `npm run test:embedpdf-bridge`). Identity rides in the annotation name:
  `osler:<record id>` projected, `osler-new:` stamped on marks created in
  the reader, so publisher annotations inside a PDF are never stored as
  the student's. An untouched round-trip writes nothing — no `updatedAt`
  churn, and ink pressure/tilt that only the stored record holds is not
  flattened by merely opening the document. Records the bridge cannot
  represent (blob-backed ink, article anchors) are left untouched.
- Mark kinds the bridge cannot store (underline/strikeout markup, sticky
  notes, link creation) and every document-editor feature (signatures,
  forms, stamps, shapes, print, page editing, tabs) are switched off.

Known limits, accepted with the decision: the whole PDF downloads before
the document opens (no Range streaming — a 47.5 MB fixture arrived in one
request), and ink drawn in the reader is flat-pressure standard PDF ink;
existing pressure ink keeps its character in the store and renders at
uniform width in this reader. The policy must carry `'wasm-unsafe-eval'`
(see CSP below); the pdf.js fallback covers a reader that will not open.

## What the spike built (historical)

- `embedpdf` added to the existing experiment flags
  (`src/lib/osler/experimental.ts`): `?exp=embedpdf` turns it on for one
  device, default off twice over, same as `annotations`.
- `/pdf-spike` route (`src/app/(app)/pdf-spike/page.tsx`): ordinary Osler
  page — app shell, inline `PageHeader`, `EmptyState` with a file picker
  when no `?src=` is given, viewer in a `rounded-xl border bg-card
  shadow-e1` card. Mobile bottom padding reserves the floating tab bar.
- `src/components/osler/pdf-reader/embedpdf-spike.tsx`: dynamic-imported
  only from that route, so no student pays for the engine without opening
  the experiment. Integration is token aliasing, not CSS overrides:
  `--epdf-accent: var(--primary)`, `--epdf-surface: var(--card)`,
  `--epdf-surface-raised: var(--popover)`, `--epdf-text: var(--foreground)`,
  `--epdf-text-muted: var(--muted-foreground)`, `--epdf-border:
  var(--border)`, `--epdf-hover: var(--accent)`, `--epdf-canvas:
  var(--muted)`, `--epdf-radius: var(--radius)`, `--epdf-font:` Cairo
  (Arabic + Latin subsets) then Google Sans. The variables inherit through
  EmbedPDF's shadow root, so all 16 Osler palettes apply with no extra code.
  `locale` follows `useI18n().lang`; theme preference follows the app's
  dark/light class via a `MutationObserver`, not the OS.
- New UI strings (`pdf.spike.*`) in both `en.ts` and `ar.ts` in the same
  commit, per the i18n rule.
- `@embedpdf/viewer-react` pinned at exactly `3.10.0` (58 packages added,
  55 `@embedpdf/*` entries in the lockfile).

## Measurements

Local production build (`next build`, static export), headless Chromium,
cold profile each run, VM under parallel load — treat times as comparative,
not as a student's phone.

| Fixture | Viewport | Viewer mounted | Document open | Notes |
| --- | --- | --- | --- | --- |
| 400-page text PDF, 525 KB | 1280×900 | 1.27–1.41 s | 1.36–1.51 s | search: 2,890 results for one word, highlighted in page and panel |
| 400-page text PDF, 525 KB | 390×844 | 1.01–1.34 s | 1.29–1.65 s | compact toolbar, no horizontal overflow |
| 120-page scanned PDF, 47.5 MB | 1280×900 | 1.37 s | 1.43 s | whole file fetched, no Range; first page rendered in the screenshot after a 2.5 s settle |
| 120-page scanned PDF, 47.5 MB | 390×844 | 1.08 s | 1.13 s | same, whole file |
| Real EBM exam scan, 3.85 MB, 9 pages | 1280 / 390, Arabic | 1.22 / 1.13 s | 1.73 / 1.40 s | renders correctly, RTL chrome |

"Document open" is EmbedPDF's `onDocumentChange`; first-page paint was
verified visually in screenshots, not instrumented separately.

Bundle, from the static export:

- `embedpdf.*.wasm`: **7,994,235 bytes** (3,248,543 gzipped)
- `embedpdf-worker.*.js`: 1,009,082 bytes (283,087 gzipped)
- Viewer JS chunks containing EmbedPDF code: ~4,503,820 bytes uncompressed
  across 18 chunks (some shared with the app)
- Whole spike route, cold, uncompressed on localhost: ~17.0 MB at 1280px
  and ~15.4 MB at 390px including the app shell, fonts, WASM and the PDF.
  Cloudflare gzip/brotli cuts the text assets roughly 3–4×; the WASM to
  ~3.25 MB.
- For scale, the current pdf.js worker is 1,039,207 bytes (287,287
  gzipped) and its reader chunks are ~1.96 MB uncompressed. EmbedPDF is
  roughly **8 MB more** on first open, before caching.

Other checks:

- **CSP**: the spike believed the production policy from `public/_headers`
  (no `'unsafe-eval'`, `worker-src 'self'`) had been served verbatim with
  the viewer opening in Chromium. That was wrong in the way that mattered:
  the policy carried no `'wasm-unsafe-eval'`, so on the deployed TEST
  instance the engine's WASM compile was refused in its worker (the `/*`
  block governs the worker script too) and every PDF silently fell back to
  the old pdf.js reader. The e2e harness served no CSP and the studio flow
  accepted the fallback's page counter, so nothing caught it. Fixed by
  adding `'wasm-unsafe-eval'` to `script-src` (WASM compilation only; JS
  eval stays blocked), asserting it in `test-csp-headers`, serving the real
  `_headers` policy in the e2e harness, and requiring the EmbedPDF counter
  in the studio flow. Safari 16+ supports the keyword; older Safari keeps
  the pdf.js fallback.
- **Arabic/RTL**: built-in Arabic strings (القائمة، الصور المصغرة، بحث،
  التعليقات، عرض، تعليق توضيحي), bars mirror, percent renders as ٪131,
  page counter as 400 / 1. No Osler-side translation work was needed for
  the viewer's own chrome.
- **Ink/highlight feel** (mouse, headless): Draw produces a smooth stroke
  with a selection box and floating comment/style/delete pill; Highlight
  drag-selects text and paints the standard yellow; both appear in the
  Comments panel. Default ink is a thick red — tool defaults
  (`plugins.annotation.tools`) can set Osler colours/widths in the next
  phase. Pressure/tilt could not be tested without pen hardware.
- **Foreign elements left**: EmbedPDF's icon set and the floating page
  pill are its own, recoloured but not Osler's lucide icons; the annotate
  toolbar's tool icons keep their red/yellow tool colours. Both are
  acceptable in the screenshots and fixable via `icons` and tool defaults
  if Eyad wants them closer.

## Annotation migration plan (as designed in the spike, since built)

Osler's marks live in `src/lib/osler/annotations.ts` +
`annotations-store.ts`: IndexedDB records synced as the `annotations` kind,
newest-`updatedAt`-wins with tombstones. PDF anchors are already in page
points, which makes the geometry conversion mechanical:

| Osler record | EmbedPDF / PDF annotation | Conversion |
| --- | --- | --- |
| `ink` anchor: strokes of `x,y` points, origin **top-left**, plus per-point `pressures`/`speeds`/`tilts`/`azimuths`, stroke `width` as page-width fraction, `color`, `tool`, `nib` | `ink` annotation: `inkList` (array of point paths, PDF user space, **y-up**), one `strokeWidth`, one `color` | `y' = heightPt − y` per point; `strokeWidth = width × widthPt`; colour as-is. **Lossy**: pressure, tilt, speed, taper, nib and tool have no standard PDF ink fields — the stroke renders at uniform width. Keep the Osler record as the source of truth and treat the EmbedPDF annotation as a projection, or migrated ink visibly changes character. |
| `rects` highlight: `x,y,w,h` boxes per line, top-left origin, `quote` | `highlight` annotation: `quadPoints`, `color`, `opacity`, contents | Each box → one quad with y flipped; `quote` → contents so the comments panel and note export keep the words. Lossless. |
| `textbox`: `x,y,width,size,dir,text` in points | `free-text` annotation: rect, `fontSize`, `fontFamily`, `textAlign`, rich text body | Rect from `x,y,width` and the same height arithmetic `text-box.ts` already uses; `dir: rtl` → right alignment + Cairo via `fonts` config. Mostly lossless; line wrapping may differ by a word. |
| `note` on any mark (markdown), `color`, `createdAt/updatedAt`, tombstone | Annotation contents + comment thread, author from `identity` | Note → contents/reply; identity must be the student's display name, not "Guest" as in the spike. Tombstones stay Osler-side: a deleted mark is simply not projected. |

Direction of travel matters more than the table:

1. **Osler store stays canonical.** EmbedPDF annotations are standard PDF
   annotations, which is attractive for export ("opens in Acrobat"), but
   Osler's sync, backup, marks panel, note-from-mark and markdown export
   all read the Osler records. Project Osler → EmbedPDF on open; write
   EmbedPDF edits back into Osler records (new ink arrives without
   pressure — record it as a flat-pressure stroke, which the current layer
   already understands from finger/mouse input).
2. **Identity mapping**: `annotationNamePrefix` per author plus the Osler
   record id in the annotation name, so a write-back can find its record
   instead of duplicating it on every open.
3. **Blob ink**: page ink too big for the sync document lives in R2 behind
   `blobKey`; projection must fetch those blobs before the document opens
   or ink pops in late. Same for the reverse: a heavy EmbedPDF ink session
   must split into per-stroke records (`splitPageInkRecord`) to keep sync
   documents bounded.
4. **EmbedPDF's own sync** (`clientSync`/`serverSync`) is not needed if
   the Osler store remains canonical; adopting it would mean a second sync
   protocol beside the existing `annotations` kind. Skip it.
5. **Rollout**: dual-read behind the flag (project old marks, compare
   screenshots per fixture), then write-back, then default-on for one
   cohort, pdf.js reader kept as fallback until ink fidelity is accepted
   by Eyad on a real pen.

## Open questions from the spike (answered: 8 MB accepted as default)

1. Is an ~8 MB first-open download (3.25 MB gzipped WASM + worker + JS),
   cached after that, acceptable for the default reader — or only as an
   opt-in "advanced reader"?
2. Whole-file download vs pdf.js range loading: acceptable for large
   chapters on student connections, or must EmbedPDF prove range/streaming
   first?
3. Ink fidelity: uniform-width projection of existing pressure ink, or
   keep Osler's ink layer over EmbedPDF pages (hybrid) and use EmbedPDF
   only for rendering/search/highlight?
