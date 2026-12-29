---
name: Osler
description: Self-hostable medical study platform — installable PWA, English/Arabic RTL, dark-first navy with light theme
colors:
  primary: "oklch(0.54 0.15 245)"
  primary-bright: "oklch(0.72 0.14 245)"
  primary-light: "oklch(0.4 0.1 255)"
  background-dark: "oklch(0.14 0.018 260)"
  card-dark: "oklch(0.19 0.022 260)"
  foreground-dark: "oklch(0.96 0.005 240)"
  background-light: "oklch(0.99 0.005 240)"
  foreground-light: "oklch(0.18 0.02 250)"
  muted-foreground-dark: "oklch(0.7 0.015 240)"
  success: "oklch(0.72 0.17 145)"
  warning: "oklch(0.8 0.15 80)"
  destructive: "oklch(0.68 0.21 22)"
  info: "oklch(0.7 0.17 220)"
typography:
  display:
    fontFamily: "Playfair Display, Cairo, Georgia, serif"
    fontSize: "1.875rem"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  title:
    fontFamily: "Google Sans, Geist Sans, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Google Sans, Geist Sans, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "Oswald, Geist Sans, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    letterSpacing: "0.05em"
  meta:
    fontFamily: "Google Sans, Geist Sans, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
rounded:
  xs: "4px"
  sm: "8px"
  md: "10px"
  lg: "12px"
  xl: "16px"
  2xl: "20px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
  page-inline: "16px -> 20px (md) -> 24px (lg)"
  page-block: "16px -> 20px (md) -> 24px (lg)"
  section-gap: "16px -> 20px (md) -> 24px (lg)"
  card-compact: "12px"
  card: "16px"
  card-roomy: "20px flat"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.foreground-dark}"
    rounded: "{rounded.md}"
    padding: "8px 14px"
    height: "36px"
  button-primary-hover:
    backgroundColor: "oklch(0.49 0.16 245)"
  card:
    backgroundColor: "{colors.card-dark}"
    textColor: "{colors.foreground-dark}"
    rounded: "{rounded.xl}"
    padding: "16px"
---

# Design System: Osler

Recorded from the incumbent implementation (`src/app/globals.css`, `src/components/ui/`,
`src/components/osler/ui-primitives/`) on 2026-12-22; spacing/borders/radius/elevation
sections updated by the 2026-12-28 audit (`docs/design-system-audit.md`). This documents
what exists; it does not introduce a new system. Token values above are the dark-theme defaults unless named
`-light`; light-theme values live in the `.light` block of `globals.css`, and custom
palettes derive from the same semantic tokens through the theme provider.

## Overview

**Creative North Star: "The Quiet Exam Room"**

Osler's interface is built for long, focused study sessions. The default theme is a deep
navy dark surface with a single blue primary; light theme mirrors it with near-white
surfaces and a deeper navy primary. Color is semantic, never decorative: success,
warning, destructive, and info carry answer and status meaning, and per-engine chart
colors identify content kinds. English UI uses Google Sans with Oswald for uppercase
labels and numeric values; Arabic UI uses Cairo throughout, and page titles carry an
editorial serif moment (Playfair, falling back to Cairo) that Latin faces cannot serve
for Arabic glyphs.

**Key Characteristics:**
- Dark-first navy, light theme at parity, custom palettes via semantic tokens
- One blue primary; status colors reserved for answer/status meaning
- 12px base radius — cards 16px, menus 12px, buttons 10px, small elements 8px, chips/checkboxes 4px
- Soft layered elevation (`shadow-e1` to `shadow-e4`), glow reserved for one focal element
- English LTR and Arabic RTL as first-class, mirrored layouts

## Colors

A restrained navy-and-blue palette; saturation is spent on the primary action and on
status meaning, nowhere else.

### Primary
- **Primary** (oklch(0.54 0.15 245)): primary actions, active nav, links, focus ring.
- **Primary Bright** (oklch(0.72 0.14 245)): primary as small text on dark surfaces,
  where the fill value only reaches ~2.7:1; this token clears 7.5:1.
