# NBME skin

NBME is a **theme inside the UrWorld player**: a student picks it as the test
interface (`interfaceMode: "nbme"` in quiz settings, chosen in the QBank
settings panel or in the player's own settings modal) and the real session —
questions, answers, marks, navigator, timer, tutor/timed reveal rules,
finish/review — runs on the UrWorld runner re-skinned with the NBME chrome
(`.nbme-theme` in `src/components/osler/qbank/urworld/urworld.css`, mounted by
`urworld-router.tsx`). Switching UrWorld <-> NBME mid-session only changes a
prop on the mounted runner, so the attempt is untouched; like the rest of
`interfaceMode` it is locked while a timed attempt runs
(`src/lib/osler/exam-settings.ts`). The block flow in
`src/lib/osler/qbank/nbme-mode.ts` is **not** activated by the theme: Eyad
asked for a theme, so reveal/block rules stay the session's own.

The standalone reproduction of the reference interface captured in
`SPEC-04c13261.md` still lives in `src/components/osler/qbank/nbme/` and is
reachable at `/nbme` (a page outside the `(app)` group). It is kept as a
capture-comparison preview with fixed demo items — not a session route, and
not the way a student reaches NBME any more. The tables below describe that
preview; the in-player theme shares its palette and geometry.

## What is built

| Surface | State |
| --- | --- |
| Frame: 64px top bar, 104px question-status panel, 56vw stem column, 44px bottom bar, bordered option group with 39.39px rows | captured, reproduced |
| Item screen: stem blocks (paragraphs, in-stem lab tables), option rows with radio, strike-out, highlight, "Mark Question", navigator with answered / unanswered / flagged glyphs, timers | captured, reproduced |
| Lab Values panel: docked right column, search, SI checkbox, four tabs, table, close | captured, reproduced |
| End Block warning dialog | captured, reproduced |
| Result Summary: stripped chrome, serif face, the caller's numbers | captured, reproduced |
| Settings menu: Resize Text (100-200%), Color Theme (Default, White on Black), Help | captured, reproduced; both submenus are live controls, and at 150% and above the menu sits at the bottom edge as the capture does |
| Dark theme, 150% zoom, narrow (954px) layout, Arabic (RTL) | captured, reproduced |
| **Block review** | **reconstructed, not captured** |
| Help panel | an addition: names the keyboard the skin answers to, because the capture has no help text of its own |
| Calculator | not built; the tool says so |

## The reconstructed review

The reference ships review class names but no capture of the review screen, so
`phase === "review"` in `nbme-screen.tsx` is a reconstruction and is labelled
as one in the code. It follows the item screen: the same chrome, the same
status vocabulary as the navigator (filled dot = unanswered, flag = marked),
one row per item, a row returns to its item, and a button returns to the
summary. Grading comes from the caller as `review?: Array<{ id, correct }>`; a
`null` entry prints "Not graded". The skin never computes or invents a score.

## Keyboard

The capture cannot show what keys do, and an exam cannot be sat without them, so
the item screen answers to the keyboard: A-E or 1-5 pick an option, the left and
right arrow keys move between items, and F marks the current item. A keystroke
inside a field, or with the End Block warning or the Settings menu open, is left
alone. Escape closes the Settings menu, the help panel and the warning dialog,
dialogs first. The warning and the help panel trap focus with the app's shared
`useModalFocus`, so the keyboard cannot wander behind them. This is an addition,
not something read out of the reference.

## Deliberate deviations from the reference

1. **One page, not eight iframes.** The original embeds each panel as its own
   iframe; this renders one document with the same geometry.
2. **A usable narrow layout.** At 954px the navigator collapses above the stem
   instead of being dropped, so the block stays workable on a phone.
3. **The Result Summary has no dark variant.** The capture shows it light, and
   the dark class is built for the item grid, where every surface carries its
   own colour. Applied to the summary it put white text on a white page, so the
   summary stays light and says so here rather than inventing a look.
4. **Font substitution.** The reference asks for `Arial_for_NBME`, which is not
   installed here and is not redistributable. The stack is
   `"Arial Unicode MS", Arial, "Liberation Sans", Helvetica, "Lucida Sans
   Unicode", "Trebuchet MS", sans-serif`, which renders as Liberation Sans on
   the render box. Option rows are pinned to `min-height: 39.39px` because the
   reference's row height comes from its own face's metrics.
5. **Portal at `document.body`.** A fixed-position child of a transformed
   provider wrapper anchors to that wrapper, not the viewport.

## Renders

`node render-nbme.mjs` (and `render-nbme-extra.mjs` for the menu and review)
capture every state against `next dev` on port 3100. Item content is
LTR-isolated inside the RTL shell.

## What an existing instance has to do

Nothing. The theme is a student quiz setting (`interfaceMode: "nbme"`, junk
values normalize to Osler and the pre-rename UrWorld value still migrates);
the `/nbme` preview adds no storage keys, no worker routes and no migration.
`?theme=` and `?zoom=` exist for preview renders only.

`?demo=review` appends a third demo item (an ungraded one) so a render can show
an unanswered row, a marked row and a `null` grade side by side. It is the only
thing that reaches the demo item: the route adds it solely when that parameter
is present, and a normal visit never sees it.
