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

## Implementation (2026-12-30, Eyad's decisions)

Eyad settled the open decisions: Excalidraw **inside Notes** as a
different page type in the same folder (text notes and drawing pages
side by side), drawing only (no text under it), **autosave**, storage
at the current `plugin.data` limit (1 MiB), **embeds off** (no images
or videos). Implemented as designed above:

- Official manifest `osler.excalidraw` (`plugin.data` + `ui.action`
  only, no network domains, quota 1048576) with a `widget` action in
  the new `notes.actions` slot naming the `excalidraw` host surface.
  Validation keeps host widgets first-party-only in both the Worker
  and the offline validator; the Notes UI additionally gates by
  identity (`pluginId` + official source + first-party trust +
  effectiveEnabled), never by label/path.
- A drawing page is a `NoteRecord` with `kind: "drawing"` — title,
  folder and tags sync/backup like any note; the **scene is only in
  `plugin.data`**, never in the note body. Consequences, all surfaced
  in the UI: scenes are **not in device backups or P2P sync** (a
  restored page opens with an explicit "no saved sketch" state),
  in-drawing text is not search-indexed (title/tags/folder are),
  drawings are personal across cohorts like other notes, and
  **uninstalling the plugin deletes the drawings themselves** (the
  uninstall warning counts them; pages stay, locked and empty).
  Disabling (or the super admin turning plugins off) locks the
  surface in the UI — cards stay visible dimmed, move/delete still
  work, create/edit do not. GET/DELETE on plugin data stay available
  while disabled as a data-rights path; PUT requires effectiveEnabled.
- The 64 KiB per-value cap is real regardless of quota, so scenes are
  **chunked on element boundaries** into content-addressed keys
  (`scene:<id>:c:<hash>`, ~44k chars each) plus a meta key written
  last naming the current and previous generations: a torn save reads
  back as the previous complete scene, unchanged chunks are not
  rewritten, and a scene that verifies neither generation shows an
  explicit corrupt state, never a silent blank. A `scene:index` key
  totals stored bytes for quota guidance (warn at 80%, block create
  at 98%); the server SUM and the 1000-key cap stay authoritative.
  Plugin-data writes are rate-limited per user (240/min).
- Security: `@excalidraw/excalidraw` pinned exact at **0.18.1**
  (0.18.0 rejected; the magicframe/customData XSS class is mitigated
  by the sanitizer, not the version). An allowlist sanitizer rebuilds
  elements field-by-field on save **and** load — only
  rectangle/diamond/ellipse/arrow/line/freedraw/text/frame survive;
  image/embeddable/iframe/magicframe, `files`, `customData` and links
  are dropped; element/point/text/coordinate caps bound DoS.
  `validateEmbeddable={false}`, image tool off, custom main menu (no
  Open/Library), paste/drop of files intercepted, AI off. Export is
  .excalidraw/PNG/SVG as blob downloads (SVG never injected into the
  page), filenames sanitized, dimensions capped.
- Entry point: no third toolbar button — the New note button becomes
  a split button (primary stays text note) only while the plugin is
  enabled; not installed = zero trace in Notes, discovery via
  Settings → Plugins. The QBank notes panel never shows or creates
  drawing pages. Zip export carries drawings as `.excalidraw` files
  in their folder path (or an explicit unavailable note).
- Build: fonts self-hosted via `scripts/copy-excalidraw-assets.mjs`
  (Xiaolai CJK fallback skipped, ~13 MB; CJK text uses the system
  font), `EXCALIDRAW_ASSET_PATH` same-origin constant set before the
  dynamic import, CSP unchanged (no unsafe-eval, no CDN), cache
  headers for `/excalidraw-assets/*`, heavy-libs audit marker so the
  chunk can never leak into first load, NOTICE entry.
- Known limits: 1 MiB total across all drawings is small for heavy
  sketchers (quota errors are explicit and keep the last saved
  version); a tombstone arriving via sync does not clean plugin.data
  (chunks orphan until page delete/uninstall — counted in quota);
  conflict copies never share a scene key; iPad Safari pen/palm feel
  is Eyad's on-device judgement.