- **Primary Light** (oklch(0.4 0.1 255)): the same role in light theme.

### Neutral
- **Background / Card / Popover (dark)** (oklch(0.14–0.21, hue 260)): page, card, and
  raised surfaces step up a half-tone each.
- **Foreground (dark)** (oklch(0.96 0.005 240)); **Muted Foreground**
  (oklch(0.7 0.015 240)) for secondary text.
- **Accent** is a near-neutral wash for hover/focus rows, never a brand hue — a saturated
  accent turns every hover into a solid color block.

### Status
- **Success** (oklch(0.72 0.17 145)): correct answers, completion.
- **Warning** (oklch(0.8 0.15 80)): accuracy, due counts, flagged items.
- **Destructive** (oklch(0.68 0.21 22)): wrong answers, destructive actions.
- **Info** (oklch(0.7 0.17 220)): informational accents, sparingly.
- Each status color has a `-soft` tint surface; labels are tuned to clear 4.5:1 on their
  own tint, verified by `npm run audit:colors`.

### Named Rules
**The Semantic Color Rule.** Never hardcode palette colors in components; use
`success` / `warning` / `destructive` / `info` tokens so meaning survives theme changes.
**The Neutral Accent Rule.** Accent stays near-neutral in every palette.

## Typography

**Display / Body / Label Fonts:** Playfair Display (titles, serif moments), Google Sans
(English UI), Oswald (uppercase labels, numeric values), Cairo (Arabic UI), Newsreader
(library article body), JetBrains Mono (code).

### Hierarchy
- **Display** (700, 1.875rem): page titles via `.osler-page-header__title`.
- **Title** (600, 1.25rem): inline hub headers, card titles.
- **Body** (400, 0.875rem): UI text, subtitles (muted, max-w-2xl).
- **Label** (500, 0.75rem, uppercase, tracking-wider): eyebrows, section labels.
- **Meta** (400, 0.6875rem `text-2xs`): badges, timestamps, helper text. The ladder is
  14/12/11 (`text-sm`/`text-xs`/`text-2xs`); nothing renders smaller than the 11px meta
  step except a few decorative spots, because Arabic x-height sits below the Latin
  faces. `text-2xs` inherits the body line-height (1.5 Latin, 1.85 Arabic) so vocalised
  marks do not clip, and Arabic label recipes add +10% on their own step.

## Layout

Pages sit in `.osler-page__inner` containers: max-w-5xl default, max-w-6xl wide,
max-w-4xl narrow, fluid for spatial workspaces. The rhythm is tokenised
(compact audit 2026-12-29): `--osler-pad-page-inline`,
`--osler-pad-page-block` and `--osler-gap-section` all step
16px → 20px (md) → 24px (lg), card padding `--osler-pad-card-compact` 12px /
`--osler-pad-card` 16px / `--osler-pad-card-roomy` 20px flat. Segmented
switchers are intrinsic-width (`w-fit`, 36px tall: 3px inset, 2px gap, 28px
items) unless a caller opts into `fullWidth`; header search is 32px tall in
the 48px bar (8px clearance to the separator), capped at 22rem student /
224-256px admin. Visual density never shrinks the finger target: coarse
pointers keep the 44px hit halo on buttons/links at zero layout cost, and
menu/switch/select rows keep a real 44px. Hub headers
sit 16px under the app bar (`pt-3 md:pt-4` via `--bar-tight`). Component-internal
gaps use the 4px Tailwind scale (half steps 6/10/14px allowed); arbitrary
spacing literals are banned by `npm run audit:design-tokens` — alignment indents
that cannot sit on the scale use the named `--osler-indent-*` tokens. Density is
by audience: student surfaces comfortable, admin compact (h-8/h-7 controls,
denser rows), same tokens at tighter steps; primary touch targets stay ≥44px
(`--osler-touch-min`), control heights `--osler-control-h-sm` 32 /
`--osler-control-h` 36 / `--osler-control-h-lg` 40px. Safe-area utilities
(`.safe-pt`, `.safe-pb`) and the `--osler-top-inset` variable govern full-screen
overlays and title bars.

