# Scientific calculator (`osler.calculator`, official)

fx-991ES PLUS as a clean-room reimplementation in the browser
(`crates/fx991es-cleanroom`, Rust → WebAssembly), written from
observable behaviour and public manual concepts. That clean-room
WASM engine is the default and needs no file. Optionally, a student
may load their own ROM in the plugin settings and select the ROM
engine to run the original firmware on the nX-U8/100 core
(`crates/fx991es-core`); the ROM is validated by size + stamp, stored
only in that browser's IndexedDB, never uploaded, and deleted on
uninstall. No Casio firmware is bundled. See
[`FIRMWARE.md`](FIRMWARE.md).

**Everything calculator-specific lives in this folder** — code, page
shape/UI, strings, assets, Rust crates and tests (Eyad's rule: core
keeps only the universal connection/base). `npm run test:calculator`
guards the boundary.

- `manifest.json` — the installable package root and single source of
  truth (see `../README.md`): widget/context-menu/settings actions,
  the navigation page, search item and engine/speed/haptic/dark-mode/copy-format
  settings are declared there. `storageQuotaBytes` is 256 KiB: the
  optional ROM alone is 131,072 bytes in IndexedDB, plus the
  geometry/install keys. `offline.mode: "cache"` means the assets are
  runtime-cached by the service worker after the first load, so the
  calculator works offline from then on — not before it has loaded
  once on that device.
- `src/calculator.ts` — dual-engine (clean-room WASM default, optional
  student ROM) wiring, settings, key data. `src/calculator-copy.ts` —
  result/expression copy extraction.
- `src/page.tsx` + `src/page.css` — the navigation page shape/UI: the
  body fullscreen, pill chrome, cover-reference panel, body-fit
  sizing. The host only dispatches to its gate through
  `plugins/_host/first-party-pages.tsx`.
- `src/surface.tsx` — the calculator body surface (page + floating);
  `src/widget.tsx` — floating button + window; `src/install.ts` —
  install gate; `src/settings.tsx` — engine/ROM section of the plugin
  settings.
- `src/simple-calculator.tsx` + `src/calc-engine.ts` — the simple
  keypad calculator QBank opens (expression engine + modal). It is
  calculator code, so it lives here too; QBank only mounts it through
  the host lazy-tools connection.
- `src/strings.ts` — all calculator copy, English + Arabic
  (`calculator.*` simple keypad, `sciCalc.*` scientific). The host
  i18n provider supplies only the current language.
- `src/cover-reference.tsx` — the reference data printed inside the
  sliding cover (40 scientific constants for SHIFT+7 CONST, 40 unit
  conversions for SHIFT+8 CONV, reset/contrast/mode key sequences),
  shown only on the full calculator page from the BookOpen pill.
  Provenance: Eyad supplied a retailer photo of the cover on
  2026-12-31; that photo and Casio's cover artwork/layout are not
  bundled, hotlinked or reproduced — the facts are recreated as
  native Osler UI in Osler's own layout and were cross-checked
  against the fx-991ES PLUS user manual. No Casio logo/trademark
  artwork.
- `assets/` — the shipped runtime artifacts: `body-v5.svg`, the
  vector body redrawn from the original artwork at identical
  geometry (clean key shapes, every legend an outlined path — no
  `<text>` elements or font dependency — sharp at every size, with
  yellow COPY printed above = for SHIFT+=; regenerate with
  `scripts/generate-body-svg.py`), and both content-hashed WASM cores. The build/dev chains copy them
  to `public/assets/calculator/` (`scripts/copy-assets.mjs`, the copy
  is gitignored) because Next only serves same-origin static files
  from `public/`; served URLs are unchanged
  (`/assets/calculator/…`).
- `crates/fx991es-cleanroom/` — clean-room engine source + parity
  corpus tests. `crates/fx991es-core/` — ROM emulator core source
  (GPL-3.0-or-later, see its README/LICENSE).
- `scripts/` — `test-calculator.mjs` (`npm run test:calculator`),
  `test-calc-engine.mjs` (`npm run test:calc-engine`) and
  `copy-assets.mjs`. None of this is in the installable ZIP: packing
  is allowlist-only (manifest/README/LICENSE).

Pack it like any plugin: `npm run plugin:pack -- plugins/calculator --zip calculator.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).

## Reproducible WASM build

Both cores rebuild byte-for-byte with the pinned profile in each
`Cargo.toml` (verified 2027-01-01 with rustc 1.100.1: rebuilt SHA-256
matched the shipped `69b98742e160…` clean-room and `01f6b4adda1c…`
ROM-core artifacts exactly):

```bash
rustup target add wasm32-unknown-unknown
cd plugins/calculator/crates/fx991es-cleanroom
cargo build --release --target wasm32-unknown-unknown
sha256sum target/wasm32-unknown-unknown/release/fx991es_cleanroom.wasm
# copy to ../../assets/fx991es-cleanroom-<first-12-hex>.wasm and
# update CALCULATOR_WASM_URL in src/calculator.ts to match
cd ../fx991es-core
cargo build --release --target wasm32-unknown-unknown
sha256sum target/wasm32-unknown-unknown/release/fx991es_core.wasm
# copy to ../../assets/fx991es-core-<first-12-hex>.wasm and update
# CALCULATOR_ROM_WASM_URL likewise
```

The filename hash is the artifact's SHA-256 prefix because
`/assets/*` is cached stale-while-revalidate: a same-URL rebuild
would never reach devices holding the old core.
`npm run test:calculator` recomputes both hashes and fails until
artifact, filename and URL agree.

## Host connection points (the only calculator mentions outside)

Universal base/connection only — no calculator logic, shape or copy:

- `plugins/_host/first-party-pages.tsx` — registry entry mapping the
  declared plugin/page id to this folder's page gate;
  `plugins/_host/plugin-page.tsx` dispatches generically.
  `plugins/_host/page-chrome.tsx` — shared immersive/pill
  chrome for device-body plugin pages (also Upsilon).
  `plugins/_host/local-purge.ts` — uninstall purge registry entry
  (local keys + firmware IndexedDB name).
- Mounts: `src/components/osler/app-shell.tsx` (`<CalculatorWidget/>`,
  like Pomodoro/Upsilon), QBank's calculator button/toggle in
  `src/components/osler/qbank-studio/`, the lazy import in
  `src/components/osler/lazy-tools.tsx`, and the settings section +
  firmware-clear callback in
  `src/components/osler/settings/plugins-section.tsx`.
- Worker: `cloudflare/worker/src/plugin-platform.ts` imports
  `manifest.json` into `OFFICIAL_PLUGINS` and lists the widget slots,
  as for every official plugin.
- Static hosting: `public/_headers` immutable cache rule for
  `/assets/calculator/*` and the CSP `wasm-unsafe-eval` note in
  `scripts/build-csp-headers.mjs` (host-wide policy; the rule names
  the served URL, which is the connection point).
- Registries: `package.json` script entries (`test:calculator`,
  `test:calc-engine`, build/dev asset-copy invocation) and the
  claim-baseline path entry.
- Catalogues/docs: README + `docs/plugins.md`/`plugins.ar.md` plugin
  tables and screenshot, `docs/NOTICE.md` licence attribution. The
  GCS calculator in `public/osler-content/` is medical content, not
  this plugin.
