# Scientific calculator (`osler.calculator`, official)

fx-991ES PLUS running its original firmware in the browser. The
student supplies their own firmware file once in the plugin settings;
it stays in that browser only and is deleted on uninstall. The
firmware is never bundled in this folder or the ZIP.
[`FIRMWARE.md`](FIRMWARE.md) explains, in Arabic and English, the
legitimate ways to obtain that file (a dump of your own calculator,
or extraction from a licensed official emulator where its licence
and local law allow it) and what is not legitimate.

- `manifest.json` — the installable package root and single source of
  truth (see `../README.md`): widget/context-menu/settings actions,
  the navigation page, search item and speed/haptic/copy-format
  settings are declared there.
- `src/calculator.ts` — emulator core wiring, firmware inspection,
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
  install gate; `src/settings.tsx` — firmware section of the plugin
  settings. All first-party host code, not in the ZIP.

Pack it like any plugin: `npm run plugin:pack -- plugins/calculator --zip calculator.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).
