# Visual parity with the Tauri window

> **Historical.** This describes the Tauri app that 0.6.0 removed. It is kept as the record of the audit that justified the removal, not as a guide to the code that exists now; for that, see [`docs/desktop-app.md`](../docs/desktop-app.md).

The native window has to look like the Tauri one, not like a native window that
does the same things. That means the look is not ours to design: every colour,
size, gap and radius comes from `tauri-admin/frontend/styles.css`, and anything
that still looks like egui is a bug.

This file is the inventory. It is what the token layer will be built from, and
what the comparison harness will be checked against.

## Where the look lives

One stylesheet: `tauri-admin/frontend/styles.css` (56 KB). Its first block is the
token table, in two halves: `:root` is the dark theme, `:root[data-theme="light"]`
is the light one. Every value is an `oklch()` colour, which egui has no reader
for, so the token module carries an oklch → sRGB conversion and the tests pin
the result against the browser's own conversion.

Tokens, as the stylesheet names them (dark / light):

| token | dark | light |
| --- | --- | --- |
| `--bg` | `oklch(0.14 0.018 260)` | `oklch(0.99 0.005 240)` |
| `--surface` | `oklch(0.19 0.022 260)` | `oklch(1 0 0)` |
| `--surface-2` | `oklch(0.24 0.02 260)` | `oklch(0.95 0.01 240)` |
| `--surface-3` | `oklch(0.16 0.018 260)` | `oklch(0.97 0.005 240)` |
| `--border` | `oklch(1 0 0 / 8%)` | `oklch(0.9 0.01 240)` |
| `--border-strong` | `oklch(1 0 0 / 16%)` | `oklch(0.78 0.01 240)` |
| `--text` | `oklch(0.96 0.005 240)` | `oklch(0.18 0.02 250)` |
| `--text-muted` | `oklch(0.7 0.015 240)` | `oklch(0.5 0.015 240)` |
| `--text-dim` | `oklch(0.55 0.012 240)` | `oklch(0.4 0.012 240)` |
| `--primary` | `oklch(0.58 0.14 245)` | `oklch(0.38 0.09 255)` |
| `--primary-foreground` | `oklch(0.99 0 0)` | `oklch(0.99 0 0)` |
| `--primary-dim` | `oklch(0.58 0.14 245 / 0.15)` | `oklch(0.38 0.09 255 / 0.15)` |
| `--accent` | `oklch(0.78 0.16 80)` | `oklch(0.55 0.12 75)` |
| `--accent-dim` | `oklch(0.78 0.16 80 / 0.15)` | `oklch(0.55 0.12 75 / 0.15)` |
| `--success` | `oklch(0.7 0.18 145)` | same |
| `--success-dim` | `oklch(0.7 0.18 145 / 0.15)` | same |
| `--danger` | `oklch(0.68 0.21 22)` | same |
| `--danger-dim` | `oklch(0.68 0.21 22 / 0.15)` | same |
| `--info` | `oklch(0.62 0.16 250)` | same |
| `--info-dim` | `oklch(0.62 0.16 250 / 0.15)` | same |

Plus the engine and provider colours (`--engine-*`, `--provider-cf`), the radii
(`--radius-sm: 6px`, `--radius: 10px`, `--radius-lg: 14px`, `--radius-xl: 18px`),
the three shadows, and the two fonts (`--font-sans`, `--font-mono`).

Several surfaces are not a token but a `color-mix`, so the token module needs
those too rather than a nearest-colour guess:

- sidebar background: `color-mix(in oklch, var(--bg) 70%, var(--surface))`
- the active nav item's border: `color-mix(in oklch, var(--primary) 30%, transparent)`
- the scrollbar thumb: `color-mix(in oklch, var(--primary) 40%, transparent)`

## Metrics the Instances screen uses

Read off the stylesheet, with the rule each comes from. These become constants
with a test that asserts them, so a later edit cannot drift away from the CSS.

| what | value | rule |
| --- | --- | --- |
| title bar height | 56px | `--topbar-h` |
| sidebar width | 220px | `--sidebar-w` |
| sidebar edge | 1px `--border`, inline-end | `.sidebar` |
| topbar gaps | 12px between groups, 6px inside a group | `.topbar`, `.topbar-left/right` |
| brand mark | 32×32, radius 10, `--primary-dim` fill, 30% primary border | `.brand-mark` |
| brand name | 14px / 600 | `.brand-name` |
| brand tagline | 11px, `--text-muted` | `.brand-tagline` |
| project pill | padding 6px/12px, gap 8px | `.project-pill` |
| nav item | padding 8px/10px, radius 10, gap 10px, 1px transparent border | `.nav-item` |
| nav item active | `--primary` text on `--primary-dim`, 30% primary border, 3px inset-start bar at -8px | `.nav-item.active` |
| card | `--surface`, 1px `--border`, radius 14, padding 16px/18px | `.card` |
| body text | 14px, line-height 1.5 | `html, body` |

Our window currently uses 54px and 232px, and a filled pill for the active nav
item. Both are wrong against the stylesheet.

## Fonts

The stylesheet asks for `"Geist", "Cairo", system-ui, …` and there is no
`@font-face` anywhere in the frontend, and no font file in the repository. So the
web window resolves Geist and Cairo from whatever is installed, and falls back to
`system-ui` when they are not.

The Tauri window on a machine without those two fonts installed shows whatever
`system-ui` resolves to (Segoe UI on Windows), so its own appearance there is a
fallback and not the design; the harness injects `@font-face` for the bundled
files so the reference and our render use the same faces.

For 1:1 we ship the real files rather than hoping for the same fallback: Geist
for Latin, Cairo for Arabic, bundled in the crate and registered with egui before
the first frame. Both are open fonts (Geist is Vercel's, Cairo is Google's), so
vendoring the files is allowed; the licences go beside them.

What is not yet verified: which face the Tauri window actually ends up drawing
with on this machine, and therefore whether the bundled pair is what the
reference render shows. The harness below settles it, because the reference
render is a real browser and its fonts are whatever the browser resolves.

## The harness

Both boxes have `google-chrome` and node 22. The frontend is plain HTML plus
`main.js`, and it talks to Rust through `window.__TAURI__` (`withGlobalTauri`),
with ten `invoke` calls in `main.js`. So:

1. Serve `tauri-admin/frontend` over `file://` or a static server.
2. Inject a stub before `main.js` runs: `window.__TAURI__ = { core: { invoke } }`
   answering each of the ten commands from fixtures — the same two instances the
   native window shows (one real folder, one missing).
3. `google-chrome --headless --screenshot --window-size=1440,900 --hide-scrollbars`.
4. Four reference images: Instances × {English, Arabic} × {dark, light}, taken
   from the same window size the native render uses.
5. The native render at the same size, and a per-image difference list: colours,
   box positions and sizes, font sizes, order. What cannot match is antialiasing
   and glyph rasterisation, and that is the only thing allowed to differ.

`tauri-admin` is not touched by any of this: the harness reads the frontend and
injects its stub from outside the repository.

## Order of work

1. The token module: the two themes, the mixes, the radii, the metrics, with the
   CSS as the only source and a test pinning each value.
2. Fonts bundled and registered.
3. The window rebuilt on the tokens: 56/220, real nav item states, card padding.
4. The harness, then the four comparisons, then the difference list.
5. From then on, every screen is built against the harness before it is called
   done.
