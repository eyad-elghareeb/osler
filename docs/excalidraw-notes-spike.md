# Excalidraw notes — spike (2026-12-30)

Question: can Osler offer Excalidraw-style sketch notes as a plugin,
under the plugin rules Eyad settled on 2026-12-29 (actions/custom pages
only, main experience unchanged, super admin decides whether plugins
are allowed, students install for themselves, declared network domains,
no Osler proxy, client-side execution)?

## Verdict

Yes — as an **official host-rendered plugin**, exactly like
`osler.pomodoro`: the manifest declares a host surface, Osler's own
code renders it, and no third-party code runs in the page. It cannot
be a community plugin: Tier 1 is declarative-only and there is no
iframe/sandbox tier, so a community manifest has no way to ship the
editor. Community manifests are also refused `widget` actions
(validation, 2026-12-30).

## Facts checked

- `@excalidraw/excalidraw` is MIT-licensed, a React component
  (React 17/18/19 peers), latest 0.18.x. Compatible with Osler's
  AGPL-3.0 with attribution in `docs/NOTICE.md`.
- Bundle: ~350 KB gzipped main chunk plus lazy chunks. It must be a
  lazy dynamic import behind the plugin surface so students who never
  install it pay nothing; the bundle audit needs a named exemption or
  a chunk budget for it.
- Fonts: the package fetches fonts from a CDN by default. Offline-first
  and the CSP both forbid that. Self-host: copy
  `dist/prod/fonts/*` into `public/excalidraw-assets/` at build time
  (same pattern as the mermaid vendor copy) and set
  `window.EXCALIDRAW_ASSET_PATH` before mounting. Pin an exact version;
  it is pre-1.0.
- No collaboration is built into the package; that is fine — notes are
  personal. No network domains need declaring if fonts are self-hosted
  and library/embeds are disabled (embeds would need declared domains
  and a CSP decision; keep them off).
- Scene storage: a scene without embedded images is small JSON.
  `plugin.data` quota caps at 1 MiB per plugin, which embedded images
  would blow. Two safe options:
  1. Scene JSON in `plugin.data` with images disabled/refused over a
     size cap, quota declared at 1 MiB, clear quota error in UI.
  2. Scenes as a new sync kind beside notes (bigger: sync schema,
     backup coverage, conflict handling) — only if Eyad wants
     multi-device sketch notes as a core-adjacent feature.
  Option 1 is the spike-sized version; option 2 is a product decision.
- Arabic: Excalidraw UI is community-localised; check `ar` coverage
  and RTL canvas behaviour on iPad Safari before promising it. Text
  elements with Arabic need the self-hosted font set to include a
  suitable face or fall back cleanly.

## Shape of the implementation (when Eyad approves)

1. `osler.excalidraw` official manifest: `ui.page` + `plugin.data` +
   `plugin.settings`, a `floating.widgets`-style host action or a
   custom page target naming the host surface (extend the widget
   target allowlist beyond `pomodoro`).
2. Lazy `src/components/osler/plugins/excalidraw-surface.tsx`:
   dynamic-import the editor + its CSS, set the asset path, theme from
   Osler's light/dark, save scene (debounced) to `plugin.data`,
   export PNG/SVG/.excalidraw via the package utils.
3. Build step copying fonts; CSP stays same-origin; bundle audit
   budget for the lazy chunk; NOTICE entry.
4. Tests: manifest validation (widget target allowlist), scene
   round-trip/size cap logic as a pure module, browser QC on TEST
   (install → draw → reload → scene back; uninstall removes surface).

## Open decisions for Eyad

- Storage option 1 (plugin.data, images capped) vs 2 (sync kind).
- Surface: full custom page from Settings, or also a Notes entry?
- Embeds/libraries off (recommended) or declared domains?
