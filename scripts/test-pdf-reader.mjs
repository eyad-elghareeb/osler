#!/usr/bin/env node
/**
 * PDF reader: `npm run test:pdf-reader`.
 *
 * Two halves, both of which fail quietly in a real build:
 *
 *  - The arithmetic around pdf.js: a page that is drawn a few pixels too wide
 *    makes the document scroll sideways, and a zoom ladder that overshoots its
 *    ends leaves a student pressing a button that does nothing. Neither throws.
 *  - The wiring: pdf.js and its worker are two of the heaviest things in the
 *    app, and importing them anywhere but inside the lazily loaded reader would
 *    put them on the first paint of every page. The reader must also stay
 *    behind the experiment flag, and pdf.js's own editor toolbar must stay
 *    hidden, because the student sees one bar and it is ours.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

const ROOT = process.cwd();

runNpx([
  "esbuild",
  "src/components/osler/pdf-reader/pdf-scale.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.pdf-scale.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const S = requireBundle("../out/.pdf-scale.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => {
  if (!value) failures.push(`${label}: expected a truthy value, got ${JSON.stringify(value)}`);
};

// ── fitting the page to the space ───────────────────────────────────────────
const a4 = { width: 595, height: 842 };
eq(S.fitScale(a4, 607), 1, "a viewport exactly the page width plus padding fits at 100%");
eq(S.FIT_PADDING, 12, "fit keeps 6px a side and no more: width belongs to the document");
ok(S.fitScale(a4, 400) < 1, "a narrower viewport scales the page down");
ok(S.fitScale(a4, 1200) > 1, "a wider viewport scales the page up");
ok(
  a4.width * S.fitScale(a4, 400) <= 400 - S.FIT_PADDING + 0.001,
  "a fitted page is never wider than the space it is drawn in"
);
eq(S.fitScale(a4, 0), 1, "a container with no width falls back to 100% instead of Infinity");
eq(S.fitScale({ width: 0, height: 0 }, 800), 1, "a page with no size falls back to 100%");
eq(S.fitScale(a4, 100000), S.MAX_SCALE, "a huge viewport is clamped at the ceiling");

// ── the zoom ladder ─────────────────────────────────────────────────────────
eq(S.stepZoom(1, 1), 1.25, "up from 100% is the next rung");
eq(S.stepZoom(1, -1), 0.75, "down from 100% is the rung below");
eq(S.stepZoom(4, 1), 4, "the top rung stays on the top rung");
eq(S.stepZoom(0.5, -1), 0.5, "the bottom rung stays on the bottom rung");
eq(S.stepZoom(1.0835, 1), 1.25, "up from a fit-width scale lands on the next rung");
eq(S.stepZoom(1.0835, -1), 1, "down from a fit-width scale lands on the rung below");
ok(S.stepZoom(2.9, 1) === 3, "up from between rungs takes the next one, not a jump to the end");
ok(S.stepZoom(0.6, -1) === 0.5, "down from between rungs takes the rung below");

eq(S.clampScale(0), S.MIN_SCALE, "zero is clamped to the floor");
eq(S.clampScale(99), S.MAX_SCALE, "a runaway scale is clamped to the ceiling");
eq(S.clampScale(Number.NaN), 1, "a broken scale reads as 100%, not as zero");

// ── the wiring ──────────────────────────────────────────────────────────────
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const walk = (dir) => {
  const out = [];
  for (const entry of readdirSync(join(ROOT, dir))) {
    const full = join(ROOT, dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(relative(ROOT, full)));
    // Normalise separators: relative() yields `\` on Windows, READER below is `/`.
    else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".d.ts")) out.push(relative(ROOT, full).replaceAll("\\", "/"));
  }
  return out;
};

const READER = "src/components/osler/pdf-reader/pdf-reader.tsx";
const reader = read(READER);

ok(/import\("pdfjs-dist\/build\/pdf\.mjs"\)/.test(reader), "pdf.js is imported dynamically inside the reader");
ok(!/pdf_viewer/.test(reader), "pdf.js's own viewer is not used: the column, zoom and chrome are ours");
ok(!/^import .*pdfjs-dist/m.test(reader), "the reader has no static pdf.js import of its own");

const importers = walk("src").filter(
  (file) => file !== READER && /from\s+"pdfjs-dist|import\("pdfjs-dist/.test(read(file))
);
eq(importers, [], "nothing else in the app imports pdf.js");

ok(/IntersectionObserver/.test(reader), "pages rasterise only near the viewport (virtualised column)");
ok(/startPageApplied/.test(reader) && /goToPage\(startPage, "auto"\)/.test(reader),
  "the deep-linked start page is applied from an effect after the pages mount, not one boot-time frame that can miss them");
ok(/gesturechange/.test(reader) && /ctrlKey/.test(reader), "pinch and ctrl-wheel zoom are handled by the reader");
ok(/TextLayer/.test(reader), "each rendered page carries a text layer for search and assistive tech");
ok(!/embedpdf/i.test(reader), "no EmbedPDF anywhere in the reader");

const viewerHost = read("src/components/osler/pdf-viewer.tsx");
ok(
  !/isExperimentalOn/.test(viewerHost),
  "the reader is the surface for everyone, with no flag to turn on first"
);
ok(
  /onFailed=/.test(viewerHost),
  "and a document it cannot open drops to a way the student can still read it"
);
ok(
  /dynamic\(\s*\n?\s*\(\) => import\("\.\/pdf-reader\/pdf-reader"\)/.test(viewerHost),
  "the reader chunk is loaded on demand, not with the article page"
);

// Nothing here may write to a document or the network on its own: marks go
// through the annotation store, never around it.
const writes = ["save_file", "create_file", "fetch(", "XMLHttpRequest"];
for (const needle of writes) {
  if (reader.includes(needle)) failures.push(`the reader should not call \`${needle}\``);
}


// ── the mark-up bar ─────────────────────────────────────────────────────────
// The bar is the reader's whole chrome, and its failure modes are quiet: a
// button with no handler looks exactly like one that works, a hardcoded dark
// slab looks deliberate until the light theme, and a raw colour id read aloud
// is only wrong in Arabic. Pin the wiring so none of them can come back.
const bar = read("src/components/osler/pdf-reader/annotations-bar.tsx");
const marksPanel = read("src/components/osler/pdf-reader/marks-panel.tsx");
for (const [name, source] of [["annotations-bar", bar], ["marks-panel", marksPanel], ["pdf-reader", reader]]) {
  ok(!/bg-\[rgba\(28,34,43|bg-\[#20262f\]|bg-\[rgba\(34,40,50/.test(source),
    `${name} paints no hardcoded dark slab in either theme`);
  ok(!/text-\[(9|10)px\]/.test(source), `${name} sets no type below 11px`);
  ok(!/text-white\//.test(source), `${name} colours text from the theme, not from white`);
}
ok(/BAR_MATERIAL/.test(bar) && /bg-popover/.test(bar),
  "the bar's material is the semantic popover surface, so it follows the theme");
ok(/aria-haspopup="menu"/.test(bar) && /if \(menu\) closeMenu\(\);/.test(bar) && /setMenu\(true\)/.test(bar),
  "more opens a menu instead of doing nothing, and closing it disarms the clear confirm");
ok(/const TOOLS: ToolName\[\] = \["pan", "pen", "chisel", "mono", "pencil", "marker", "eraser", "lasso", "ruler", "text"\]/.test(bar),
  "the bar carries pan, the pens, highlighter, eraser, lasso, ruler and text, and nothing else");
ok(!/onRedo|canRedo|Redo2/.test(bar), "undo only: no redo in the bar");
ok(/inputMode/.test(bar) && /pencil-only/.test(bar) && /role="group" aria-label=\{labels\.inputMode\}/.test(bar),
  "the pencil-only / touch-drawing switch lives in the more menu");
ok(/confirmClear/.test(bar) && /onClearPage/.test(bar),
  "clearing the page is asked first, never one tap");
ok(/page: number/.test(bar) && /\}, \[page, canClearPage\]\);/.test(bar) && /page=\{page\}/.test(reader),
  "the clear confirm is armed for one page: scrolling away disarms it instead of retargeting it");
ok(/onPinchPreview/.test(reader) && /commitPreview/.test(reader) && !/onPinchZoom/.test(reader),
  "pinch previews on the compositor and commits once, never per move");
ok(/offscreen/.test(reader) && /drawImage\(offscreen/.test(reader),
  "pages render offscreen and swap atomically, so no frame is blank");
ok(/type="color"/.test(bar) && /BAR_COLOURS\.map/.test(bar),
  "preset colours plus a custom picker");
ok(/onToggleMarks/.test(bar) && /onToggleMarks=/.test(reader),
  "the more menu reaches the marks list");
ok(!/aria-label=\{c\.id\}/.test(bar) && /labels\.colours\[c\.id\]/.test(bar),
  "colour dots are named from the dictionary, never by raw id");
ok(/type="color"/.test(bar), "the colour row ends in a custom colour picker");
ok(/BAR_BOTTOM_OFFSET/.test(bar) &&
   /--osler-float-bottom/.test(read("src/lib/osler/pdf-toolbar-dock.ts")),
  "docked at the bottom, the bar floats above the phone tab capsule");
ok(/snapToolbarDock/.test(bar) && /data-osler-dock/.test(bar) && /isVerticalDock/.test(bar),
  "the bar drags and snaps to an edge, standing vertical on the sides");
ok(/TOOLBAR_DOCK_KEY/.test(reader) && /osler-settings-changed/.test(reader),
  "the dock is remembered in synced settings, so it follows the account");
const inkLayer = read("src/components/osler/pdf-reader/ink-layer.tsx");
ok(!/window\.getSelection/.test(inkLayer) && /tool === "marker" \? Math\.min\(opacity, 0\.55\)/.test(inkLayer),
  "the highlighter is a free translucent wide pen, not a text selection");
ok(/pointerEvents: "auto"/.test(inkLayer),
  "a placed text box takes the pointer, so it can be typed into");
ok(/role="toolbar"/.test(bar) && /labels\.toolbar/.test(bar),
  "the toolbar is named as a toolbar, not as the pen");
ok(/overflow-x-auto/.test(bar) && bar.indexOf("overflow-x-auto") < bar.indexOf("ref={moreRef}") &&
   /<\/div>\s*<button\s+ref=\{moreRef\}/.test(bar),
  "the tools scroll inside the pill and More stays pinned visible on a phone");
for (const key of ["toolbar", "customColour", "colour.ink", "search", "scrollHint", "scrollHintPencilOnly", "inputMode", "inputMode.pencilOnly", "inputMode.touch", "clearPage", "clearPageConfirm", "clearPageAction", "cancel", "moveBar"]) {
  for (const lang of ["en", "ar"]) {
    ok(read(`src/lib/osler/i18n/${lang}.ts`).includes(`"pdf.reader.${key}"`),
      `pdf.reader.${key} ships in ${lang}`);
  }
}


// ── overlap, chrome return, and page selection (Eyad, 2026-12-27) ─────────
// A flat tool must never render through the round outline: that is the one
// construction whose fill cancels where a stroke crosses itself (white
// holes in an overlapping chisel scribble), and a legacy mark with no nib
// recorded used to fall back to it.
ok(/mark\.tool === "chisel" \|\| mark\.tool === "marker"\) && pointsOut\.length > 0/.test(inkLayer)
   && !/mark\.nib !== undefined/.test(inkLayer),
  "chisel and marker always sweep the flat nib, even with no nib recorded");
ok(/Number\.isFinite\(mark\.nib\) \? mark\.nib : Math\.PI \/ 4/.test(inkLayer),
  "a legacy flat mark sweeps at the default 45 degree nib");
ok((inkLayer.match(/fillRule="nonzero"/g) ?? []).length >= 3
   && /setAttribute\("fill-rule", "nonzero"\)/.test(inkLayer),
  "wet, committed and preview ink all fill nonzero explicitly, never by default");
ok(/QUADS_PER_PATH/.test(inkLayer),
  "flat-nib quads are chunked across path elements, not one giant subpath list");
// Chrome returns when asked, not on a timer.
ok(!/revealAt|CHROME_REVEAL|type: "tick"/.test(reader),
  "no idle timer brings the chrome back");
ok(/type: "finger-tap"/.test(reader) && /event\.pointerType === "touch"/.test(reader),
  "one finger tap asks for the chrome back");
// Eyad, 2026-12-27: the way back is an eye, and only while the tools are
// hidden — with the chrome up it must not be on the page at all.
const cornerEye = reader.slice(reader.indexOf("data-osler-chrome-corner") - 400, reader.indexOf("data-osler-chrome-corner") + 900);
ok(/status === "ready" && chromeHidden && \(/.test(cornerEye)
   && /<ReaderIcon name="eye" size=\{24\} \/>/.test(cornerEye) && !/SlidersHorizontal/.test(reader)
   && /size-11/.test(cornerEye) && /type: "corner-button"/.test(cornerEye)
   && /aria-label=\{t\("pdf\.reader\.expand"\)\}/.test(cornerEye)
   && /env\(safe-area-inset-bottom/.test(cornerEye),
  "a 44px corner eye, rendered only while the chrome is hidden, above the safe area");
for (const lang of ["en", "ar"]) {
  ok(read(`src/lib/osler/i18n/${lang}.ts`).includes('"pdf.reader.expand"'),
    `the corner eye is named in ${lang}`);
}
// The page is paper, not selectable text; editors stay editors.
ok(/-webkit-user-select: none/.test(reader) && /user-select: none/.test(reader)
   && /-webkit-touch-callout: none/.test(reader),
  "the page, canvas and text layer take no selection and no touch callout");
ok(/onSelectStart/.test(reader) && !/closest\("\.pdfViewer \.page"\)/.test(reader)
   && /input, textarea, select, \[contenteditable\]/.test(reader),
  "a selection cannot start anywhere on the page surface, margins included, and editors are exempt");
ok(!/::selection/.test(reader), "no selection paint remains on the text layer");
ok(/userSelect: "text"/.test(inkLayer),
  "a typed text box being edited still selects its own text");

// ── swipe-back and the context menu (Eyad, 2026-12-28) ─────────────────────
// Some tools still triggered swipe-to-go-back, and a long press sometimes
// opened the context menu. Three holes, pinned shut here: the reader told
// its host only about some tools, two hosts never listened at all, and the
// no-callout CSS covered the page but not the margins or the chrome.
ok(/toolHoldsHostGestures\(tool\)/.test(reader) && /onDrawingChange\?\.\(toolArmed\)/.test(reader),
  "the reader tells its host about every armed tool, pan/lasso/ruler included");
ok(!/const drawingTool =/.test(reader),
  "the old partial tool list that let lasso/ruler/pan swipe back is gone");
const pdfsStudio = read("src/components/osler/pdfs-studio.tsx");
ok(/swipeDisabled=\{toolArmed\}/.test(pdfsStudio) && /onDrawingChange=\{setToolArmed\}/.test(pdfsStudio),
  "the PDFs shelf holds its swipe-back off while a tool is armed");
const library = read("src/components/osler/library.tsx");
ok(/swipeDisabled=\{hlCtrl\.tool !== null \|\| pdfToolArmed\}/.test(library),
  "the library's mobile stack holds swipe-back off while a PDF tool is armed");
ok(/disabled: !!\(activeFile \|\| activeNotion\) \|\| hlCtrl\.tool !== null \|\| pdfToolArmed/.test(library),
  "the library's swipe-dismiss stands down while an article is open or a PDF tool is armed, on every form factor (the drag stamps user-select: none over the reader otherwise)");
ok(/onDrawingChange=\{setPdfToolArmed\}/.test(library)
   && /onDrawingChange=\{onPdfToolArmed\}/.test(library)
   && /onPdfToolArmed=\{setPdfToolArmed\}/.test(library),
  "both library readers (desktop and mobile) report the armed tool up");
// The mobile reader still rides the draggable NavigationStack subpage
// (swipe-back is deliberate there), so disarming the root was not
// enough: the layer's inline user-select: none computed down to every
// paragraph at 412px and selection came back empty (review r5). The
// article container names itself selectable, paid no-select excepted.
const globalsCss = read("src/app/globals.css");
ok(/html:not\(\[data-osler-no-select\]\) \.library-article \{[^}]*user-select: text/.test(globalsCss),
  "library article text stays selectable under the mobile swipe-back layer, paid no-select excepted");
// Review r6: the prose surfaces carried the unconditional rule the
// library article was excepted from, so paid QBank explanations stayed
// selectable under the no-select policy (the element's own text beats
// the inherited none from <html>).
ok(/html:not\(\[data-osler-no-select\]\) \.osler-prose/.test(globalsCss)
   && !/\[contenteditable="true"\], \.osler-prose/.test(globalsCss),
  "prose text stays selectable except under the paid no-select policy");
// Review r7: the same unconditional-text hole survived in three more
// places the r6 sweep missed — the choice text's Tailwind select-text
// utility (its osler-prose class already carries the scoped rule), the
// alternate-player stem/window-body rules, and the desktop .osler-no-select
// restore. Each element-level text beats the inherited none.
ok(!/select-text/.test(read("src/components/osler/qbank/quiz-view/question-content.tsx")),
  "choice text carries no unconditional select-text utility");
ok(/html:not\(\[data-osler-no-select\]\) \.osler-no-select/.test(globalsCss),
  "desktop chrome selection restore obeys the paid no-select policy");
ok(/set_paid_pack/.test(read("docs/mcp.md")),
  "docs/mcp.md names set_paid_pack in the human-approval list (r6)");
const articleModal = read("src/components/osler/article-modal.tsx");
ok(/disabled: !isPhone \|\| showSidebar \|\| pdfToolArmed/.test(articleModal)
   && /onDrawingChange=\{setPdfToolArmed\}/.test(articleModal),
  "the article modal's drag-dismiss stands down while a PDF tool is armed");
// The menu itself: refused on the reader surface, editors exempt.
ok(/onContextMenu=/.test(reader) && /readerOwnsContextMenu\(/.test(reader)
   && /input, textarea, select, \[contenteditable\]/.test(reader),
  "the reader refuses the context menu on its surface, editors exempt");
ok(/data-osler-tool-armed/.test(reader),
  "the reader root names the armed state its gesture CSS keys off");
ok(/data-suppress-ctx-longpress=\{toolArmed \|\| undefined\}/.test(reader),
  "while a tool is armed the reader opts out of the app-wide long-press menu (a smart-ink hold is not a menu request)");
ok(/\.osler-pdf-reader\[data-osler-tool-armed\] \{[^}]*touch-action: pan-y/.test(reader),
  "while a tool is armed a horizontal swipe starting on the chrome is not the browser's");
ok(/\.osler-pdf-reader \.osler-pdf-scroll \{[^}]*-webkit-touch-callout: none/.test(reader)
   && /\.osler-pdf-reader \.osler-pdf-scroll \{[^}]*overscroll-behavior: contain/.test(reader),
  "the margins around the page take no callout and chain no overscroll, like the page");
ok(/overscroll-contain/.test(reader) && /touchAction: "pan-x pan-y"/.test(reader),
  "the scroller still pans natively for reading and the pan tool");
ok(/toolHoldsPageGestures\(tool\)/.test(inkLayer) && /style\.touchAction = "none"/.test(inkLayer),
  "an ink tool still takes the page's pan/pinch off the browser");

if (failures.length) {
  console.error(`test:pdf-reader - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pdf-reader - ok");

