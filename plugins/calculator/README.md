# Scientific calculator (`osler.calculator`, official)

fx-991ES PLUS as a clean-room reimplementation in the browser
(`crates/fx991es-cleanroom`, Rust → WebAssembly), written from
observable behaviour and public manual concepts. That clean-room
WASM engine is the default and needs no file. Optionally, a student
may load their own ROM in the plugin settings and select the ROM
engine to run the original firmware on the nX-U8/100 core
(`public/assets/calculator/fx991es-core-01f6b4adda1c.wasm`); the ROM is validated
by size + stamp, stored only in that browser's IndexedDB, never
uploaded, and deleted on uninstall. No Casio firmware is bundled.
See [`FIRMWARE.md`](FIRMWARE.md).

- `manifest.json` — the installable package root and single source of
  truth (see `../README.md`): widget/context-menu/settings actions,
  the navigation page, search item and engine/speed/haptic/dark-mode/copy-format
  settings are declared there.
- `src/calculator.ts` — dual-engine (clean-room WASM default, optional student ROM) wiring,
  settings, key data. `src/calculator-copy.ts` — result/expression
  copy extraction.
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
- `src/surface.tsx` — calculator page/floating surface;
  `src/widget.tsx` — floating button + window; `src/install.ts` —
  install gate; `src/settings.tsx` — engine/ROM section of the plugin
  settings. All first-party host code, not in the ZIP.

Pack it like any plugin: `npm run plugin:pack -- plugins/calculator --zip calculator.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).
