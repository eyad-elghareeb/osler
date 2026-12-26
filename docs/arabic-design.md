# Arabic design in Osler

Grounded in Apple WWDC22 "Design for Arabic" (Mohamed Samir), applied to
Osler's existing RTL layer in `src/app/globals.css`. Arabic support is not
translated text in a mirrored shell; it is four inspectable questions:
direction, typography, iconography, numerals.

## Direction

- The whole layout flows right to left: titles, buttons, navigation order,
  paragraphs aligned to the start (right), carousels and swipeable rows,
  pagination, segmented controls, toggles, and time-based charts (early time
  on the right). The mental model is an Arabic book: start on the right,
  advance to the left.
- Content with intrinsic direction does **not** flip: images, video, clocks,
  media controls, and numbers keep their physical direction.
- Osler implements this with logical properties (`ms-`, `me-`, `ps-`, `pe-`,
  `start-`, `end-`) plus the `html[dir="rtl"]` block in `globals.css`.
  New UI must use logical properties; physical `left`/`right` needs a
  comment explaining why it must not mirror.

## Typography

- Arabic is a connected script. **Letter-spacing is always 0 in Arabic** —
  positive tracking breaks joins, negative tracking (`tracking-tight`)
  squeezes them shut. Kashida is the font's own linkage; do not fake it
  with spacing. This is enforced for every tracking utility under
  `html.osler-ar`.
- Arabic has no uppercase and Arabic faces match Latin lowercase volume, so
  small uppercase-designed Latin labels read optically smaller in Arabic.
  Compensate **+10% font size** on label recipes (page eyebrow, section
  heading, stat-tile label), never on body copy.
- Arabic glyphs are taller than Latin (dots, vocalization, diacritics).
  Headings get `line-height: 1.5` and body `1.85` in Arabic so marks do
  not clip.
- Cairo is the Arabic face (self-hosted subsets, assembled as
  `--font-cairo`); `font-optical-sizing: auto` lets the variable face favour
  legibility at small sizes and form at display sizes, the split SF Arabic
  makes automatically.
- Opacity is applied to whole words/phrases (color tokens), never per
  letter, so joins do not show seams.

## Iconography

- Directional symbols mirror: back/forward chevrons and arrows, text-flow
  icons (lines align right), speaker direction, calendar progress.
  Use the existing `rtl-flip-x` utility / `rtl:` variants.
- Non-directional symbols do not mirror: search magnifier (right-hand
  angle), camera, microphone, clock hands.
- Prefer locally relevant symbols over literal translations of Latin ones.

## Numerals

- Two systems exist: Western Arabic (0-9) and Eastern Arabic (٠-٩).
  Egypt uses both. Osler deliberately renders **Western Arabic numerals**
  in the Arabic UI (`lnum` in `globals.css`): medical dosages, lab values,
  and exam numbers must be unambiguous, and the content itself is authored
  with 0-9. Revisit only as a user setting, never per-screen.
- Numbers themselves never mirror and stay LTR inside Arabic sentences;
  Latin drug names, lab values, and code stay LTR via `.osler-content-en`
  and the `pre`/`code` rules.

## Checklist for new Arabic UI

1. Logical properties only; check the screen in RTL, not just translated.
2. No letter-spacing on Arabic text; labels sized +10% optically.
3. Directional icons mirrored, physical icons left alone.
4. Numbers Western, LTR, tabular where they align.
5. Screenshot Arabic mobile and desktop before merge; English unchanged.