## Elevation & Depth

Soft, layered shadows read as depth rather than drop shadows: `shadow-e1` resting cards,
`shadow-e2` hover/raised, `shadow-e3` popovers/dialogs, `shadow-e4` highest surfaces.
`shadow-glow` (primary-tinted ring plus soft glow) is reserved for a single focal
element per viewport. Borders are white at 14% on dark (`--border`), 48% for
`--border-strong` raised edges.

## Shapes

Base radius 12px lifts the scale into a soft register: cards 16px (radius-xl), menus
12px (radius-lg), buttons/inputs 10px (radius-md), small elements 8px (radius-sm),
chips/checkboxes/swatches 4px (radius-xs), large sheets and the PDF toolbar 20px
(radius-2xl). Chips and pills are fully rounded (`--radius-pill`). Bare `rounded`
and arbitrary `rounded-[Npx]` are banned (guard above); the NBME/UrWorld exam skins
are exempt because they keep their own classic exam chrome. Borders are 1px
(`--osler-border-width`) semantic tokens, never hardcoded grays: `border-border`
resting, `border-border-strong` for inputs and raised edges — the affordance edge
that says "type/tap here" — and `hover:border-primary/40` on interactive cards.
Elevation is only `shadow-e1..e4` (+ `shadow-glow`, `shadow-none`); stock Tailwind
shadow steps are banned by the same guard.

## Components

Canonical patterns live in `src/components/osler/ui-primitives/` (`PageHeader`,
`SectionHeading`, `StatTile`, `EmptyState`, `LoadingState`, `OslerCard`,
`InteractiveCard`) and `.osler-*` utility classes in `globals.css`; shadcn primitives in
`src/components/ui/` cover dialogs, popovers, tabs, and inputs. Prefer primitives over
hand-rolled Tailwind recipes.

- **Buttons:** 36px default height (32px sm, 40px lg), 10px radius, 14px medium text,
  `active:scale-[0.97]`, 150ms transitions, visible focus ring (`ring-ring/50`, 3px).
- **Cards:** card surface token, 16px radius, `shadow-e1` resting, `shadow-e2` on hover
  for interactive cards.
- **Page header:** eyebrow (uppercase label) + serif title + muted subtitle, or the
  inline variant with icon chip and trailing actions that stack on phones.
- **Status indicators:** semantic status tokens on their `-soft` tints; color never
  carries meaning alone (icon or label always present).
- **Icons:** lucide-react by name app-wide; Phosphor in the PDF toolbar (owner's
  pick there). Never inline SVG or emoji as icons. Whether Phosphor spreads
  app-wide is an open owner consultation — do not migrate unilaterally.
- **Motion:** framer-motion, UI durations under 0.3s, `prefers-reduced-motion` honored,
  haptics and view transitions wired on primary actions and navigation.

## Do's and Don'ts

### Do:
- **Do** use semantic tokens (`text-primary`, `bg-muted`, `success`/`warning`/…) so both
  themes and custom palettes stay correct.
- **Do** use `PageHeader`, `StatTile`, `OslerCard` and friends instead of re-rolling
  header/card/stat recipes.
- **Do** ship every English string with its Arabic translation in the same commit, and
  check RTL mirroring, safe areas, and reduced motion on new surfaces.
- **Do** keep the exam timer, answer key, and Arabic copy exact — see PRODUCT.md.

### Don't:
- **Don't** hardcode hex or Tailwind palette colors (`text-emerald-500` etc.) in
  components.
- **Don't** saturate the accent token or spend the glow shadow on more than one focal
  element per viewport.
- **Don't** render text below the 11px floor, and don't fold `env(safe-area-inset-top)`
  directly — use `--osler-top-inset`.
- **Don't** add per-view search inputs; content search lives in the global search bar.
