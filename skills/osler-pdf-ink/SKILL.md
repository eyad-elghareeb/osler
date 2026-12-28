---
name: osler-pdf-ink
description: Osler PDF reader and ink — pdf.js reader, pen/highlighter/chisel tools, Smart Inking shape/scribble recognition, toolbar docking. Use for PDF reader or annotation work.
---

# PDF reader & ink

Canonical: `docs/pdf-reader.md`, `docs/pdf-engine.md`.
Code: `src/components/osler/pdf-reader/`, `src/lib/osler/ink-smart.ts`.

## Principles

- The reader is the in-house pdf.js reader. Patch it in place; do not
  swap in an external viewer without an explicit decision.
- Ink must feel like ink: tilt/pressure vary stroke width, chisel tip
  angle is a tool setting, highlighter is a real translucent tip,
  light stroke stabilisation, whole-stroke eraser, undo only.
- Overlapping chisel/highlighter strokes must not show substructure
  artifacts — composite so overlap reads as one even mark.
- Tools hide while writing/scrolling and return on a single finger
  tap or the small corner restore button (shown only while hidden),
  not on a timer. Text selection is disabled in the reader so page
  selection cannot trigger by accident.
- Drawing must not trigger swipe-back navigation or the context menu;
  pan/pinch/tap-to-show keep working. Toolbar snaps to edges/corners,
  position saved per account; touch targets stay ≥44px.

## Smart Inking

Draw-and-hold (~0.5s) straightens square/circle/line/triangle/arrow;
scribble-and-hold erases. Recognition must accept genuinely
hand-drawn shapes and wide scribbles, and hold tracking must not
consume itself during the stroke. Imitate proven open-source
recognizers (e.g. $1) rather than inventing thresholds blind.

## Verify

`npm run test:ink-smart`, `test:ink-geometry`, `test:ink-input`,
`test:pdf-reader`, `test:pdf-toolbar-dock`, `audit:lazy-pdf`, then
exercise the actual gestures in a browser (draw-and-hold each shape,
scribble-erase, overlap strokes, hide/restore tools) at desktop and
tablet widths, light/dark, EN/AR. Real tablet Safari feel is a human
judgement call — say so instead of claiming it from emulation.
