---
name: osler-browser-qc
description: Browser QC and screenshots for Osler — run the real app, exercise gestures, check overflow/RTL/a11y, capture honest before/after screenshots. Use for any visual or interactive change.
---

# Browser QC & screenshots

Canonical: `docs/e2e.md`, `docs/e2e-known-reds.md`,
`docs/assets/README.md` (screenshot naming), `AGENTS.md` design rules.

## Method

1. Run the actual app (dev server or a disposable instance) and open
   the changed screens. Code-only review does not verify UI.
2. Exercise the exact interaction as a user would: tap targets,
   gestures (draw-and-hold, swipe, drag), keyboard focus/Escape,
   dialogs. Passing tests plus a screenshot of the resting state do
   not prove a gesture works.
3. Sweep the matrix that matters: desktop + mobile (+ tablet for
   touch surfaces), EN + AR (RTL), light + dark. Check horizontal
   overflow, clipped menus, 44px touch targets, accessible names on
   icon-only controls, console errors.
4. Suites: `npm run test:ui`, `test:ui:overflow`, `test:e2e`, plus
   the audits for the area (`audit:rtl-*`, `audit:modal-a11y`,
   `audit:touch-focus`, `audit:icon-buttons`).

## Screenshots

- Capture fresh, after the change lands, from the build you claim.
  Never resend an old capture as new; label before/after honestly.
- Showcase captures follow `docs/assets/README.md`:
  `<surface>-<lang>-<width>.png` under
  `docs/assets/screenshots/{desktop,mobile,admin,pdf}/`, both
  languages for README use, no student data or instance URLs in frame.
- If a shot is not ready or a surface cannot be exercised (real
  tablet Safari feel, palm rejection), say exactly that instead of
  implying verification you did not do.
